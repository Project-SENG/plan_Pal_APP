import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate } from 'react-router-dom';
import { Modal } from '../../components/Modal';
import { useShell } from '../../shell/ShellContext';
import { useIdentity } from '../identity/IdentityContext';
import { json, useLists, useProfile } from './data';
import { ApiError } from '../identity/session';
import { scheduleSearch, type List, type Task } from './model';
import { TaskEditor } from './TaskEditor';

import { LoadingRows } from '../../components/Parts';
import { QUADRANTS, QUADRANT_LABELS } from '../matrix/model';
import { dayLabel, stampLabel } from '../planner/time';
import { loadWorkspace, overdue, summarize, type Entry } from './workspace';

function ListTools({ list, items }: { list?: List | undefined; items: List[] }) {
  const { account } = useIdentity();
  const cache = useQueryClient();
  const navigate = useNavigate();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  async function update(method: string, fields: Record<string, unknown>) {
    setBusy(true);
    setError('');
    try {
      const path = '/api/v1/lists';
      if (method === 'POST') {
        const created = await account.request(path, json(method, fields)) as List;
        navigate('/lists/' + created.id);
      } else if (list) {
        const url = path + '/' + list.id;
        if (method === 'DELETE') {
          const target = items.find(l => l.id === fields.target);
          if (!target) throw new Error();
          await account.request(url + '?expected_version=' + list.version + '&target_list_id=' + target.id +
            '&expected_target_version=' + target.version, { method });
          navigate('/tasks');
        } else {
          await account.request(url, json(method, { expected_version: list.version, ...fields }));
          if (fields.archived_at) navigate('/tasks');
        }
      }
    } catch (cause) {
      const status = cause instanceof ApiError ? cause.status : undefined;
      if (status === 409) setError('List changed. Review the latest list and try again.');
      else if (status === 404) setError('List no longer available. Refresh and choose another list.');
      else if (status === 400 || status === 422) setError(method === 'DELETE'
        ? 'Choose a different active destination list.' : 'Check the list name and sort order.');
      else if (status === 403) setError('You do not have permission to change this list.');
      else setError('Could not update lists. Please try again later.');
    }
    finally { setBusy(false); void cache.invalidateQueries({ queryKey: ['tasks'] }); }
  }
  return <details className="task-tools"><summary>{list ? 'Manage list' : 'New list'}</summary>
    <fieldset disabled={busy}>
      <form className="sh-actions" onSubmit={e => {
        e.preventDefault();
        const data = new FormData(e.currentTarget);
        void update(list ? 'PATCH' : 'POST', { name: String(data.get('name')).trim(), sort_order: Number(data.get('order')) });
      }}>
        <label>List name<input className="pp-input" name="name" required maxLength={80} defaultValue={list?.name} /></label>
        <label>Sort order<input className="pp-input" name="order" type="number" min={0} required defaultValue={list?.sort_order ?? items.length} /></label>
        <button className="pp-btn">{list ? 'Save list' : 'Create list'}</button>
      </form>
      {list && !list.is_inbox && <>
        <button className="pp-btn" onClick={() => void update('PATCH', { archived_at: list.archived_at ? null : new Date().toISOString() })}>
          {list.archived_at ? 'Restore list' : 'Archive list'}</button>
        <form className="sh-actions" onSubmit={e => {
          e.preventDefault();
          void update('DELETE', { target: new FormData(e.currentTarget).get('target') });
        }}>
          <label>Move tasks to<select className="pp-input" name="target" required defaultValue="">
            <option value="">Choose destination</option>
            {items.filter(l => !l.archived_at && l.id !== list.id).map(l => <option key={l.id} value={l.id}>{l.name}</option>)}
          </select></label>
          <button className="pp-btn">Move tasks and delete list</button>
        </form>
      </>}
      {error && <p role="alert">{error}</p>}
    </fieldset>
  </details>;
}

export function TasksPage({ listId, today = false }: { listId?: string | undefined; today?: boolean }) {
  const { session, account } = useIdentity();
  const { openAddTask, notify } = useShell();
  const cache = useQueryClient();
  const profile = useProfile();
  const lists = useLists();
  const list = lists.data?.items.find(l => l.id === listId);
  const [selected, select] = useState<string>();
  const [input, setInput] = useState('');
  const [search, setSearch] = useState('');
  const [status, setStatus] = useState(today ? 'open' : '');
  const [quadrant, setQuadrant] = useState('');
  const [now, setNow] = useState(Date.now);
  const [undo, setUndo] = useState<Task>();
  const [busy, setBusy] = useState(false);
  useEffect(() => scheduleSearch(input, setSearch), [input]);
  useEffect(() => {
    const tick = () => setNow(Date.now());
    const timer = setInterval(tick, 30000);
    window.addEventListener('focus', tick);
    return () => { clearInterval(timer); window.removeEventListener('focus', tick); };
  }, []);
  const params = new URLSearchParams();
  if (listId) params.set('list_id', listId);
  if (search) params.set('q', search);
  if (status) params.set('status', status);
  if (quadrant) params.set('quadrant', quadrant);
  const filters = params.toString();
  const tasks = useQuery({
    queryKey: ['tasks', session?.user.id, 'page', filters],
    enabled: !listId || !!list, retry: false,
    queryFn: ({ signal }) => loadWorkspace(path => account.request(path, { signal }), filters),
  });
  const zone = profile.data?.timezone;
  const summary = useMemo(() => zone && tasks.data ? summarize(tasks.data, zone, now) : null, [zone, tasks.data, now]);

  async function toggle(task: Task, reverting = false) {
    setBusy(true);
    try {
      const saved = await account.request('/api/v1/tasks/' + task.id, json('PATCH', {
        expected_version: task.version, status: task.status === 'completed' ? 'open' : 'completed',
      })) as Task;
      setUndo(reverting ? undefined : saved);
    } catch {
      setUndo(undefined);
      notify('Could not update this task. Check the latest version and try again.', 'error');
    } finally {
      await cache.invalidateQueries({ queryKey: ['tasks', session?.user.id] });
      setBusy(false);
    }
  }

  function row({ task, classification, block }: Entry) {
    const done = task.status === 'completed';
    const meta = [
      done && 'Completed',
      block && zone && stampLabel(block.start_at, zone),
      task.duration_minutes && task.duration_minutes + ' min',
      task.due_at && zone && 'Due ' + stampLabel(task.due_at, zone),
      classification.quadrant ? QUADRANT_LABELS[classification.quadrant] :
        classification.state === 'manual_required' ? 'Needs clarification' : classification.state.replaceAll('_', ' '),
    ].filter(Boolean).join(' · ');
    return <div className="workspace-item" key={task.id}>
      <label className="pp-check-hit"><input className="pp-check" type="checkbox" checked={done} disabled={busy}
        aria-label={(done ? 'Reopen ' : 'Complete ') + task.title} onChange={() => void toggle(task)} /></label>
      <button className="task-row" onClick={() => select(task.id)}>
        <span>{task.title}</span><small>{overdue(task, now) && <strong className="pp-error-text">Overdue · </strong>}{meta}</small>
      </button>
      <Link className="pp-btn pp-btn--ghost" to={'/tasks/' + task.id} aria-label={'Details for ' + task.title}>Details</Link>
    </div>;
  }
  const failed = tasks.isError || profile.isError || (listId && lists.isError);
  const filtered = search || quadrant || status !== (today ? 'open' : '');
  return <div className="sh-page workspace">
    <div className="sh-page-head"><h1 tabIndex={-1}>{today ? 'Today' : list?.name ?? (listId ? 'List' : 'Tasks')}</h1>
      <div className="sh-actions">
        {today && <Link className="pp-btn" to="/plan">Build schedule</Link>}
        {!list?.archived_at && <button className="pp-btn pp-btn--primary" onClick={openAddTask}>New task</button>}
      </div>
    </div>
    {!today && lists.data && (!listId || list) && <ListTools key={listId} items={lists.data.items} list={list} />}
    <div className="workspace-filters">
      <label>Search<input className="pp-input" type="search" aria-label="Search tasks" placeholder="Search tasks" maxLength={200}
        value={input} onChange={e => setInput(e.target.value)} /></label>
      <label>Status<select className="pp-input" value={status} onChange={e => setStatus(e.target.value)}>
        <option value="">All statuses</option><option value="open">Open</option><option value="completed">Completed</option>
      </select></label>
      <label>Quadrant<select className="pp-input" value={quadrant} onChange={e => setQuadrant(e.target.value)}>
        <option value="">All quadrants</option>{QUADRANTS.map(q => <option key={q} value={q}>{QUADRANT_LABELS[q]}</option>)}
      </select></label>
    </div>
    {undo && <p role="status">{undo.status === 'completed' ? 'Completed ' : 'Reopened '}{undo.title}{' '}
      <button className="pp-btn" disabled={busy} onClick={() => void toggle(undo, true)}>Undo</button></p>}
    {failed ? <p role="alert">Could not load tasks. <button className="pp-btn" onClick={() => {
      if (lists.isError) void lists.refetch();
      if (profile.isError) void profile.refetch();
      if (tasks.isError) void tasks.refetch();
    }}>Try again</button></p> : listId && lists.data && !list ? <p role="alert">List unavailable.</p> :
      !summary || !tasks.data || input.trim() !== search ? <LoadingRows /> : <>
        <div className="workspace-summary" aria-live="polite">
          <span>{dayLabel(summary.date)} · {zone}</span>
          <strong>{summary.minutes} min planned today</strong>
          <Link to="/matrix">Needs clarification ({summary.clarification.length})</Link>
          <Link to="/schedule">Open schedule</Link>
        </div>
        {!tasks.data.length && <p>{filtered ? 'No matching tasks. Try changing the filters.' : 'No tasks yet. Add a task to get started.'}</p>}
        {today ? <>
          <section><h2>Scheduled today ({summary.scheduled.length})</h2>
            {summary.scheduled.map(row)}
            {!summary.scheduled.length && <p>Nothing scheduled. <Link to="/schedule">Choose a time</Link></p>}
          </section>
          <section><h2>Important unscheduled ({summary.important.length})</h2>
            {summary.important.map(row)}
            {!summary.important.length && <p>No important tasks waiting for a time.</p>}
          </section>
          <div className="sh-actions">
            <Link className="pp-btn" to="/tasks">View all tasks</Link>
            <Link className="pp-btn" to="/voice">Type or speak a command</Link>
            <Link className="pp-btn pp-btn--ghost" to="/ai">Classify with AI (paid)</Link>
          </div>
        </> : <TaskResults key={filters} entries={tasks.data} row={row} />}
      </>}
    <Modal title="Task details" open={!!selected} variant="drawer" onClose={() => select(undefined)}>
      <TaskEditor id={selected} close={() => select(undefined)} />
    </Modal>
  </div>;
}

function TaskResults({ entries, row }: { entries: Entry[]; row: (item: Entry) => ReactNode }) {
  const [limit, setLimit] = useState(25);
  return <section><h2>Tasks ({entries.length})</h2>
    {entries.slice(0, limit).map(row)}
    {limit < entries.length && <button className="pp-btn" onClick={() => setLimit(limit + 25)}>Load more</button>}
  </section>;
}
