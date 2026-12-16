import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { Link } from 'react-router-dom';
import { useIdentity } from '../identity/IdentityContext';
import { Banner, EmptyState, LoadingRows } from '../../components/Parts';
import { useShell } from '../../shell/ShellContext';
import {
  QUADRANTS,
  QUADRANT_LABELS,
  QUADRANT_MEANINGS,
  filterMatrix,
  partitionMatrix,
  priorityState,
  undoPriorityBody,
  type MatrixTaskDetail,
  type PriorityState,
  type Quadrant,
  type TaskStatus,
} from './model';
import { explanationLabel } from './labels';
import './matrix.css';

type TaskPage = { items: Array<{ id: string }>; nextCursor: string | null };

async function listTaskDetails(request: (path: string, init?: RequestInit) => Promise<unknown>): Promise<MatrixTaskDetail[]> {
  const details: MatrixTaskDetail[] = [];
  let cursor: string | null = null;
  do {
    const params = new URLSearchParams({ limit: '50' });
    if (cursor) params.set('cursor', cursor);
    const page = await request(`/api/v1/tasks?${params}`) as TaskPage;
    const batch = await Promise.all(page.items.map((item) => request(`/api/v1/tasks/${item.id}`) as Promise<MatrixTaskDetail>));
    details.push(...batch);
    cursor = page.nextCursor;
  } while (cursor);
  return details;
}

export function MatrixPage() {
  const { session, account } = useIdentity();
  const shell = useShell();
  const [status, setStatus] = useState<'all' | TaskStatus>('open');
  const [quadrant, setQuadrant] = useState<'all' | Quadrant>('all');
  const [search, setSearch] = useState('');
  const [undo, setUndo] = useState<{ taskId: string; title: string; previous: PriorityState } | null>(null);

  const matrix = useQuery({
    queryKey: ['matrix', session?.user.id],
    enabled: Boolean(session),
    queryFn: () => listTaskDetails(account.request.bind(account)),
  });

  if (!session) {
    return <EmptyState title="Sign in to view your matrix" text="Your priorities are private to your account." />;
  }
  if (matrix.isLoading) return <LoadingRows />;
  if (matrix.isError) return <Banner kind="err" action={<button type="button" className="pp-btn" onClick={() => void matrix.refetch()}>Try again</button>}>We could not load your matrix.</Banner>;

  const allItems = matrix.data ?? [];
  const filtered = filterMatrix(allItems, status, quadrant, search);
  const countsBase = filterMatrix(allItems, status, 'all', search);
  const partition = partitionMatrix(filtered);
  const basePartition = partitionMatrix(countsBase);

  const move = async (item: MatrixTaskDetail, target: Quadrant) => {
    const previous = priorityState(item.classification);
    try {
      await account.request(`/api/v1/tasks/${item.task.id}/priority`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ expected_version: item.task.version, quadrant: target }),
      });
      await matrix.refetch();
      setUndo({ taskId: item.task.id, title: item.task.title, previous });
      shell.notify(`Moved to ${QUADRANT_LABELS[target]}.`);
      // The row moved to another panel, so its focused control was removed: keep keyboard focus on the task (DC-028).
      requestAnimationFrame(() => {
        if (document.activeElement === document.body) document.getElementById(`move-${item.task.id}`)?.focus();
      });
    } catch (error) {
      await matrix.refetch(); // a version conflict means this view was out of date
      shell.notify(error instanceof Error ? error.message : 'Could not move the task.', 'error');
    }
  };

  const undoMove = async () => {
    if (!undo) return;
    try {
      const detail = await account.request(`/api/v1/tasks/${undo.taskId}`) as MatrixTaskDetail;
      await account.request(`/api/v1/tasks/${undo.taskId}/priority`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ expected_version: detail.task.version, ...undoPriorityBody(undo.previous) }),
      });
      await matrix.refetch();
      setUndo(null);
      shell.notify('Priority restored.');
    } catch (error) {
      await matrix.refetch();
      shell.notify(error instanceof Error ? error.message : 'Could not undo the move.', 'error');
    }
  };

  const setTaskStatus = async (item: MatrixTaskDetail, nextStatus: TaskStatus) => {
    try {
      await account.request(`/api/v1/tasks/${item.task.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ expected_version: item.task.version, status: nextStatus }),
      });
      await matrix.refetch();
      shell.notify(nextStatus === 'completed' ? 'Task completed.' : 'Task reopened.');
    } catch (error) {
      await matrix.refetch();
      shell.notify(error instanceof Error ? error.message : 'Could not update the task.', 'error');
    }
  };

  const renderTask = (item: MatrixTaskDetail) => (
    <article className="matrix-row" key={item.task.id}>
      <Link className="matrix-row-title" to={`/tasks/${item.task.id}`}>{item.task.title}</Link>
      {item.task.status === 'completed' && <span className="pp-tag pp-tag--unknown">Completed</span>}
      {explanationLabel(item.classification) && item.classification.explanation && (
        <p className="matrix-context">{explanationLabel(item.classification)}: {item.classification.explanation}</p>
      )}
      <label className="matrix-control">
        <span>Move to</span>
        <select
          id={`move-${item.task.id}`}
          value={item.classification.quadrant ?? ''}
          onChange={(event) => void move(item, event.currentTarget.value as Quadrant)}
          aria-label={`Move ${item.task.title} to a quadrant`}
        >
          {item.classification.quadrant === null && <option value="" disabled>Needs clarification</option>}
          {QUADRANTS.map((value) => <option key={value} value={value}>{QUADRANT_LABELS[value]}</option>)}
        </select>
      </label>
      {item.task.status === 'open'
        ? <button type="button" className="pp-btn pp-btn--ghost" aria-label={`Complete ${item.task.title}`} onClick={() => void setTaskStatus(item, 'completed')}>Complete</button>
        : <button type="button" className="pp-btn pp-btn--ghost" aria-label={`Reopen ${item.task.title}`} onClick={() => void setTaskStatus(item, 'open')}>Reopen</button>}
    </article>
  );

  return (
    <div className="sh-page matrix-page">
      <div className="sh-page-head">
        <h1 tabIndex={-1}>Matrix</h1>
      </div>
      <div className="matrix-toolbar" role="group" aria-label="Matrix filters">
        <label>
          <span>Search</span>
          <input className="pp-input" type="search" value={search} onChange={(event) => setSearch(event.currentTarget.value)} placeholder="Search tasks" />
        </label>
        <label>
          <span>Status</span>
          <select value={status} onChange={(event) => setStatus(event.currentTarget.value as 'all' | TaskStatus)}>
            <option value="open">Open</option>
            <option value="completed">Completed</option>
            <option value="all">All</option>
          </select>
        </label>
        <label>
          <span>Quadrant</span>
          <select value={quadrant} onChange={(event) => setQuadrant(event.currentTarget.value as 'all' | Quadrant)}>
            <option value="all">All quadrants</option>
            {QUADRANTS.map((value) => <option key={value} value={value}>{QUADRANT_LABELS[value]}</option>)}
          </select>
        </label>
      </div>

      {allItems.length > 0 && (
        <div className="matrix-summary" role="status" aria-label="Matrix counts">
          {QUADRANTS.map((value) => (
            <span key={value}>{QUADRANT_LABELS[value]}: {basePartition.quadrants[value].length}</span>
          ))}
          <span>Clarification: {basePartition.clarification.length}</span>
        </div>
      )}

      {undo && (
        <div className="matrix-undo" role="status">
          <span>Moved “{undo.title}”.</span>
          <button type="button" className="pp-btn pp-btn--ghost" onClick={() => void undoMove()}>Undo</button>
        </div>
      )}

      {allItems.length === 0 ? (
        <EmptyState title="No tasks to prioritise" text="Add a task, then place it in a quadrant.">
          <button type="button" className="pp-btn pp-btn--primary" onClick={shell.openAddTask}>Add task</button>
        </EmptyState>
      ) : filtered.length === 0 ? (
        <EmptyState title="No tasks match" text="Change the filters or add a task.">
          <button type="button" className="pp-btn" onClick={() => { setStatus('open'); setQuadrant('all'); setSearch(''); }}>Clear filters</button>
        </EmptyState>
      ) : (
        <>
          <section className="matrix-clarification" aria-labelledby="clarification-heading">
            <h2 id="clarification-heading">Needs clarification <span>{partition.clarification.length}</span></h2>
            {partition.clarification.length === 0
              ? <p>Everything has a priority.</p>
              : partition.clarification.map(renderTask)}
          </section>
          <div className="matrix-grid">
            {QUADRANTS.map((value) => (
              <section className="pp-panel-q matrix-quadrant" key={value} aria-labelledby={`quadrant-${value}`}>
                <h2 id={`quadrant-${value}`}>{QUADRANT_LABELS[value]} <span>{partition.quadrants[value].length}</span></h2>
                <p className="pp-hint">{QUADRANT_MEANINGS[value]}</p>
                {partition.quadrants[value].length === 0
                  ? <p className="matrix-empty">No tasks</p>
                  : partition.quadrants[value].map(renderTask)}
              </section>
            ))}
          </div>
        </>
      )}
    </div>
  );
}
