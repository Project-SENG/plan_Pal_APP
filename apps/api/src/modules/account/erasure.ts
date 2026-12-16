import { createHash, randomBytes } from 'node:crypto';
import type pg from 'pg';
import type { DatabaseDependency } from '../../database.js';
import { IdentityError, type Identity, type IdentityVerifier, type Reauthenticator, type SessionRevoker } from '../identity/auth.js';
import { DomainError } from '../domain/http.js';
import type { AccountAdmin, DeletionMailer } from './provider.js';

type Client = pg.PoolClient;
export type DeletionReceipt = { receipt_id: string; state: 'requested' | 'processing' | 'completed'; requested_at: string; completed_at: string | null };
export type AccountSessions = IdentityVerifier & SessionRevoker & Reauthenticator;
export type AccountErasureDependencies = Readonly<{
  database: DatabaseDependency;
  sessions?: AccountSessions;
  admin?: AccountAdmin;
  mailer?: DeletionMailer;
  publicOrigin?: string;
}>;

/** Public verification links expire quickly; receipt links stay readable for a month. */
export const VERIFY_TOKEN_MINUTES = 30;
export const RECEIPT_TOKEN_DAYS = 30;
/** Public requests that are never verified are removed after this many days. */
export const UNVERIFIED_REQUEST_DAYS = 7;
/** Verification emails per request per hour. Counted in the database, so it holds across API instances. */
export const MAX_VERIFICATION_MAILS_PER_HOUR = 3;

const unavailable = () => new DomainError(503, 'PROVIDER_UNAVAILABLE', 'Account deletion is unavailable. Try again later.');
const unauthenticated = () => new DomainError(401, 'UNAUTHENTICATED', 'Sign in again to delete your account.');
const notFound = () => new DomainError(404, 'NOT_FOUND', 'This link is invalid or has expired.');
const hash = (token: string) => createHash('sha256').update(token, 'utf8').digest('hex');
const newToken = () => randomBytes(32).toString('base64url');
const receiptColumns = `receipt_id, state, requested_at, completed_at`;

function toReceipt(row: { receipt_id: string; state: DeletionReceipt['state']; requested_at: Date; completed_at: Date | null }): DeletionReceipt {
  return { receipt_id: row.receipt_id, state: row.state, requested_at: row.requested_at.toISOString(), completed_at: row.completed_at?.toISOString() ?? null };
}

async function audit(client: Client, receiptId: string, event: string, detail: Record<string, unknown> = {}) {
  await client.query('INSERT INTO account_erasure_audit(receipt_id, event, detail) VALUES ($1,$2,$3)', [receiptId, event, detail]);
}

/** Every table with an owner_id column, read from the live schema so new owner tables are erased too. */
async function ownerTables(client: Client) {
  const { rows } = await client.query<{ table_name: string }>(`
    SELECT c.table_name FROM information_schema.columns c
    JOIN information_schema.tables t ON t.table_schema = c.table_schema AND t.table_name = c.table_name AND t.table_type = 'BASE TABLE'
    WHERE c.table_schema = current_schema() AND c.column_name = 'owner_id' AND c.table_name <> 'account_deletion_receipts'
    ORDER BY c.table_name`);
  return rows.map(row => row.table_name);
}
const quote = (name: string) => `"${name.replaceAll('"', '""')}"`;

async function countOwned(client: Client, tables: string[], owner: string) {
  const counts: Record<string, number> = {};
  for (const table of tables) {
    const { rows } = await client.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${quote(table)} WHERE owner_id = $1`, [owner]);
    counts[table] = rows[0]!.n;
  }
  return counts;
}

/**
 * DC-040 account erasure. One lifecycle for both request channels:
 *   requested -> sessions revoked -> processing -> provider account deleted -> data erased -> completed.
 * Data is never erased while the account can still sign in or holds a live session.
 * A receipt left in `processing` is finished by resumePending() (npm run jobs:account:erasure).
 */
export class AccountErasure {
  readonly #background = new Set<Promise<void>>();

  constructor(private readonly deps: AccountErasureDependencies) {}

  #transaction<T>(run: (client: Client) => Promise<T>) {
    if (!this.deps.database.transaction) throw new DomainError(503, 'PROVIDER_UNAVAILABLE', 'Data service is unavailable.');
    return this.deps.database.transaction(run);
  }

  async #read(receiptId: string) {
    return this.#transaction(async client => {
      const { rows } = await client.query(`SELECT ${receiptColumns} FROM account_deletion_receipts WHERE receipt_id=$1`, [receiptId]);
      if (!rows[0]) throw new Error('Deletion receipt disappeared.');
      return toReceipt(rows[0]);
    });
  }

  /** In-app request: verified session plus a fresh re-authentication of the same account. */
  async requestInApp(identity: Identity, sessionToken: string, reauthenticationToken: string, idempotencyKey: string) {
    const { sessions, admin } = this.deps;
    if (!sessions || !admin) throw unavailable();
    let proof: Identity;
    try { proof = await sessions.verifyReauthentication(reauthenticationToken); }
    catch (error) { throw error instanceof IdentityError && error.unavailable ? unavailable() : unauthenticated(); }
    if (proof.ownerId !== identity.ownerId) throw unauthenticated();
    const owner = identity.ownerId;
    const { receipt, created } = await this.#transaction(async client => {
      // Raises PE410 (mapped to 401) if this owner was already erased.
      await client.query('INSERT INTO user_profiles(owner_id) VALUES ($1) ON CONFLICT DO NOTHING', [owner]);
      await client.query('SELECT 1 FROM user_profiles WHERE owner_id=$1 FOR UPDATE', [owner]);
      const existing = await client.query(`SELECT ${receiptColumns} FROM account_deletion_receipts WHERE owner_id=$1 AND idempotency_key=$2`, [owner, idempotencyKey]);
      if (existing.rows[0]) return { receipt: toReceipt(existing.rows[0]), created: false };
      const { rows } = await client.query(`INSERT INTO account_deletion_receipts(owner_id, state, channel, idempotency_key)
        VALUES ($1,'requested','in_app',$2) RETURNING ${receiptColumns}`, [owner, idempotencyKey]);
      await audit(client, rows[0].receipt_id, 'requested', { channel: 'in_app' });
      return { receipt: toReceipt(rows[0]), created: true };
    });
    if (receipt.state === 'completed') return receipt;
    if (created) await this.#deliverReceipt(receipt.receipt_id, owner);
    if (receipt.state === 'requested') await this.#revokeSessions(receipt.receipt_id, [sessionToken, reauthenticationToken]);
    return this.#finish(receipt.receipt_id);
  }

  /** Revokes every session, then proves the request's own tokens are dead. Stops the lifecycle otherwise. */
  async #revokeSessions(receiptId: string, tokens: string[]) {
    const sessions = this.deps.sessions!;
    const stop = async (step: string) => {
      await this.#transaction(client => audit(client, receiptId, 'stopped', { step }));
      return unavailable();
    };
    try { await sessions.revokeAllSessions(tokens[0]!); }
    catch { throw await stop('revoke_sessions'); }
    for (const token of tokens) {
      try { await sessions.verify(token); }
      catch (error) {
        if (error instanceof IdentityError && !error.unavailable) continue;
        throw await stop('confirm_revocation');
      }
      throw await stop('session_still_active');
    }
    await this.#transaction(async client => {
      await client.query("UPDATE account_deletion_receipts SET state='processing', updated_at=now() WHERE receipt_id=$1 AND state='requested'", [receiptId]);
      await audit(client, receiptId, 'sessions_revoked');
    });
  }

  /** Emails a receipt-status link when the owner configured mail. Failure never blocks erasure. */
  async #deliverReceipt(receiptId: string, owner: string) {
    const { mailer, publicOrigin, admin } = this.deps;
    if (!mailer || !publicOrigin || !admin) return;
    const token = newToken();
    try {
      const email = await admin.accountEmail(owner);
      if (!email) throw new Error('No email.');
      await this.#transaction(client => client.query(`INSERT INTO deletion_verification_tokens(token_hash, receipt_id, purpose, expires_at)
        VALUES ($1,$2,'read_receipt', now() + make_interval(days => $3))`, [hash(token), receiptId, RECEIPT_TOKEN_DAYS]));
      await mailer.send({ to: email, subject: 'Your Plan Pal account deletion request',
        text: `We received your request to delete your Plan Pal account and its data.\n\nCheck its status: ${publicOrigin}/delete-account/receipt?id=${receiptId}#token=${token}\n\nThis link works for ${RECEIPT_TOKEN_DAYS} days. Deleting your Plan Pal account does not cancel a subscription bought through an app store; manage that in your store account.` });
    } catch {
      await this.#transaction(client => audit(client, receiptId, 'receipt_delivery_failed'));
    }
  }

  /** Resolves when work started after a response has finished. */
  async idle() {
    while (this.#background.size) await Promise.all(this.#background);
  }

  /**
   * Public request: the same acknowledgment whether or not the email has an account.
   * The lookup runs for every email; the work that only an existing account needs
   * runs after the answer, so response time does not show which emails exist.
   */
  async requestPublic(email: string) {
    const { admin, mailer, publicOrigin } = this.deps;
    if (!admin || !mailer || !publicOrigin) throw unavailable();
    let owner: string | null;
    try { owner = await admin.findAccountByEmail(email); } catch { throw unavailable(); }
    if (!owner) return;
    // A failure here must look like every other answer; the person can ask again.
    const work: Promise<void> = this.#issueVerification(owner, email)
      .catch(() => { process.stderr.write('Account deletion email could not be prepared.\n'); })
      .finally(() => this.#background.delete(work));
    this.#background.add(work);
  }

  async #issueVerification(owner: string, email: string) {
    const mailer = this.deps.mailer!;
    const publicOrigin = this.deps.publicOrigin!;
    const verify = newToken();
    const read = newToken();
    const receiptId = await this.#transaction(async client => {
      await client.query('SAVEPOINT profile');
      try { await client.query('INSERT INTO user_profiles(owner_id) VALUES ($1) ON CONFLICT DO NOTHING', [owner]); }
      catch (error) {
        // An erased owner whose provider account still exists: the resume job finishes it.
        if ((error as { code?: string }).code === 'PE410') { await client.query('ROLLBACK TO SAVEPOINT profile'); return null; }
        throw error;
      }
      await client.query('SELECT 1 FROM user_profiles WHERE owner_id=$1 FOR UPDATE', [owner]);
      const active = await client.query<{ receipt_id: string; state: string }>(`SELECT receipt_id, state FROM account_deletion_receipts
        WHERE owner_id=$1 AND state <> 'completed' ORDER BY requested_at DESC LIMIT 1`, [owner]);
      if (active.rows[0] && active.rows[0].state !== 'requested') return null;
      let id = active.rows[0]?.receipt_id;
      if (!id) {
        const { rows } = await client.query<{ receipt_id: string }>(`INSERT INTO account_deletion_receipts(owner_id, state, channel)
          VALUES ($1,'requested','public_web') RETURNING receipt_id`, [owner]);
        id = rows[0]!.receipt_id;
        await audit(client, id, 'requested', { channel: 'public_web' });
      }
      const recent = await client.query<{ n: number }>(`SELECT count(*)::int AS n FROM account_erasure_audit
        WHERE receipt_id=$1 AND event='verification_issued' AND recorded_at > now() - interval '1 hour'`, [id]);
      // Same answer as always, but no further mail: a victim's inbox cannot be flooded through this form.
      if (recent.rows[0]!.n >= MAX_VERIFICATION_MAILS_PER_HOUR) return null;
      // A new email replaces earlier unused links for the same request.
      await client.query('DELETE FROM deletion_verification_tokens WHERE receipt_id=$1 AND used_at IS NULL', [id]);
      await client.query(`INSERT INTO deletion_verification_tokens(token_hash, receipt_id, purpose, expires_at) VALUES
        ($1,$3,'verify_request', now() + make_interval(mins => $4)), ($2,$3,'read_receipt', now() + make_interval(days => $5))`,
      [hash(verify), hash(read), id, VERIFY_TOKEN_MINUTES, RECEIPT_TOKEN_DAYS]);
      await audit(client, id, 'verification_issued');
      return id;
    });
    if (!receiptId) return;
    try {
      await mailer.send({ to: email, subject: 'Confirm deletion of your Plan Pal account',
        text: `Someone asked to delete the Plan Pal account for this email address.\n\nTo delete the account and all of its data, open this link within ${VERIFY_TOKEN_MINUTES} minutes and confirm:\n${publicOrigin}/delete-account/confirm#token=${verify}\n\nAfter you confirm, check the status here for ${RECEIPT_TOKEN_DAYS} days:\n${publicOrigin}/delete-account/receipt?id=${receiptId}#token=${read}\n\nIf you did not ask for this, ignore this email. Nothing is deleted until you confirm.\nDeleting your Plan Pal account does not cancel a subscription bought through an app store; manage that in your store account.` });
    } catch {
      // Same answer either way: a delivery error must not reveal that the account exists.
      await this.#transaction(client => audit(client, receiptId, 'receipt_delivery_failed'));
    }
  }

  /** Public verification: single-use, expiring, purpose-bound token. Same token and key replays. */
  async verifyPublic(token: string, idempotencyKey: string) {
    if (!this.deps.admin) throw unavailable();
    const receiptId = await this.#transaction(async client => {
      const { rows } = await client.query<{ receipt_id: string; used_at: Date | null; idempotency_key: string | null; live: boolean }>(`
        SELECT receipt_id, used_at, idempotency_key, expires_at > now() AS live FROM deletion_verification_tokens
        WHERE token_hash=$1 AND purpose='verify_request' FOR UPDATE`, [hash(token)]);
      const row = rows[0];
      if (!row) throw notFound();
      if (row.used_at) {
        if (row.idempotency_key !== idempotencyKey) throw new DomainError(409, 'IDEMPOTENCY_KEY_REUSED', 'This link was already used.');
        return row.receipt_id;
      }
      if (!row.live) throw notFound();
      await client.query('UPDATE deletion_verification_tokens SET used_at=now(), idempotency_key=$2 WHERE token_hash=$1', [hash(token), idempotencyKey]);
      const moved = await client.query("UPDATE account_deletion_receipts SET state='processing', updated_at=now() WHERE receipt_id=$1 AND state='requested'", [row.receipt_id]);
      if (moved.rowCount) await audit(client, row.receipt_id, 'verified');
      return row.receipt_id;
    });
    return this.#finish(receiptId);
  }

  /** Receipt status for a holder of the receipt-scoped token. Every mismatch is the same 404. */
  async readReceipt(receiptId: string, token: string) {
    return this.#transaction(async client => {
      const { rows } = await client.query(`SELECT r.receipt_id, r.state, r.requested_at, r.completed_at
        FROM deletion_verification_tokens v JOIN account_deletion_receipts r ON r.receipt_id = v.receipt_id
        WHERE v.token_hash=$1 AND v.purpose='read_receipt' AND v.receipt_id=$2 AND v.expires_at > now()`, [hash(token), receiptId]);
      if (!rows[0]) throw notFound();
      return toReceipt(rows[0]);
    });
  }

  /**
   * Deletes the provider account (which also removes every session), confirms it
   * is gone, then erases owned data in one transaction. Returns the receipt as it
   * stands; a provider failure leaves it in `processing` for resumePending().
   */
  async #finish(receiptId: string): Promise<DeletionReceipt> {
    const admin = this.deps.admin!;
    const pending = await this.#transaction(async client => {
      const { rows } = await client.query<{ state: string; owner_id: string | null }>('SELECT state, owner_id FROM account_deletion_receipts WHERE receipt_id=$1', [receiptId]);
      return rows[0];
    });
    if (!pending || pending.state !== 'processing') return this.#read(receiptId);
    const owner = pending.owner_id;
    if (owner) {
      try {
        await admin.deleteAccount(owner);
        if (await admin.accountExists(owner)) throw new Error('Account still exists.');
      } catch {
        await this.#transaction(client => audit(client, receiptId, 'stopped', { step: 'provider_account_delete' }));
        return this.#read(receiptId);
      }
      await this.#transaction(client => audit(client, receiptId, 'provider_account_deleted'));
    }
    try { return await this.#purge(receiptId); }
    catch {
      // The sign-in account and every session are already gone, so the person cannot retry. The receipt stays
      // `processing` (the transaction rolled back, nothing is half erased) and resumePending() repeats the purge.
      await this.#transaction(client => audit(client, receiptId, 'stopped', { step: 'data_erase' }));
      return this.#read(receiptId);
    }
  }

  async #purge(receiptId: string): Promise<DeletionReceipt> {
    return this.#transaction(async client => {
      const { rows } = await client.query<{ state: string; owner_id: string | null }>(
        'SELECT state, owner_id FROM account_deletion_receipts WHERE receipt_id=$1 FOR UPDATE', [receiptId]);
      const current = rows[0]!;
      if (current.state === 'processing') {
        const rowsErased = current.owner_id ? await this.#erase(client, receiptId, current.owner_id) : {};
        await client.query(`UPDATE account_deletion_receipts SET state='completed', completed_at=now(), owner_id=NULL, updated_at=now() WHERE receipt_id=$1`, [receiptId]);
        await client.query('DELETE FROM deletion_verification_tokens WHERE receipt_id=$1 AND used_at IS NULL AND purpose=$2', [receiptId, 'verify_request']);
        await audit(client, receiptId, 'data_erased', { rows: rowsErased });
        await audit(client, receiptId, 'completed');
      }
      const { rows: done } = await client.query(`SELECT ${receiptColumns} FROM account_deletion_receipts WHERE receipt_id=$1`, [receiptId]);
      return toReceipt(done[0]);
    });
  }

  /** Erases every owned row and writes the tombstone, in the caller's transaction. */
  async #erase(client: Client, receiptId: string, owner: string) {
    // Serializes with every domain write: they all lock the profile row first.
    await client.query('SELECT 1 FROM user_profiles WHERE owner_id=$1 FOR UPDATE', [owner]);
    const tables = await ownerTables(client);
    const before = await countOwned(client, tables, owner);
    const active = await client.query<{ n: number }>("SELECT count(*)::int AS n FROM jobs WHERE owner_id=$1 AND state IN ('queued','running')", [owner]);
    await client.query('INSERT INTO account_erasure_tombstones(owner_digest, receipt_id) VALUES (dc040_owner_digest($1), $2) ON CONFLICT DO NOTHING', [owner, receiptId]);
    // Other open requests of this owner (a stopped attempt, an unconfirmed email) are fulfilled by this erasure.
    const siblings = await client.query<{ receipt_id: string }>(`UPDATE account_deletion_receipts SET state='completed', completed_at=now(), owner_id=NULL, updated_at=now()
      WHERE owner_id=$1 AND receipt_id<>$2 AND state<>'completed' RETURNING receipt_id`, [owner, receiptId]);
    for (const { receipt_id } of siblings.rows) {
      await client.query("DELETE FROM deletion_verification_tokens WHERE receipt_id=$1 AND purpose='verify_request' AND used_at IS NULL", [receipt_id]);
      await audit(client, receipt_id, 'completed', { by_receipt: receiptId });
    }
    await client.query('DELETE FROM user_profiles WHERE owner_id=$1', [owner]);
    // Any owner table without a cascade path (for example a future one) is erased explicitly.
    for (const table of tables) await client.query(`DELETE FROM ${quote(table)} WHERE owner_id=$1`, [owner]);
    const after = await countOwned(client, tables, owner);
    if (Object.values(after).some(n => n !== 0)) throw new Error('Erasure left owned rows.');
    return { ...Object.fromEntries(Object.entries(before).filter(([, n]) => n > 0)), queued_jobs_cancelled: active.rows[0]!.n };
  }

  /** Finishes receipts stuck in `processing`, removes stale unverified public requests and expired links. */
  async resumePending() {
    if (!this.deps.admin) throw unavailable();
    const pending = await this.#transaction(async client => {
      const stale = await client.query(`DELETE FROM account_deletion_receipts WHERE state='requested' AND channel='public_web'
        AND requested_at < now() - make_interval(days => $1)`, [UNVERIFIED_REQUEST_DAYS]);
      // Expired links are useless; only their hashes were stored. A late replay then answers 404.
      const expired = await client.query('DELETE FROM deletion_verification_tokens WHERE expires_at < now()');
      const { rows } = await client.query<{ receipt_id: string }>("SELECT receipt_id FROM account_deletion_receipts WHERE state='processing' ORDER BY requested_at");
      return { ids: rows.map(row => row.receipt_id), staleRemoved: stale.rowCount ?? 0, expiredLinksRemoved: expired.rowCount ?? 0 };
    });
    let completed = 0;
    for (const id of pending.ids) if ((await this.#finish(id)).state === 'completed') completed++;
    return { processing: pending.ids.length, completed, staleRemoved: pending.staleRemoved, expiredLinksRemoved: pending.expiredLinksRemoved };
  }
}
