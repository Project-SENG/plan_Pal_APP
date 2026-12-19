import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Banner, EmptyState, LoadingRows } from '../../components/Parts';
import { useIdentity } from '../identity/IdentityContext';
import { ApiError } from '../identity/session';
import * as api from './api';
import { ClaimsPanel, ContractCard, InvitationsPanel, MembersTable, SeatsPanel } from './parts';
import { can, ROLE_LABEL } from './rules';
import './institution.css';

const explain = (error: unknown) => error instanceof ApiError && error.detail ? error.detail : 'That did not work. Check your connection and try again.';

/**
 * DC-070: organization setup, invitations, roles, seats and the contract. Every number comes from the API. The page hides what a role
 * cannot do; the API enforces it. Nothing here reads task data.
 */
export function InstitutionPage() {
  const { account, session } = useIdentity();
  const me = session?.user.id ?? '';
  const cache = useQueryClient();
  const [selected, setSelected] = useState<string | null>(null);
  const [name, setName] = useState('');
  const [code, setCode] = useState('');
  const [token, setToken] = useState<string | null>(null);
  const [message, setMessage] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);

  const organizations = useQuery({ queryKey: [me, 'organizations'], queryFn: () => api.listOrganizations(account), enabled: Boolean(me), retry: false });
  const current = organizations.data?.items.find((item) => item.id === selected) ?? organizations.data?.items[0];
  const id = current?.id ?? '';
  const role = current?.role;
  const key = (part: string) => [me, 'organization', id, part];
  const contract = useQuery({ queryKey: key('contract'), queryFn: () => api.readContract(account, id), enabled: Boolean(id && role && can(role, 'contract.read')), retry: false });
  const members = useQuery({ queryKey: key('members'), queryFn: () => api.listMembers(account, id), enabled: Boolean(id), retry: false });
  const invitations = useQuery({ queryKey: key('invitations'), queryFn: () => api.listInvitations(account, id), enabled: Boolean(id && role && can(role, 'invitations.read')), retry: false });
  const claims = useQuery({ queryKey: key('claims'), queryFn: () => api.listClaims(account, id), enabled: Boolean(id && role && can(role, 'invoices.read')), retry: false });

  const refresh = () => cache.invalidateQueries({ queryKey: [me, 'organization'] }).then(() => cache.invalidateQueries({ queryKey: [me, 'organizations'] }));
  const act = useMutation({
    mutationFn: (run: () => Promise<unknown>) => run(),
    onSuccess: async () => { setMessage(null); await refresh(); },
    onError: (error) => setMessage({ kind: 'err', text: explain(error) }),
  });
  const run = (action: () => Promise<unknown>, done?: string) => act.mutate(async () => { const result = await action(); if (done) setMessage({ kind: 'ok', text: done }); return result; });

  if (organizations.isPending) return <LoadingRows />;
  if (organizations.isError) return <Banner kind="err" action={<button type="button" className="pp-btn" onClick={() => void organizations.refetch()}>Try again</button>}>Your organizations could not be loaded.</Banner>;

  return <div className="inst-page" data-testid="institution-page">
    <h1>Institution</h1>
    {message && <Banner kind={message.kind}>{message.text}</Banner>}
    {organizations.data.items.length === 0 && <EmptyState title="Only you so far" text="Create an organization, or paste an invitation code you received." />}
    {organizations.data.items.length > 1 && <div className="pp-field"><label className="pp-label" htmlFor="org-select">Organization</label>
      <select id="org-select" className="pp-input" value={id} onChange={(event) => { setSelected(event.target.value); setToken(null); }}>
        {organizations.data.items.map((item) => <option key={item.id} value={item.id}>{item.name} ({ROLE_LABEL[item.role]})</option>)}</select></div>}

    {current && role && <>
      <h2>{current.name} <span className="pp-tag">{ROLE_LABEL[role]}</span></h2>
      {contract.data ? <ContractCard contract={contract.data} />
        : role && can(role, 'contract.read') ? (contract.isError ? <Banner kind="err">The contract could not be loaded.</Banner> : <LoadingRows />)
        : <Banner kind="info">Contract details are visible to owners, admins and billing contacts. You are using a seat in {current.name}.</Banner>}
      {members.data ? <MembersTable role={role} me={me} members={members.data.items} busy={act.isPending}
        onRole={(member, next) => run(() => api.changeRole(account, id, member.user_id, next), 'Role changed.')}
        onRemove={(member) => run(() => api.removeMember(account, id, member.user_id), member.user_id === me ? 'You left the organization.' : 'Member removed.')}
        onTransfer={(member) => { if (window.confirm('Make this member the owner? You will become an admin.')) run(() => api.transferOwnership(account, id, member.user_id), 'Ownership transferred.'); }} />
        : members.isError ? <Banner kind="err">The member list could not be loaded.</Banner> : <LoadingRows />}
      <InvitationsPanel role={role} invitations={invitations.data?.items ?? []} created={token} admits={contract.data?.admits_new_members ?? true} busy={act.isPending}
        onCreate={(r, label) => act.mutate(async () => { const made = await api.createInvitation(account, id, r, label); setToken(made.token); })}
        onRevoke={(invitation) => run(() => api.revokeInvitation(account, id, invitation.id), 'Invitation revoked.')} onDismiss={() => setToken(null)} />
      {contract.data && <SeatsPanel key={contract.data.seat_limit} role={role} contract={contract.data} busy={act.isPending} onChange={(seats) => run(() => api.updateSeats(account, id, seats), 'Seat limit saved.')} />}
      <ClaimsPanel role={role} claims={claims.data?.items ?? []} busy={act.isPending} onClaim={(reference, note) => run(() => api.createClaim(account, id, reference, note), 'Sent to finance. The contract changes only after they verify it.')} />
    </>}

    <section className="pp-card inst-card" aria-labelledby="inst-setup">
      <h2 id="inst-setup">Set up or join</h2>
      <form className="inst-form" onSubmit={(event) => { event.preventDefault(); if (name.trim()) { run(() => api.createOrganization(account, name.trim()).then((org) => { setSelected(org.id); setName(''); }), 'Organization created.'); } }}>
        <div className="pp-field"><label className="pp-label" htmlFor="org-name">New organization name</label>
          <input id="org-name" className="pp-input" maxLength={80} value={name} onChange={(event) => setName(event.target.value)} /></div>
        <button type="submit" className="pp-btn pp-btn--primary" disabled={act.isPending || !name.trim()}>Create organization</button>
      </form>
      <form className="inst-form" onSubmit={(event) => { event.preventDefault(); if (code.trim()) run(() => api.acceptInvitation(account, code).then((org) => { setSelected(org.id); setCode(''); }), 'You joined the organization.'); }}>
        <div className="pp-field"><label className="pp-label" htmlFor="org-code">Invitation code</label>
          <input id="org-code" className="pp-input" autoComplete="off" value={code} onChange={(event) => setCode(event.target.value)} /></div>
        <button type="submit" className="pp-btn" disabled={act.isPending || code.trim().length < 20}>Join</button>
      </form>
    </section>
  </div>;
}
