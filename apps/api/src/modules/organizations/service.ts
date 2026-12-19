import { createHash, randomBytes } from 'node:crypto';
import type { DatabaseDependency } from '../../database.js';
import { DomainError, ENSURE_PROFILE, missing, type Client } from '../domain/http.js';
import type { EntitlementGate } from '../entitlements/service.js';
import { may, mayChangeRole, mayInvite, mayRemove, type Action, type Role } from './permissions.js';

export const INVITATION_DAYS = 7;
export const MAX_PENDING_INVITATIONS = 100;
export const MAX_OWNED_ORGANIZATIONS = 5;
const SEAT_LIMIT_CODE = 'P0691';
const LAST_OWNER_CODE = 'P0692';
const CONTRACT_INACTIVE_CODE = 'P0693';
const CONTRACT_CEILING_CODE = 'P0694';

export type OrganizationView = Readonly<{ id: string; name: string; role: Role; seat_limit: number; seats_used: number; created_at: string }>;

const forbidden = () => new DomainError(403, 'FORBIDDEN', 'Your role does not allow this.');
const noSeat = () => new DomainError(409, 'SEAT_LIMIT_REACHED', 'The organization has no free seat.');
const lastOwner = () => new DomainError(409, 'LAST_OWNER_REQUIRED', 'An organization needs an owner. Transfer ownership first.');
const already = () => new DomainError(409, 'ALREADY_MEMBER', 'You are already a member of this organization.');
const badInvitation = () => new DomainError(404, 'NOT_FOUND', 'This invitation is not valid.'); // unknown, expired, used and revoked look the same

const hashToken = (token: string) => createHash('sha256').update(token).digest('hex');
const iso = (value: unknown) => new Date(value as string).toISOString();

/** Maps the database guards (seat limit, last owner, duplicate member) to domain errors. */
export function mapDatabaseError(error: unknown): never {
  const code = (error as { code?: string }).code;
  if (code === SEAT_LIMIT_CODE) throw noSeat();
  if (code === LAST_OWNER_CODE) throw lastOwner();
  if (code === CONTRACT_INACTIVE_CODE) throw new DomainError(409, 'CONTRACT_INACTIVE', 'The institution contract does not admit new members right now.');
  if (code === CONTRACT_CEILING_CODE) throw new DomainError(409, 'SEAT_LIMIT_REACHED', 'The seat limit cannot exceed the contracted quantity.');
  if (code === '23505') throw already();
  throw error;
}

/**
 * DC-069. Every method runs in one transaction and starts from the caller's identity: the caller's role in the named organization
 * is looked up first, and an organization the caller does not belong to is answered exactly like one that does not exist (404).
 * Every later query is scoped by that organization id, so an id belonging to another organization (a member, an invitation)
 * finds nothing. No method reads or writes a task table.
 */
export class OrganizationService {
  constructor(private readonly database: DatabaseDependency, private readonly options: { gate?: EntitlementGate; requirePaidToCreate?: boolean; now?: () => number } = {}) {}

  #tx<T>(run: (client: Client) => Promise<T>): Promise<T> {
    if (!this.database.transaction) throw new DomainError(503, 'PROVIDER_UNAVAILABLE', 'Data service is unavailable.');
    return this.database.transaction(run);
  }

  async #role(client: Client, orgId: string, user: string, action?: Action): Promise<Role> {
    const { rows } = await client.query<{ role: Role }>('SELECT role FROM organization_members WHERE org_id = $1 AND user_id = $2', [orgId, user]);
    const role = rows[0]?.role;
    if (!role) throw missing();
    if (action && !may(role, action)) throw forbidden();
    return role;
  }

  async #view(client: Client, orgId: string, role: Role): Promise<OrganizationView> {
    const { rows } = await client.query(
      `SELECT o.id, o.name, o.seat_limit, o.created_at, (SELECT count(*)::int FROM organization_members m WHERE m.org_id = o.id) AS seats_used FROM organizations o WHERE o.id = $1`, [orgId]);
    if (!rows[0]) throw missing();
    const row = rows[0];
    return { id: row.id, name: row.name, role, seat_limit: row.seat_limit, seats_used: row.seats_used, created_at: iso(row.created_at) };
  }

  async create(user: string, name: string): Promise<OrganizationView> {
    if (this.options.requirePaidToCreate && !(this.options.gate && await this.options.gate.allows(user.toLowerCase(), 'ai'))) {
      throw new DomainError(429, 'QUOTA_EXHAUSTED', 'Organizations are part of paid plans.');
    }
    return this.#tx(async (client) => {
      await client.query(ENSURE_PROFILE, [user]);
      await client.query('SELECT 1 FROM user_profiles WHERE owner_id = $1 FOR UPDATE', [user]); // one creation at a time per person, so the cap below holds
      const owned = await client.query<{ n: number }>("SELECT count(*)::int AS n FROM organization_members WHERE user_id = $1 AND role = 'owner'", [user]);
      if ((owned.rows[0]?.n ?? 0) >= MAX_OWNED_ORGANIZATIONS) throw new DomainError(422, 'VALIDATION_ERROR', `You can own at most ${MAX_OWNED_ORGANIZATIONS} organizations.`);
      const { rows } = await client.query<{ id: string }>('INSERT INTO organizations(name) VALUES ($1) RETURNING id', [name]);
      const id = rows[0]!.id;
      await client.query("INSERT INTO organization_members(org_id, user_id, role) VALUES ($1, $2, 'owner')", [id, user]);
      return this.#view(client, id, 'owner');
    });
  }

  list(user: string): Promise<{ items: OrganizationView[] }> {
    return this.#tx(async (client) => {
      const { rows } = await client.query<{ org_id: string; role: Role }>(
        'SELECT m.org_id, m.role FROM organization_members m JOIN organizations o ON o.id = m.org_id WHERE m.user_id = $1 ORDER BY o.created_at, o.id LIMIT 100', [user]);
      const items: OrganizationView[] = [];
      for (const row of rows) items.push(await this.#view(client, row.org_id, row.role));
      return { items };
    });
  }

  get(user: string, orgId: string): Promise<OrganizationView> {
    return this.#tx(async (client) => this.#view(client, orgId, await this.#role(client, orgId, user, 'org.read')));
  }

  members(user: string, orgId: string) {
    return this.#tx(async (client) => {
      await this.#role(client, orgId, user, 'members.read');
      const { rows } = await client.query('SELECT user_id, role, joined_at FROM organization_members WHERE org_id = $1 ORDER BY joined_at, user_id LIMIT 100', [orgId]);
      return { items: rows.map((row) => ({ user_id: row.user_id as string, role: row.role as Role, joined_at: iso(row.joined_at) })) };
    });
  }

  changeRole(user: string, orgId: string, target: string, next: Role) {
    return this.#tx(async (client) => {
      const actor = await this.#role(client, orgId, user, 'members.role');
      const found = await client.query<{ role: Role; joined_at: string }>('SELECT role, joined_at FROM organization_members WHERE org_id = $1 AND user_id = $2 FOR UPDATE', [orgId, target]);
      const row = found.rows[0];
      if (!row) throw missing();
      // Changing your own role is for owners only (stepping down), and the database still refuses it for the last owner.
      if (target === user && actor !== 'owner') throw forbidden();
      if (!mayChangeRole(actor, row.role, next)) throw forbidden();
      try { await client.query('UPDATE organization_members SET role = $3 WHERE org_id = $1 AND user_id = $2', [orgId, target, next]); }
      catch (error) { mapDatabaseError(error); }
      return { user_id: target, role: next, joined_at: iso(row.joined_at) };
    });
  }

  /** Removing yourself is leaving. Both are refused for the last owner. */
  remove(user: string, orgId: string, target: string): Promise<void> {
    return this.#tx(async (client) => {
      const actor = await this.#role(client, orgId, user, target === user ? 'leave' : 'members.remove');
      const found = await client.query<{ role: Role }>('SELECT role FROM organization_members WHERE org_id = $1 AND user_id = $2 FOR UPDATE', [orgId, target]);
      const row = found.rows[0];
      if (!row) throw missing();
      if (target !== user && !mayRemove(actor, row.role)) throw forbidden();
      try { await client.query('DELETE FROM organization_members WHERE org_id = $1 AND user_id = $2', [orgId, target]); }
      catch (error) { mapDatabaseError(error); }
    });
  }

  createInvitation(user: string, orgId: string, role: Exclude<Role, 'owner'>, label: string | undefined) {
    return this.#tx(async (client) => {
      const actor = await this.#role(client, orgId, user, 'invitations.create');
      if (!mayInvite(actor, role)) throw forbidden();
      await client.query('SELECT 1 FROM organizations WHERE id = $1 FOR UPDATE', [orgId]); // serializes the pending cap
      const pending = await client.query<{ n: number }>("SELECT count(*)::int AS n FROM organization_invitations WHERE org_id = $1 AND state = 'pending' AND expires_at > now()", [orgId]);
      if ((pending.rows[0]?.n ?? 0) >= MAX_PENDING_INVITATIONS) throw new DomainError(422, 'VALIDATION_ERROR', 'Too many pending invitations. Revoke some first.');
      const token = randomBytes(32).toString('base64url');
      const { rows } = await client.query(
        `INSERT INTO organization_invitations(org_id, token_hash, role, label, created_by, expires_at)
         VALUES ($1, $2, $3, $4, $5, now() + make_interval(days => $6)) RETURNING id, role, label, created_at, expires_at`,
        [orgId, hashToken(token), role, label ?? null, user, INVITATION_DAYS]);
      return { invitation: invitationView(rows[0]), token };
    });
  }

  listInvitations(user: string, orgId: string) {
    return this.#tx(async (client) => {
      await this.#role(client, orgId, user, 'invitations.read');
      const { rows } = await client.query(
        "SELECT id, role, label, created_at, expires_at FROM organization_invitations WHERE org_id = $1 AND state = 'pending' AND expires_at > now() ORDER BY created_at DESC, id LIMIT 200", [orgId]);
      return { items: rows.map(invitationView) };
    });
  }

  revokeInvitation(user: string, orgId: string, invitationId: string): Promise<void> {
    return this.#tx(async (client) => {
      await this.#role(client, orgId, user, 'invitations.revoke');
      const { rowCount } = await client.query("UPDATE organization_invitations SET state = 'revoked' WHERE id = $1 AND org_id = $2 AND state = 'pending'", [invitationId, orgId]);
      if (!rowCount) throw missing();
    });
  }

  /**
   * Redeems a token. The conditional UPDATE is what makes it single-use: of two simultaneous attempts, one row update wins and the other
   * finds no pending row. The member insert is in the same transaction, so a refused seat (full organization) rolls the redemption back
   * and the invitation stays usable. The seat guard trigger then decides, under the organization row lock, who gets the last seat.
   */
  accept(user: string, token: string): Promise<OrganizationView> {
    return this.#tx(async (client) => {
      await client.query(ENSURE_PROFILE, [user]);
      const claimed = await client.query<{ org_id: string; role: Exclude<Role, 'owner'> }>(
        `UPDATE organization_invitations SET state = 'accepted', accepted_by = $2, accepted_at = now()
         WHERE token_hash = $1 AND state = 'pending' AND expires_at > now() RETURNING org_id, role`, [hashToken(token), user]);
      const invitation = claimed.rows[0];
      if (!invitation) throw badInvitation();
      try { await client.query('INSERT INTO organization_members(org_id, user_id, role) VALUES ($1, $2, $3)', [invitation.org_id, user, invitation.role]); }
      catch (error) { mapDatabaseError(error); }
      return this.#view(client, invitation.org_id, invitation.role);
    });
  }

  /** Atomic: the new owner is promoted before the current owner steps down, so the organization is never ownerless. */
  transferOwnership(user: string, orgId: string, target: string): Promise<OrganizationView> {
    return this.#tx(async (client) => {
      await this.#role(client, orgId, user, 'ownership.transfer');
      if (target === user) throw new DomainError(422, 'VALIDATION_ERROR', 'Choose another member.');
      const found = await client.query('SELECT 1 FROM organization_members WHERE org_id = $1 AND user_id = $2 FOR UPDATE', [orgId, target]);
      if (!found.rowCount) throw missing();
      try {
        await client.query("UPDATE organization_members SET role = 'owner' WHERE org_id = $1 AND user_id = $2", [orgId, target]);
        await client.query("UPDATE organization_members SET role = 'admin' WHERE org_id = $1 AND user_id = $2", [orgId, user]);
      } catch (error) { mapDatabaseError(error); }
      return this.#view(client, orgId, 'admin');
    });
  }

  updateSeats(user: string, orgId: string, seatLimit: number): Promise<OrganizationView> {
    return this.#tx(async (client) => {
      const role = await this.#role(client, orgId, user, 'seats.manage');
      try { await client.query('UPDATE organizations SET seat_limit = $2 WHERE id = $1', [orgId, seatLimit]); }
      catch (error) { mapDatabaseError(error); }
      return this.#view(client, orgId, role);
    });
  }
}

function invitationView(row: Record<string, unknown>) {
  return { id: row.id as string, role: row.role as Exclude<Role, 'owner'>, label: (row.label as string | null) ?? null, created_at: iso(row.created_at), expires_at: iso(row.expires_at) };
}
