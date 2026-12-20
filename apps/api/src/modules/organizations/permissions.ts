/**
 * DC-069 permission matrix. One table, read by the service and pinned by tests.
 *
 * There is deliberately NO action about tasks, lists, plans, notes, voice or commands. Organization roles administer
 * people and seats only. Task data stays keyed by owner_id and is readable only by its owner through the existing
 * endpoints; no organization role widens that.
 */
export const ROLES = ['owner', 'admin', 'billing', 'member'] as const;
export type Role = (typeof ROLES)[number];

export const ACTIONS = [
  'org.read', 'members.read', 'leave',
  'invitations.read', 'invitations.create', 'invitations.revoke',
  'members.remove', 'members.role',
  'seats.manage', 'ownership.transfer',
  'contract.read', 'invoices.read', 'invoices.claim',
  'funding.use', 'budget.read', 'budget.self',
] as const;
export type Action = (typeof ACTIONS)[number];

const everyone: readonly Role[] = ROLES;
export const MATRIX: Readonly<Record<Action, readonly Role[]>> = Object.freeze({
  'org.read': everyone,
  'members.read': everyone,
  leave: everyone,
  'invitations.read': ['owner', 'admin'],
  'invitations.create': ['owner', 'admin'],
  'invitations.revoke': ['owner', 'admin'],
  'members.remove': ['owner', 'admin'],
  'members.role': ['owner', 'admin'],
  'seats.manage': ['owner', 'billing'],
  'ownership.transfer': ['owner'],
  // DC-070: the contract is visible to those who run the organization and its billing. A claim says an invoice was paid; it never activates anything.
  'contract.read': ['owner', 'admin', 'billing'],
  'invoices.read': ['owner', 'billing'],
  'invoices.claim': ['owner', 'billing'],
  // DC-071: any active seat may name its organization as the funder of its own AI calls; the aggregate report and export are for those who
  // run the organization and its billing; every member reads only its own seat. No action here reaches task content.
  'funding.use': everyone,
  'budget.read': ['owner', 'admin', 'billing'],
  'budget.self': everyone,
});

export const may = (role: Role, action: Action) => MATRIX[action].includes(role);

/** Roles an actor may put on an invitation. Nobody invites an owner: ownership is transferred or granted to an existing member. */
export function mayInvite(actor: Role, invited: Exclude<Role, 'owner'>): boolean {
  if (!may(actor, 'invitations.create')) return false;
  return actor === 'owner' || invited === 'billing' || invited === 'member';
}

/** Admins manage billing contacts and members; only an owner touches admins and owners. */
export function mayRemove(actor: Role, target: Role): boolean {
  if (!may(actor, 'members.remove')) return false;
  return actor === 'owner' || target === 'billing' || target === 'member';
}

export function mayChangeRole(actor: Role, current: Role, next: Role): boolean {
  if (!may(actor, 'members.role') || current === next) return false;
  if (actor === 'owner') return true;
  return (current === 'billing' || current === 'member') && (next === 'billing' || next === 'member');
}
