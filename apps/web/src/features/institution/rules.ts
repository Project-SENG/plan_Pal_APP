// Pure rules for the institution screens. No DOM, no React: unit-testable in Node.
import type { Contract, Role } from './api';

/**
 * What each role is shown. This only decides which controls appear; the API enforces the same table and answers 403 or 404 otherwise.
 * tests/foundation/institution.test.ts compares it with the API's permission matrix so the two cannot drift apart.
 */
export const ROLE_ACTIONS: Readonly<Record<string, readonly Role[]>> = {
  'members.read': ['owner', 'admin', 'billing', 'member'],
  leave: ['owner', 'admin', 'billing', 'member'],
  'invitations.read': ['owner', 'admin'], 'invitations.create': ['owner', 'admin'], 'invitations.revoke': ['owner', 'admin'],
  'members.remove': ['owner', 'admin'], 'members.role': ['owner', 'admin'],
  'seats.manage': ['owner', 'billing'], 'ownership.transfer': ['owner'],
  'contract.read': ['owner', 'admin', 'billing'], 'invoices.read': ['owner', 'billing'], 'invoices.claim': ['owner', 'billing'],
};
export const can = (role: Role, action: string) => (ROLE_ACTIONS[action] ?? []).includes(role);

/** Roles the person may hand out when inviting. Admins cannot create admins. */
export const invitableRoles = (role: Role): readonly ('admin' | 'billing' | 'member')[] => role === 'owner' ? ['member', 'billing', 'admin'] : role === 'admin' ? ['member', 'billing'] : [];
/** Roles an actor may set on a target. Admins manage billing contacts and members only; owners manage everyone. */
export function assignableRoles(actor: Role, target: Role): readonly Role[] {
  if (actor === 'owner') return ['owner', 'admin', 'billing', 'member'].filter((role) => role !== target) as Role[];
  if (actor === 'admin' && (target === 'billing' || target === 'member')) return (['billing', 'member'] as Role[]).filter((role) => role !== target);
  return [];
}
export const mayRemoveMember = (actor: Role, target: Role) => can(actor, 'members.remove') && (actor === 'owner' || target === 'billing' || target === 'member');

export const ROLE_LABEL: Readonly<Record<Role, string>> = { owner: 'Owner', admin: 'Admin', billing: 'Billing', member: 'Member' };

export const formatDate = (iso: string | null) => iso ? new Date(iso).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' }) : '';
const days = (n: number) => `${Math.abs(n)} day${Math.abs(n) === 1 ? '' : 's'}`;

export type Presentation = { tone: 'info' | 'warn' | 'err' | 'ok'; label: string; message: string };
/** The wording for each contract state, from the server's own numbers. The page never works out dates itself. */
export function describeContract(contract: Contract): Presentation {
  const end = formatDate(contract.ends_at), graceEnd = formatDate(contract.grace_ends_at);
  switch (contract.state) {
    case 'none': return { tone: 'info', label: 'No contract', message: 'This organization has no institution contract. Seats are managed by the owner.' };
    case 'pending': return { tone: 'warn', label: 'Awaiting payment verification', message: 'Finance has not verified an invoice yet. Telling us an invoice is paid does not activate the contract, and no new members can join until it is verified.' };
    case 'active': return { tone: 'ok', label: 'Active', message: contract.days_to_end !== null && contract.days_to_end >= 0 ? `Active until ${end}, ${days(contract.days_to_end)} left.` : `Active until ${end}.` };
    case 'grace': return { tone: 'warn', label: 'Grace period', message: `The contract ended on ${end}. Everyone keeps access and new members can still join until ${graceEnd}${contract.days_to_grace_end !== null ? ` (${days(contract.days_to_grace_end)} left)` : ''}. Ask finance to renew it.` };
    case 'expired': return { tone: 'err', label: 'Expired', message: `The contract and its grace period ended on ${graceEnd}. Existing members keep their access, but no new members can join until finance renews it.` };
    case 'suspended': return { tone: 'err', label: 'Suspended', message: 'Finance has suspended this contract. Existing members keep their access, but no new members can join until it is reinstated.' };
  }
}

/** Seat limits the organization may choose: at least the people already seated, at most the contracted quantity (or 100 without a contract). */
export const seatBounds = (contract: Contract) => ({ min: Math.max(1, contract.seats_used), max: contract.seat_quantity ?? 100 });
