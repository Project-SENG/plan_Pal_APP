// DC-070 web screens: wording from the server's numbers, role-gated controls, and no path to task data.
import { readdirSync, readFileSync } from 'node:fs';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { ClaimsPanel, ContractCard, InvitationsPanel, MembersTable, SeatsPanel } from '../../apps/web/src/features/institution/parts';
import type { Contract, Role } from '../../apps/web/src/features/institution/api';
import { assignableRoles, can, describeContract, invitableRoles, mayRemoveMember, ROLE_ACTIONS, seatBounds } from '../../apps/web/src/features/institution/rules';
import { MATRIX, ROLES, mayChangeRole, mayInvite, mayRemove } from '../../apps/api/src/modules/organizations/permissions';

const base: Contract = { organization_id: 'o', state: 'active', seat_quantity: 25, seat_limit: 20, seats_used: 6, starts_at: '2026-12-01T08:00:00Z', ends_at: '2027-12-01T08:00:00Z',
  grace_ends_at: '2027-12-15T08:00:00Z', days_to_end: 346, days_to_grace_end: 360, activated_at: '2026-12-02T08:00:00Z', admits_new_members: true };
const html = (node: unknown) => renderToStaticMarkup(node as never);
const noop = () => undefined;

describe('the screens follow the API permission matrix', () => {
  it('shows exactly what the API allows, role by role', () => {
    for (const [action, roles] of Object.entries(ROLE_ACTIONS)) expect([...roles].sort(), action).toEqual([...MATRIX[action as keyof typeof MATRIX]].sort());
  });
  it('offers the same role choices as the API accepts', () => {
    for (const actor of ROLES) {
      for (const invited of ['admin', 'billing', 'member'] as const) expect(invitableRoles(actor).includes(invited), `${actor} invites ${invited}`).toBe(mayInvite(actor, invited));
      for (const target of ROLES) {
        expect(mayRemoveMember(actor, target), `${actor} removes ${target}`).toBe(mayRemove(actor, target));
        for (const next of ROLES) if (next !== target) expect(assignableRoles(actor, target).includes(next), `${actor} sets ${target} to ${next}`).toBe(mayChangeRole(actor, target, next));
      }
    }
  });
});

describe('contract wording', () => {
  it('says what is true for every state', () => {
    expect(describeContract({ ...base }).message).toBe('Active until 1 Dec 2027, 346 days left.');
    expect(describeContract({ ...base, days_to_end: 1 }).message).toContain('1 day left');
    const grace = describeContract({ ...base, state: 'grace', days_to_end: -3, days_to_grace_end: 11 });
    expect(grace.label).toBe('Grace period'); expect(grace.message).toContain('ended on 1 Dec 2027'); expect(grace.message).toContain('until 15 Dec 2027 (11 days left)'); expect(grace.message).toContain('new members can still join');
    const expired = describeContract({ ...base, state: 'expired', days_to_end: -20, days_to_grace_end: -6, admits_new_members: false });
    expect(expired.tone).toBe('err'); expect(expired.message).toContain('no new members can join');
    expect(describeContract({ ...base, state: 'suspended', admits_new_members: false }).message).toContain('suspended');
    const pending = describeContract({ ...base, state: 'pending', admits_new_members: false });
    expect(pending.message).toContain('does not activate the contract');
    expect(describeContract({ ...base, state: 'none', seat_quantity: null }).label).toBe('No contract');
  });
  it('renders seats against the contract quantity', () => {
    const markup = html(createElement(ContractCard, { contract: base }));
    expect(markup).toContain('6 of 20 (contract allows 25)'); expect(markup).toContain('Grace period ends'); expect(markup).toContain('>Active<');
  });
  it('bounds the seat limit between members seated and the contract quantity', () => {
    expect(seatBounds(base)).toEqual({ min: 6, max: 25 });
    expect(seatBounds({ ...base, seat_quantity: null, seats_used: 0 })).toEqual({ min: 1, max: 100 });
  });
});

describe('role-gated controls', () => {
  const members = (me: string) => [{ user_id: me, role: 'x' as Role, joined_at: '2026-12-01T00:00:00Z' }];
  const table = (role: Role) => html(createElement(MembersTable, { role, me: 'me00000000', busy: false, onRole: noop, onRemove: noop, onTransfer: noop, members: [
    { user_id: 'me00000000', role, joined_at: '2026-12-01T00:00:00Z' },
    { user_id: 'own00000000', role: 'owner', joined_at: '2026-12-01T00:00:00Z' },
    { user_id: 'adm00000000', role: 'admin', joined_at: '2026-12-01T00:00:00Z' },
    { user_id: 'mem00000000', role: 'member', joined_at: '2026-12-01T00:00:00Z' }] }));
  it('lets a plain member only leave', () => {
    const markup = table('member');
    expect(markup).toContain('>Leave<'); expect(markup).not.toContain('>Remove<'); expect(markup).not.toContain('Make owner'); expect(markup).not.toContain('<select');
    expect(members('a')).toHaveLength(1);
  });
  it('lets an admin manage members but not admins or owners', () => {
    const markup = table('admin');
    expect(markup.match(/>Remove</g)).toHaveLength(1); // only the member row
    expect(markup).not.toContain('Make owner');
  });
  it('lets an owner remove anyone else and hand over ownership', () => {
    const markup = table('owner');
    expect(markup.match(/>Remove</g)).toHaveLength(2 + 1);
    expect(markup.match(/Make owner/g)).toHaveLength(2);
  });
  it('shows invitations to owners and admins only, with no admin role for admins', () => {
    const panel = (role: Role, created: string | null = null) => html(createElement(InvitationsPanel, { role, invitations: [], created, admits: true, busy: false, onCreate: noop, onRevoke: noop, onDismiss: noop }));
    expect(panel('member')).toBe(''); expect(panel('billing')).toBe('');
    expect(panel('admin')).not.toContain('>Admin<'); expect(panel('owner')).toContain('>Admin<');
    const shown = panel('owner', 'ONE-TIME-CODE-123');
    expect(shown).toContain('ONE-TIME-CODE-123'); expect(shown).toContain('shown only once');
    expect(html(createElement(InvitationsPanel, { role: 'owner', invitations: [], created: null, admits: false, busy: false, onCreate: noop, onRevoke: noop, onDismiss: noop }))).toContain('does not admit new members');
  });
  it('shows seats to owners and billing, and invoices to owners and billing, never to admins or members', () => {
    for (const role of ['admin', 'member'] as Role[]) {
      expect(html(createElement(SeatsPanel, { role, contract: base, busy: false, onChange: noop }))).toBe('');
      expect(html(createElement(ClaimsPanel, { role, claims: [], busy: false, onClaim: noop }))).toBe('');
    }
    const seats = html(createElement(SeatsPanel, { role: 'billing', contract: base, busy: false, onChange: noop }));
    expect(seats).toContain('Between 6 (people already seated) and 25 (your contract quantity)');
    const claims = html(createElement(ClaimsPanel, { role: 'billing', claims: [{ id: 'c', reference: 'INV-1', note: null, state: 'claimed', claimed_at: '2026-12-03T00:00:00Z', decided_at: null }], busy: false, onClaim: noop }));
    expect(claims).toContain('does not change your contract'); expect(claims).toContain('Waiting for finance'); expect(claims).toContain('INV-1');
  });
});

describe('no path to task data', () => {
  it('never calls a task endpoint from the institution screens', () => {
    const dir = 'apps/web/src/features/institution';
    for (const file of readdirSync(dir).filter((f) => /\.tsx?$/.test(f))) expect(readFileSync(`${dir}/${file}`, 'utf8'), file).not.toMatch(/\/tasks|\/lists|\/plans|\/schedule|\/commands|\/voice/);
  });
  it('can() agrees with the table for unknown actions', () => { expect(can('owner', 'tasks.read')).toBe(false); });
});
