import type { DatabaseDependency } from '../../database.js';
import { DomainError, ENSURE_PROFILE, missing, type Client } from '../domain/http.js';
import { may, type Action, type Role } from './permissions.js';
import { mapDatabaseError } from './service.js';

export const MAX_OPEN_CLAIMS = 20;

export type ContractView = Readonly<{
  organization_id: string; state: 'none' | 'pending' | 'active' | 'grace' | 'expired' | 'suspended'; seat_quantity: number | null; seat_limit: number; seats_used: number;
  starts_at: string | null; ends_at: string | null; grace_ends_at: string | null; days_to_end: number | null; days_to_grace_end: number | null;
  activated_at: string | null; admits_new_members: boolean;
}>;
export type Terms = Readonly<{ seat_quantity: number; starts_at: string; ends_at: string; grace_days: number }>;

const iso = (value: unknown) => (value === null || value === undefined ? null : new Date(value as string).toISOString());
const conflict = (message: string) => new DomainError(409, 'CONTRACT_CONFLICT', message);
const forbidden = () => new DomainError(403, 'FORBIDDEN', 'Your role does not allow this.');

/** Operators are account ids supplied by the deployment (FINANCE_OPERATOR_IDS). Nobody is an operator unless listed. */
export function readFinanceOperators(env: Record<string, string | undefined>): ReadonlySet<string> {
  return new Set((env.FINANCE_OPERATOR_IDS ?? '').split(',').map((id) => id.trim().toLowerCase()).filter((id) => /^[0-9a-f-]{36}$/.test(id)));
}

/**
 * DC-070. Two audiences, kept apart:
 *  - organization members (owner, admin, billing) read the contract and may CLAIM that an invoice was paid;
 *  - finance operators set terms, verify or reject claims, suspend and reinstate. Every operator decision writes an append-only audit row.
 * A claim is only a note for finance. Nothing a member sends can change contract status, quantity or dates.
 * Like DC-069, no method here reads or writes task data.
 */
export class ContractService {
  constructor(private readonly database: DatabaseDependency, private readonly options: { operators?: ReadonlySet<string> } = {}) {}

  isOperator(user: string) { return Boolean(this.options.operators?.has(user.toLowerCase())); }
  #operator(user: string) { if (!this.isOperator(user)) throw missing(); } // not an operator: the finance surface does not exist for you

  #tx<T>(run: (client: Client) => Promise<T>): Promise<T> {
    if (!this.database.transaction) throw new DomainError(503, 'PROVIDER_UNAVAILABLE', 'Data service is unavailable.');
    return this.database.transaction(run);
  }

  async #role(client: Client, orgId: string, user: string, action: Action): Promise<Role> {
    const { rows } = await client.query<{ role: Role }>('SELECT role FROM organization_members WHERE org_id = $1 AND user_id = $2', [orgId, user]);
    const role = rows[0]?.role;
    if (!role) throw missing();
    if (!may(role, action)) throw forbidden();
    return role;
  }

  async view(client: Client, orgId: string): Promise<ContractView> {
    const { rows } = await client.query(
      `SELECT o.id, o.seat_limit, (SELECT count(*)::int FROM organization_members m WHERE m.org_id = o.id) AS seats_used,
              c.seat_quantity, c.starts_at, c.ends_at, c.activated_at,
              dc070_contract_state(c.status, c.starts_at, c.ends_at, c.grace_days) AS state,
              c.ends_at + make_interval(days => c.grace_days) AS grace_ends_at,
              ceil(extract(epoch FROM (c.ends_at - now())) / 86400)::int AS days_to_end,
              ceil(extract(epoch FROM (c.ends_at + make_interval(days => c.grace_days) - now())) / 86400)::int AS days_to_grace_end
         FROM organizations o LEFT JOIN organization_contracts c ON c.org_id = o.id WHERE o.id = $1`, [orgId]);
    const row = rows[0];
    if (!row) throw missing();
    const state = (row.state ?? 'none') as ContractView['state'];
    return {
      organization_id: row.id, state, seat_quantity: row.seat_quantity ?? null, seat_limit: row.seat_limit, seats_used: row.seats_used,
      starts_at: iso(row.starts_at), ends_at: iso(row.ends_at), grace_ends_at: iso(row.grace_ends_at), days_to_end: row.days_to_end ?? null, days_to_grace_end: row.days_to_grace_end ?? null,
      activated_at: iso(row.activated_at), admits_new_members: state === 'none' || state === 'active' || state === 'grace',
    };
  }

  get(user: string, orgId: string) {
    return this.#tx(async (client) => { await this.#role(client, orgId, user, 'contract.read'); return this.view(client, orgId); });
  }

  listClaims(user: string, orgId: string) {
    return this.#tx(async (client) => {
      await this.#role(client, orgId, user, 'invoices.read');
      const { rows } = await client.query('SELECT id, reference, note, state, claimed_at, decided_at FROM organization_invoice_claims WHERE org_id = $1 ORDER BY claimed_at DESC, id LIMIT 100', [orgId]);
      return { items: rows.map(claimView) };
    });
  }

  createClaim(user: string, orgId: string, reference: string, note: string | undefined) {
    return this.#tx(async (client) => {
      await this.#role(client, orgId, user, 'invoices.claim');
      await client.query('SELECT 1 FROM organizations WHERE id = $1 FOR UPDATE', [orgId]);
      const open = await client.query<{ n: number }>("SELECT count(*)::int AS n FROM organization_invoice_claims WHERE org_id = $1 AND state = 'claimed'", [orgId]);
      if ((open.rows[0]?.n ?? 0) >= MAX_OPEN_CLAIMS) throw new DomainError(422, 'VALIDATION_ERROR', 'Too many open claims. Wait for finance to review them.');
      try {
        const { rows } = await client.query('INSERT INTO organization_invoice_claims(org_id, reference, note, claimed_by) VALUES ($1, $2, $3, $4) RETURNING id, reference, note, state, claimed_at, decided_at', [orgId, reference, note ?? null, user]);
        return claimView(rows[0]);
      } catch (error) {
        if ((error as { code?: string }).code === '23505') throw conflict('This invoice reference was already claimed.');
        throw error;
      }
    });
  }

  // ---- finance operators -------------------------------------------------------------------------------------------

  pendingClaims(operator: string) {
    this.#operator(operator);
    return this.#tx(async (client) => {
      const { rows } = await client.query("SELECT id, org_id, reference, note, claimed_at FROM organization_invoice_claims WHERE state = 'claimed' ORDER BY claimed_at, id LIMIT 100");
      return { items: rows.map((row) => ({ id: row.id as string, organization_id: row.org_id as string, reference: row.reference as string, note: (row.note as string | null) ?? null, claimed_at: iso(row.claimed_at)! })) };
    });
  }

  setTerms(operator: string, orgId: string, terms: Terms) {
    this.#operator(operator);
    return this.#tx(async (client) => {
      const locked = await client.query('SELECT 1 FROM organizations WHERE id = $1 FOR UPDATE', [orgId]);
      if (!locked.rowCount) throw missing();
      const used = (await client.query<{ n: number }>('SELECT count(*)::int AS n FROM organization_members WHERE org_id = $1', [orgId])).rows[0]!.n;
      if (used > terms.seat_quantity) throw new DomainError(409, 'SEAT_LIMIT_REACHED', 'The contracted quantity is below the members already seated.');
      if (!(Date.parse(terms.ends_at) > Date.parse(terms.starts_at))) throw new DomainError(422, 'VALIDATION_ERROR', 'The contract must end after it starts.');
      await client.query(
        `INSERT INTO organization_contracts(org_id, seat_quantity, starts_at, ends_at, grace_days) VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (org_id) DO UPDATE SET seat_quantity = EXCLUDED.seat_quantity, starts_at = EXCLUDED.starts_at, ends_at = EXCLUDED.ends_at, grace_days = EXCLUDED.grace_days`,
        [orgId, terms.seat_quantity, terms.starts_at, terms.ends_at, terms.grace_days]);
      await client.query('UPDATE organizations SET seat_limit = $2 WHERE id = $1 AND seat_limit > $2', [orgId, terms.seat_quantity]);
      await this.#audit(client, orgId, 'terms_set', operator, { ...terms });
      return this.view(client, orgId);
    });
  }

  decide(operator: string, claimId: string, decision: 'verified' | 'rejected', note: string | undefined) {
    this.#operator(operator);
    return this.#tx(async (client) => {
      await client.query(ENSURE_PROFILE, [operator]);
      const found = await client.query<{ org_id: string; state: string; reference: string }>('SELECT org_id, state, reference FROM organization_invoice_claims WHERE id = $1', [claimId]);
      const claim = found.rows[0];
      if (!claim) throw missing();
      await client.query('SELECT 1 FROM organizations WHERE id = $1 FOR UPDATE', [claim.org_id]);
      const fresh = await client.query<{ state: string }>('SELECT state FROM organization_invoice_claims WHERE id = $1 FOR UPDATE', [claimId]);
      if (fresh.rows[0]?.state !== 'claimed') throw conflict('This claim was already decided.');
      let activated = false;
      if (decision === 'verified') {
        const contract = await client.query<{ status: string; seat_quantity: number; state: string }>(
          'SELECT status, seat_quantity, dc070_contract_state(status, starts_at, ends_at, grace_days) AS state FROM organization_contracts WHERE org_id = $1 FOR UPDATE', [claim.org_id]);
        const current = contract.rows[0];
        if (!current) throw conflict('Set the contract terms before verifying an invoice.');
        if (current.status === 'suspended') throw conflict('The contract is suspended. Reinstate it first.');
        if (current.state === 'expired') throw conflict('The contract period and its grace period are over. Set new terms first.');
        await client.query("UPDATE organization_contracts SET status = 'active', activated_at = COALESCE(activated_at, now()) WHERE org_id = $1", [claim.org_id]);
        await client.query('UPDATE organizations SET seat_limit = $2 WHERE id = $1 AND seat_limit <> $2', [claim.org_id, current.seat_quantity]);
        activated = true;
      }
      await client.query('UPDATE organization_invoice_claims SET state = $2, decided_by = $3, decided_at = now(), decision_note = $4 WHERE id = $1', [claimId, decision, operator, note ?? null]);
      await this.#audit(client, claim.org_id, 'claim_decided', operator, { claim: claimId, reference: claim.reference, decision });
      if (activated) await this.#audit(client, claim.org_id, 'activated', operator, { reference: claim.reference });
      return this.view(client, claim.org_id);
    });
  }

  suspend(operator: string, orgId: string, reason: string) {
    this.#operator(operator);
    return this.#tx(async (client) => {
      const current = await client.query<{ status: string }>('SELECT status FROM organization_contracts WHERE org_id = $1 FOR UPDATE', [orgId]);
      if (!current.rows[0]) throw missing();
      if (current.rows[0].status === 'suspended') throw conflict('The contract is already suspended.');
      await client.query("UPDATE organization_contracts SET status = 'suspended', suspended_reason = $2 WHERE org_id = $1", [orgId, reason]);
      await this.#audit(client, orgId, 'suspended', operator, { reason });
      return this.view(client, orgId);
    });
  }

  reinstate(operator: string, orgId: string) {
    this.#operator(operator);
    return this.#tx(async (client) => {
      const current = await client.query<{ status: string; activated_at: string | null }>('SELECT status, activated_at FROM organization_contracts WHERE org_id = $1 FOR UPDATE', [orgId]);
      const row = current.rows[0];
      if (!row) throw missing();
      if (row.status !== 'suspended') throw conflict('The contract is not suspended.');
      const next = row.activated_at ? 'active' : 'pending';
      await client.query('UPDATE organization_contracts SET status = $2, suspended_reason = NULL WHERE org_id = $1', [orgId, next]);
      await this.#audit(client, orgId, 'reinstated', operator, { status: next });
      return this.view(client, orgId);
    });
  }

  audit(operator: string, orgId: string) {
    this.#operator(operator);
    return this.#tx(async (client) => {
      const { rows } = await client.query('SELECT id, action, detail, at FROM organization_contract_audit WHERE org_id = $1 ORDER BY id LIMIT 200', [orgId]);
      return { items: rows.map((row) => ({ id: Number(row.id), action: row.action as string, summary: summarize(row.action, row.detail), at: iso(row.at)! })) };
    });
  }

  async #audit(client: Client, orgId: string, action: string, actor: string, detail: Record<string, unknown>) {
    await client.query(ENSURE_PROFILE, [actor]);
    try { await client.query('INSERT INTO organization_contract_audit(org_id, action, actor, detail) VALUES ($1, $2, $3, $4)', [orgId, action, actor, JSON.stringify(detail)]); }
    catch (error) { mapDatabaseError(error); }
  }
}

function claimView(row: Record<string, unknown>) {
  return { id: row.id as string, reference: row.reference as string, note: (row.note as string | null) ?? null, state: row.state as 'claimed' | 'verified' | 'rejected', claimed_at: iso(row.claimed_at)!, decided_at: iso(row.decided_at) };
}

function summarize(action: string, detail: Record<string, unknown>): string {
  switch (action) {
    case 'terms_set': return `Terms set: ${detail.seat_quantity} seats from ${detail.starts_at} to ${detail.ends_at}, grace ${detail.grace_days} days`;
    case 'claim_decided': return `Invoice ${detail.reference} ${detail.decision}`;
    case 'activated': return `Contract activated after invoice ${detail.reference} was verified`;
    case 'suspended': return `Contract suspended: ${detail.reason}`;
    case 'reinstated': return `Contract reinstated as ${detail.status}`;
    default: return action;
  }
}
