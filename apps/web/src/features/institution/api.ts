/** DC-069 and DC-070 calls: organizations, members, invitations, seats, contract and invoice claims. Nothing here touches tasks. */
import type { AccountSession } from '../identity/session';

export type Role = 'owner' | 'admin' | 'billing' | 'member';
export type ContractState = 'none' | 'pending' | 'active' | 'grace' | 'expired' | 'suspended';
export type Organization = { id: string; name: string; role: Role; seat_limit: number; seats_used: number; created_at: string };
export type Member = { user_id: string; role: Role; joined_at: string };
export type Invitation = { id: string; role: Exclude<Role, 'owner'>; label: string | null; created_at: string; expires_at: string };
export type Contract = {
  organization_id: string; state: ContractState; seat_quantity: number | null; seat_limit: number; seats_used: number;
  starts_at: string | null; ends_at: string | null; grace_ends_at: string | null; days_to_end: number | null; days_to_grace_end: number | null;
  activated_at: string | null; admits_new_members: boolean;
};
export type InvoiceClaim = { id: string; reference: string; note: string | null; state: 'claimed' | 'verified' | 'rejected'; claimed_at: string; decided_at: string | null };

const json = (method: string, body?: unknown): RequestInit => ({ method, ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }) });
const base = (id: string) => `/api/v1/organizations/${encodeURIComponent(id)}`;

export const listOrganizations = (a: AccountSession) => a.request('/api/v1/organizations') as Promise<{ items: Organization[] }>;
export const createOrganization = (a: AccountSession, name: string) => a.request('/api/v1/organizations', json('POST', { name })) as Promise<Organization>;
export const listMembers = (a: AccountSession, id: string) => a.request(`${base(id)}/members`) as Promise<{ items: Member[] }>;
export const changeRole = (a: AccountSession, id: string, member: string, role: Role) => a.request(`${base(id)}/members/${encodeURIComponent(member)}`, json('PATCH', { role })) as Promise<Member>;
export const removeMember = (a: AccountSession, id: string, member: string) => a.request(`${base(id)}/members/${encodeURIComponent(member)}`, json('DELETE')) as Promise<unknown>;
export const listInvitations = (a: AccountSession, id: string) => a.request(`${base(id)}/invitations`) as Promise<{ items: Invitation[] }>;
export const createInvitation = (a: AccountSession, id: string, role: Exclude<Role, 'owner'>, label: string) =>
  a.request(`${base(id)}/invitations`, json('POST', { role, ...(label.trim() ? { label: label.trim() } : {}) })) as Promise<{ invitation: Invitation; token: string }>;
export const revokeInvitation = (a: AccountSession, id: string, invitation: string) => a.request(`${base(id)}/invitations/${encodeURIComponent(invitation)}`, json('DELETE')) as Promise<unknown>;
export const acceptInvitation = (a: AccountSession, token: string) => a.request('/api/v1/organization-invitations/accept', json('POST', { token: token.trim() })) as Promise<Organization>;
export const transferOwnership = (a: AccountSession, id: string, newOwner: string) => a.request(`${base(id)}/ownership-transfer`, json('POST', { new_owner_id: newOwner })) as Promise<Organization>;
export const updateSeats = (a: AccountSession, id: string, seatLimit: number) => a.request(`${base(id)}/seats`, json('PATCH', { seat_limit: seatLimit })) as Promise<Organization>;
export const readContract = (a: AccountSession, id: string) => a.request(`${base(id)}/contract`) as Promise<Contract>;
export const listClaims = (a: AccountSession, id: string) => a.request(`${base(id)}/invoice-claims`) as Promise<{ items: InvoiceClaim[] }>;
export const createClaim = (a: AccountSession, id: string, reference: string, note: string) =>
  a.request(`${base(id)}/invoice-claims`, json('POST', { reference: reference.trim(), ...(note.trim() ? { note: note.trim() } : {}) })) as Promise<InvoiceClaim>;
