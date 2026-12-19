import { useState, type FormEvent } from 'react';
import { Banner } from '../../components/Parts';
import type { Contract, Invitation, InvoiceClaim, Member, Role } from './api';
import { assignableRoles, can, describeContract, formatDate, invitableRoles, mayRemoveMember, ROLE_LABEL, seatBounds } from './rules';

/** Contract state, quantity, seats used and the dates, in the server's numbers. */
export function ContractCard({ contract }: { contract: Contract }) {
  const view = describeContract(contract);
  const quantity = contract.seat_quantity;
  return <section className="pp-card inst-card" aria-labelledby="inst-contract" data-testid="contract-card">
    <h2 id="inst-contract">Contract <span className={`pp-tag inst-state inst-state--${contract.state}`} data-testid="contract-state">{view.label}</span></h2>
    <Banner kind={view.tone}>{view.message}</Banner>
    <dl className="inst-facts">
      <div><dt>Seats in use</dt><dd data-testid="seats-used">{contract.seats_used} of {contract.seat_limit}{quantity !== null ? ` (contract allows ${quantity})` : ''}</dd></div>
      {contract.starts_at && <div><dt>Starts</dt><dd>{formatDate(contract.starts_at)}</dd></div>}
      {contract.ends_at && <div><dt>Ends</dt><dd>{formatDate(contract.ends_at)}</dd></div>}
      {contract.grace_ends_at && <div><dt>Grace period ends</dt><dd>{formatDate(contract.grace_ends_at)}</dd></div>}
    </dl>
    <meter className="inst-meter" min={0} max={contract.seat_limit} value={contract.seats_used} aria-label="Seats in use" />
  </section>;
}

export function MembersTable({ role, me, members, busy, onRole, onRemove, onTransfer }: {
  role: Role; me: string; members: readonly Member[]; busy: boolean;
  onRole: (member: Member, next: Role) => void; onRemove: (member: Member) => void; onTransfer: (member: Member) => void;
}) {
  return <section className="pp-card inst-card" aria-labelledby="inst-members">
    <h2 id="inst-members">Members</h2>
    <p className="pp-hint">Roles manage people and seats. No role can read another person&apos;s tasks.</p>
    <table className="inst-table">
      <thead><tr><th scope="col">Member</th><th scope="col">Role</th><th scope="col">Joined</th><th scope="col"><span className="sr-only">Actions</span></th></tr></thead>
      <tbody>{members.map((member) => {
        const self = member.user_id === me;
        const roles = self ? [] : assignableRoles(role, member.role);
        return <tr key={member.user_id}>
          <td>{self ? 'You' : `Member ${member.user_id.slice(0, 8)}`}</td>
          <td>{roles.length === 0 ? ROLE_LABEL[member.role] : <select className="pp-input" aria-label={`Role of member ${member.user_id.slice(0, 8)}`} value={member.role} disabled={busy}
            onChange={(event) => onRole(member, event.target.value as Role)}>
            <option value={member.role}>{ROLE_LABEL[member.role]}</option>
            {roles.map((next) => <option key={next} value={next}>{ROLE_LABEL[next]}</option>)}
          </select>}</td>
          <td>{formatDate(member.joined_at)}</td>
          <td className="sh-actions">
            {!self && can(role, 'ownership.transfer') && member.role !== 'owner' && <button type="button" className="pp-btn" disabled={busy} onClick={() => onTransfer(member)}>Make owner</button>}
            {!self && mayRemoveMember(role, member.role) && <button type="button" className="pp-btn pp-btn--danger" disabled={busy} onClick={() => onRemove(member)}>Remove</button>}
            {self && can(role, 'leave') && <button type="button" className="pp-btn" disabled={busy} onClick={() => onRemove(member)}>Leave</button>}
          </td>
        </tr>;
      })}</tbody>
    </table>
  </section>;
}

export function InvitationsPanel({ role, invitations, created, admits, busy, onCreate, onRevoke, onDismiss }: {
  role: Role; invitations: readonly Invitation[]; created: string | null; admits: boolean; busy: boolean;
  onCreate: (role: 'admin' | 'billing' | 'member', label: string) => void; onRevoke: (invitation: Invitation) => void; onDismiss: () => void;
}) {
  const roles = invitableRoles(role);
  const [choice, setChoice] = useState<'admin' | 'billing' | 'member'>('member');
  const [label, setLabel] = useState('');
  if (!can(role, 'invitations.read')) return null;
  const submit = (event: FormEvent) => { event.preventDefault(); onCreate(choice, label); setLabel(''); };
  return <section className="pp-card inst-card" aria-labelledby="inst-invites">
    <h2 id="inst-invites">Invitations</h2>
    {!admits && <Banner kind="warn">The contract does not admit new members right now. Invitations can be created, but nobody can join until it is active.</Banner>}
    {created && <div className="inst-token" role="status" data-testid="invitation-token">
      <p><strong>Copy this invitation code now.</strong> It is shown only once and cannot be recovered. Anyone who has it can join with the role you chose, so send it privately.</p>
      <code>{created}</code>
      <div className="sh-actions"><button type="button" className="pp-btn" onClick={() => void navigator.clipboard?.writeText(created)}>Copy</button><button type="button" className="pp-btn pp-btn--ghost" onClick={onDismiss}>I have copied it</button></div>
    </div>}
    {can(role, 'invitations.create') && <form onSubmit={submit} className="inst-form">
      <div className="pp-field"><label className="pp-label" htmlFor="invite-role">Role</label>
        <select id="invite-role" className="pp-input" value={choice} onChange={(event) => setChoice(event.target.value as typeof choice)}>{roles.map((r) => <option key={r} value={r}>{ROLE_LABEL[r]}</option>)}</select></div>
      <div className="pp-field"><label className="pp-label" htmlFor="invite-label">Label (optional)</label>
        <input id="invite-label" className="pp-input" maxLength={80} value={label} onChange={(event) => setLabel(event.target.value)} placeholder="For example: Autumn cohort" /></div>
      <button type="submit" className="pp-btn pp-btn--primary" disabled={busy}>Create invitation</button>
    </form>}
    {invitations.length === 0 ? <p className="pp-hint">No open invitations.</p> : <ul className="inst-list">{invitations.map((invitation) => <li key={invitation.id}>
      <span>{ROLE_LABEL[invitation.role]}{invitation.label ? ` · ${invitation.label}` : ''} · expires {formatDate(invitation.expires_at)}</span>
      {can(role, 'invitations.revoke') && <button type="button" className="pp-btn" disabled={busy} onClick={() => onRevoke(invitation)}>Revoke</button>}
    </li>)}</ul>}
  </section>;
}

export function SeatsPanel({ role, contract, busy, onChange }: { role: Role; contract: Contract; busy: boolean; onChange: (seats: number) => void }) {
  const { min, max } = seatBounds(contract);
  const [value, setValue] = useState(String(contract.seat_limit));
  if (!can(role, 'seats.manage')) return null;
  const seats = Number(value);
  const valid = Number.isInteger(seats) && seats >= min && seats <= max;
  return <section className="pp-card inst-card" aria-labelledby="inst-seats">
    <h2 id="inst-seats">Seats</h2>
    <form className="inst-form" onSubmit={(event) => { event.preventDefault(); if (valid) onChange(seats); }}>
      <div className="pp-field"><label className="pp-label" htmlFor="seat-limit">Seat limit</label>
        <input id="seat-limit" className="pp-input" type="number" inputMode="numeric" min={min} max={max} step={1} value={value} onChange={(event) => setValue(event.target.value)} aria-describedby="seat-hint" />
        <p id="seat-hint" className="pp-hint" data-testid="seat-hint">Between {min} (people already seated) and {max}{contract.seat_quantity !== null ? ' (your contract quantity)' : ''}. To buy more seats, ask finance to change the contract.</p></div>
      <button type="submit" className="pp-btn pp-btn--primary" disabled={busy || !valid || seats === contract.seat_limit}>Save seat limit</button>
    </form>
  </section>;
}

export function ClaimsPanel({ role, claims, busy, onClaim }: { role: Role; claims: readonly InvoiceClaim[]; busy: boolean; onClaim: (reference: string, note: string) => void }) {
  const [reference, setReference] = useState('');
  const [note, setNote] = useState('');
  if (!can(role, 'invoices.read')) return null;
  const valid = /^[A-Za-z0-9._/-]{1,64}$/.test(reference.trim());
  return <section className="pp-card inst-card" aria-labelledby="inst-claims">
    <h2 id="inst-claims">Invoices</h2>
    <Banner kind="info">Tell finance an invoice is paid. Finance checks it against their records; only then does the contract become active. Saying it is paid does not change your contract.</Banner>
    {can(role, 'invoices.claim') && <form className="inst-form" onSubmit={(event) => { event.preventDefault(); if (valid) { onClaim(reference, note); setReference(''); setNote(''); } }}>
      <div className="pp-field"><label className="pp-label" htmlFor="claim-reference">Invoice reference</label>
        <input id="claim-reference" className="pp-input" maxLength={64} value={reference} onChange={(event) => setReference(event.target.value)} placeholder="INV-2027-001" />
        <p className="pp-hint">Letters, digits and . _ / - only.</p></div>
      <div className="pp-field"><label className="pp-label" htmlFor="claim-note">Note for finance (optional)</label>
        <input id="claim-note" className="pp-input" maxLength={200} value={note} onChange={(event) => setNote(event.target.value)} /></div>
      <button type="submit" className="pp-btn pp-btn--primary" disabled={busy || !valid}>I have paid this invoice</button>
    </form>}
    {claims.length === 0 ? <p className="pp-hint">No invoices reported yet.</p> : <ul className="inst-list">{claims.map((claim) => <li key={claim.id}>
      <span>{claim.reference} · reported {formatDate(claim.claimed_at)}</span>
      <span className={`pp-tag inst-claim inst-claim--${claim.state}`}>{claim.state === 'claimed' ? 'Waiting for finance' : claim.state === 'verified' ? 'Verified' : 'Not accepted'}</span>
    </li>)}</ul>}
  </section>;
}
