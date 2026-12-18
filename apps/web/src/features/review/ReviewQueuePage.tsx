import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Banner, EmptyState, LoadingRows } from '../../components/Parts';
import { useIdentity } from '../identity/IdentityContext';
import { ApiError } from '../identity/session';

// DC-048: tasks held because the owner's daily AI quota ran out, plus the operator cost dashboard.
interface HeldJob { id: string; task_title: string | null; error: { error: { message: string } } | null }
interface Dashboard {
  threshold_micros: number;
  today_micros: number;
  over_budget: boolean;
  protection: { active: boolean; trip_count: number };
  spend: { day: string; provider: string; model: string; unit: string; price_version: string; basis: string; quantity: number; cost_micros: number; events: number }[];
}

// Costs are stored in micro-units; the dashboard shows them as estimates, not invoices.
const money = (value: number) => (value / 1_000_000).toFixed(2);

export function ReviewQueuePage() {
  const { session, account } = useIdentity();
  const cache = useQueryClient();
  const owner = session?.user.id;

  const review = useQuery({
    queryKey: [owner, 'review-queue'], enabled: Boolean(session), retry: false, refetchInterval: 15_000,
    queryFn: () => account.request('/api/v1/jobs/review') as Promise<{ items: HeldJob[]; truncated: boolean }>,
  });
  // Non-operators get 404 from this endpoint, so the dashboard section is simply hidden for them.
  const dashboard = useQuery({
    queryKey: [owner, 'usage-dashboard'], enabled: Boolean(session), retry: false,
    queryFn: () => account.request('/api/v1/usage/dashboard') as Promise<Dashboard>,
  });
  const dashboardHidden = dashboard.error instanceof ApiError && dashboard.error.status === 404;

  const refresh = () => cache.invalidateQueries({ queryKey: [owner, 'review-queue'] });
  const onActionError = (error: Error) => {
    // A 409 means the job already changed elsewhere, so the list must be reloaded.
    if (error instanceof ApiError && error.status === 409) void refresh();
  };
  const retry = useMutation({
    mutationFn: (id: string) => account.request(`/api/v1/jobs/${id}/retry`, { method: 'POST' }),
    onSuccess: refresh, onError: onActionError,
  });
  const dismiss = useMutation({
    mutationFn: (id: string) => account.request(`/api/v1/jobs/${id}`, { method: 'DELETE' }),
    onSuccess: refresh, onError: onActionError,
  });

  if (!session) return <EmptyState title="Sign in to see your review queue" text="Your queue is private to your account." />;
  if (review.isPending) return <LoadingRows />;
  if (review.isError) {
    return <Banner kind="err" action={<button type="button" className="pp-btn" onClick={() => void review.refetch()}>Try again</button>}>We could not load your review queue. Nothing was changed.</Banner>;
  }

  const items = review.data.items;
  const actionError = retry.error ?? dismiss.error;
  const busy = retry.isPending || dismiss.isPending;

  return (
    <div className="sh-page">
      <div className="sh-page-head"><h1 tabIndex={-1}>AI review queue</h1></div>
      <section className="sh-card" aria-labelledby="queue-heading">
        <h2 id="queue-heading">Waiting for review <span>{items.length}</span></h2>
        <p className="plan-empty">These tasks were not classified because your daily AI quota ran out. Their priority is unchanged. Retry one when you want to use quota for it, or dismiss it and set the priority yourself.</p>
        {actionError && (
          <Banner kind="err">
            {actionError instanceof ApiError && actionError.status === 409
              ? 'This job changed elsewhere. The list has been refreshed.'
              : 'That could not be done. Nothing else changed. Try again.'}
          </Banner>
        )}
        {items.length === 0
          ? <p className="plan-empty">Nothing is waiting for review.</p>
          : (
            <ul className="plan-list">
              {items.map((job) => {
                const name = job.task_title ?? 'this task';
                return (
                  <li key={job.id}>
                    <strong>{name}</strong>{' '}
                    <span className="plan-why">{job.error?.error.message ?? 'Waiting for review.'}</span>
                    <div className="sh-actions">
                      <button type="button" className="pp-btn pp-btn--primary" aria-label={`Retry classification for ${name}`} disabled={busy} onClick={() => retry.mutate(job.id)}>Retry classification</button>
                      <button type="button" className="pp-btn pp-btn--ghost" aria-label={`Dismiss ${name} from review`} disabled={busy} onClick={() => dismiss.mutate(job.id)}>Dismiss</button>
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
        {review.data.truncated && <p className="plan-empty">Only the 50 most recent tasks are shown. Retry or dismiss some to see the rest.</p>}
      </section>

      {dashboard.isError && !dashboardHidden && (
        <Banner kind="err" action={<button type="button" className="pp-btn" onClick={() => void dashboard.refetch()}>Try again</button>}>The cost dashboard could not be loaded.</Banner>
      )}
      {dashboard.data && !dashboardHidden && (
        <section className="sh-card" aria-labelledby="usage-heading">
          <h2 id="usage-heading">Operator cost dashboard</h2>
          <p className="plan-empty">Costs are estimates from the price book in use, not invoices.</p>
          <dl>
            <dt>Today (estimated)</dt><dd>{money(dashboard.data.today_micros)}</dd>
            <dt>Daily alert threshold</dt><dd>{money(dashboard.data.threshold_micros)}</dd>
            <dt>Over budget</dt><dd>{dashboard.data.over_budget ? 'Yes' : 'No'}</dd>
            <dt>Provider protection</dt><dd>{dashboard.data.protection.active ? 'Active' : 'Inactive'} (tripped {dashboard.data.protection.trip_count} times)</dd>
          </dl>
          {dashboard.data.spend.length === 0
            ? <p className="plan-empty">No usage in the last 7 days.</p>
            : (
              <table>
                <thead><tr><th>Day</th><th>Provider</th><th>Model</th><th>Unit</th><th>Quantity</th><th>Estimated cost</th><th>Events</th></tr></thead>
                <tbody>
                  {dashboard.data.spend.map((row) => (
                    <tr key={`${row.day}-${row.provider}-${row.model}-${row.unit}-${row.price_version}-${row.basis}`}>
                      <td>{row.day}</td><td>{row.provider}</td><td>{row.model}</td><td>{row.unit}</td>
                      <td>{row.quantity}</td><td>{money(row.cost_micros)}</td><td>{row.events}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
        </section>
      )}
    </div>
  );
}
