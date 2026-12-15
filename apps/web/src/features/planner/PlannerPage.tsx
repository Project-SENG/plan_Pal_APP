import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { useId, useState, type FormEvent } from 'react';
import { Link } from 'react-router-dom';
import { Banner, EmptyState, LoadingRows } from '../../components/Parts';
import { useShell } from '../../shell/ShellContext';
import { useIdentity } from '../identity/IdentityContext';
import {
  deadlineWarning, explainError, mergeBlocks, outsideWeek, partitionTasks, slotFromForm, weekColumns, weekStart, windowFromForm,
  type Block, type PlannerTask, type Window,
} from './model';
import { localClock, localDate, stampLabel, weekBounds, weekDates, zoneLabel } from './time';
import './planner.css';

type Request = (path: string, init?: RequestInit) => Promise<unknown>;
type Profile = { timezone: string };
type SchedulePage = { items: Block[]; schedule_version: number };
type TaskPage = { items: Array<{ id: string }>; nextCursor: string | null };
type TaskDetail = { task: PlannerTask; block: Block | null; classification: { quadrant: 'Q1' | 'Q2' | 'Q3' | 'Q4' | null } | null };

const JSON_HEADERS = { 'Content-Type': 'application/json' };

// GET /schedule is limited to 31 days, so a task's block in another week comes from its task detail.
// That is how no task can look unscheduled by mistake.
export async function loadTasks(request: Request): Promise<{ tasks: PlannerTask[]; blocks: Block[]; quadrants: Map<string, 'Q1' | 'Q2' | 'Q3' | 'Q4' | null> }> {
  const details: TaskDetail[] = [];
  let cursor: string | null = null;
  do {
    const params = new URLSearchParams({ limit: '50' });
    if (cursor) params.set('cursor', cursor);
    const page = await request(`/api/v1/tasks?${params}`) as TaskPage;
    details.push(...await Promise.all(page.items.map((item) => request(`/api/v1/tasks/${item.id}`) as Promise<TaskDetail>)));
    cursor = page.nextCursor;
  } while (cursor);
  return {
    tasks: details.map(({ task: { id, version, title, duration_minutes, due_at, status } }) => ({ id, version, title, duration_minutes, due_at, status })),
    blocks: details.flatMap((detail) => (detail.block ? [detail.block] : [])),
    quadrants: new Map(details.map((detail) => [detail.task.id, detail.classification?.quadrant ?? null])),
  };
}

const timeRange = (start: string, end: string, timezone: string) => `${localClock(start, timezone)}–${localClock(end, timezone)}`;

/** Date and start time of a block or slot, with the preview of its end and the deadline warning. */
function SlotForm(props: {
  label: string; task: PlannerTask; timezone: string; initialDate: string; initialTime: string; submitLabel: string;
  error: string | null; busy: boolean;
  onSubmit: (slot: { start_at: string; end_at: string }, late: boolean) => void; onCancel: () => void;
}) {
  const id = useId();
  const [date, setDate] = useState(props.initialDate);
  const [time, setTime] = useState(props.initialTime);
  const [late, setLate] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const slot = slotFromForm(date, time, props.timezone, props.task.duration_minutes);
  const warning = slot.ok ? deadlineWarning(props.task.due_at, slot.end_at, props.timezone) : null;

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!slot.ok) { setProblem(slot.message); return; }
    if (warning && !late) { setProblem('This block ends after the deadline. Tick the box to schedule it anyway.'); return; }
    setProblem(null);
    props.onSubmit({ start_at: slot.start_at, end_at: slot.end_at }, late);
  };
  const shown = problem ?? props.error;

  return (
    <form className="planner-form" onSubmit={submit} aria-label={props.label} noValidate>
      <div className="pp-field">
        <label className="pp-label" htmlFor={`${id}-date`}>Date</label>
        <input id={`${id}-date`} className="pp-input" type="date" autoFocus value={date} onChange={(e) => { setDate(e.currentTarget.value); setProblem(null); }} required />
      </div>
      <div className="pp-field">
        <label className="pp-label" htmlFor={`${id}-time`}>Start time</label>
        <input id={`${id}-time`} className="pp-input" type="time" value={time} onChange={(e) => { setTime(e.currentTarget.value); setProblem(null); }} required />
      </div>
      <p className="planner-hint" role="status">
        {slot.ok
          ? `Ends ${localClock(slot.end_at, props.timezone)} (${props.task.duration_minutes} min).`
          : props.task.duration_minutes === null ? slot.message : 'Choose a date and a start time.'}
      </p>
      {warning && (
        <label className="planner-late">
          <input type="checkbox" className="pp-check" checked={late} onChange={(e) => { setLate(e.currentTarget.checked); setProblem(null); }} />
          <span>{warning} Schedule it anyway.</span>
        </label>
      )}
      {shown && <Banner kind="err">{shown}</Banner>}
      <div className="sh-actions">
        <button type="submit" className="pp-btn pp-btn--primary" disabled={props.busy}>{props.submitLabel}</button>
        <button type="button" className="pp-btn pp-btn--ghost" onClick={props.onCancel}>Cancel</button>
      </div>
    </form>
  );
}

export function PlannerPage() {
  const { session, account } = useIdentity();
  const shell = useShell();
  const owner = session?.user.id;
  const request = account.request.bind(account) as Request;
  const [offset, setOffset] = useState(0);
  const [editing, setEditing] = useState<{ kind: 'schedule' | 'move'; id: string } | null>(null);
  const [fault, setFault] = useState<{ area: 'page' | 'availability' | 'slot'; message: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [windowDraft, setWindowDraft] = useState<{ date: string | null; from: string; to: string }>({ date: null, from: '09:00', to: '12:00' });

  const profile = useQuery({ queryKey: [owner, 'planning-profile'], enabled: Boolean(session), retry: false,
    queryFn: () => request('/api/v1/me') as Promise<Profile> });
  const timezone = profile.data?.timezone ?? 'UTC';
  const today = localDate(Date.now(), timezone);
  const monday = weekStart(today, offset);
  const dates = weekDates(monday);
  const bounds = weekBounds(monday, timezone);

  const tasks = useQuery({ queryKey: [owner, 'planner-tasks'], enabled: Boolean(session), retry: false, queryFn: () => loadTasks(request) });
  const schedule = useQuery({ queryKey: [owner, 'planner-schedule', bounds.from, bounds.to], enabled: Boolean(session && profile.data), retry: false, placeholderData: keepPreviousData,
    queryFn: () => request(`/api/v1/schedule?${new URLSearchParams(bounds)}`) as Promise<SchedulePage> });
  const availability = useQuery({ queryKey: [owner, 'planner-availability', bounds.from, bounds.to], enabled: Boolean(session && profile.data), retry: false, placeholderData: keepPreviousData,
    queryFn: async () => (await request(`/api/v1/availability?${new URLSearchParams(bounds)}`) as { items: Window[] }).items });

  if (!session) return <EmptyState title="Sign in to plan your week" text="Your schedule is private to your account." />;
  // Availability is part of the gate: without it the page would briefly say "No availability" and start forms at 09:00.
  if (profile.isPending || tasks.isPending || schedule.isPending || availability.isPending) return <LoadingRows />;
  const failed = profile.isError || tasks.isError || schedule.isError || availability.isError;
  const refreshAll = () => Promise.all([profile.refetch(), tasks.refetch(), schedule.refetch(), availability.refetch()]);
  if (failed || !profile.data || !tasks.data || !schedule.data || !availability.data) {
    return <Banner kind="err" action={<button type="button" className="pp-btn" onClick={() => void refreshAll()}>Try again</button>}>We could not load your schedule. Nothing was changed.</Banner>;
  }

  const allTasks = tasks.data.tasks;
  const blocks = mergeBlocks(schedule.data.items, tasks.data.blocks, bounds.from, bounds.to);
  const scheduleVersion = schedule.data.schedule_version;
  const windows = availability.data;
  const { unscheduled, scheduled } = partitionTasks(allTasks, blocks);
  const taskOf = new Map(allTasks.map((task) => [task.id, task]));
  const columns = weekColumns(dates, windows, blocks, timezone, bounds.from, bounds.to);
  const elsewhere = outsideWeek(blocks, bounds.from, bounds.to);
  const firstWindowStart = windows[0] ? { date: localDate(windows[0].start_at, timezone), time: localClock(windows[0].start_at, timezone) } : null;
  const draftDate = windowDraft.date ?? (dates.includes(today) ? today : monday);

  // One place for every write: refresh afterwards, show a readable error, never claim success early.
  const perform = async (area: 'availability' | 'slot' | 'page', work: () => Promise<unknown>, done: string): Promise<boolean> => {
    setBusy(true);
    setFault(null);
    try {
      await work();
      await Promise.all([tasks.refetch(), schedule.refetch(), availability.refetch()]);
      shell.notify(done);
      return true;
    } catch (error) {
      const { message, refresh } = explainError(error);
      if (refresh) await Promise.all([tasks.refetch(), schedule.refetch(), availability.refetch()]);
      setFault({ area, message });
      return false;
    } finally { setBusy(false); }
  };

  const addWindow = async (event: FormEvent) => {
    event.preventDefault();
    const built = windowFromForm(draftDate, windowDraft.from, windowDraft.to, timezone);
    if (!built.ok) { setFault({ area: 'availability', message: built.message }); return; }
    await perform('availability', () => request('/api/v1/availability', { method: 'POST', headers: JSON_HEADERS,
      body: JSON.stringify({ start_at: built.start_at, end_at: built.end_at }) }), 'Availability added.');
  };
  const removeWindow = (window: Window) => perform('availability', () =>
    request(`/api/v1/availability/${window.id}?${new URLSearchParams({ expected_version: String(window.version) })}`, { method: 'DELETE' }), 'Availability removed.');

  const createBlock = async (task: PlannerTask, slot: { start_at: string; end_at: string }, late: boolean) => {
    const ok = await perform('slot', () => request('/api/v1/schedule', { method: 'POST', headers: JSON_HEADERS, body: JSON.stringify({
      task_id: task.id, ...slot, expected_task_version: task.version, expected_schedule_version: scheduleVersion, ...(late ? { late_acknowledged: true } : {}) }) }), 'Block scheduled.');
    if (ok) setEditing(null);
  };
  const moveBlock = async (block: Block, task: PlannerTask, slot: { start_at: string; end_at: string }, late: boolean) => {
    const ok = await perform('slot', () => request(`/api/v1/schedule/${block.id}`, { method: 'PATCH', headers: JSON_HEADERS, body: JSON.stringify({
      expected_version: block.version, expected_task_version: task.version, expected_schedule_version: scheduleVersion, ...slot, ...(late ? { late_acknowledged: true } : {}) }) }), 'Block moved.');
    if (ok) setEditing(null);
  };
  const unschedule = (block: Block) => perform('slot', () => request(`/api/v1/schedule/${block.id}?${new URLSearchParams({
    expected_version: String(block.version), expected_schedule_version: String(scheduleVersion) })}`, { method: 'DELETE' }), 'Task unscheduled.');

  const slotError = (key: string) => (fault?.area === 'slot' && editing && `${editing.kind}:${editing.id}` === key ? fault.message : null);
  const open = (kind: 'schedule' | 'move', id: string) => { setFault(null); setEditing({ kind, id }); };
  // Closing the form returns the keyboard to the button that opened it.
  const cancel = () => {
    const closed = editing;
    setEditing(null);
    if (closed) requestAnimationFrame(() => document.getElementById(`open-${closed.kind}-${closed.id}`)?.focus());
  };

  const renderBlock = (block: Block) => {
    const task = taskOf.get(block.task_id) ?? null;
    const title = task?.title ?? 'Task not found';
    const key = `move:${block.id}`;
    return (
      <article className="planner-block" key={block.id}>
        <div className="planner-block-head">
          {task ? <Link className="planner-block-title" to={`/tasks/${task.id}`}>{title}</Link> : <span className="planner-block-title">{title}</span>}
          <span className="planner-block-time">{stampLabel(block.start_at, timezone)}–{localClock(block.end_at, timezone)}</span>
        </div>
        <div className="planner-tags">
          <span className="pp-tag">{block.source === 'manual' ? 'Set by you' : 'Automatic'}</span>
          {block.locked && <span className="pp-tag">Locked</span>}
          {task?.status === 'completed' && <span className="pp-tag pp-tag--unknown">Completed</span>}
          {task?.due_at && Date.parse(block.end_at) > Date.parse(task.due_at) && <span className="pp-tag planner-late-tag">After deadline</span>}
        </div>
        <div className="sh-actions">
          {task && <button type="button" id={`open-move-${block.id}`} className="pp-btn" aria-label={`Move ${title}`} onClick={() => open('move', block.id)}>Move</button>}
          <button type="button" className="pp-btn pp-btn--ghost" aria-label={`Unschedule ${title}`} disabled={busy} onClick={() => void unschedule(block)}>Unschedule</button>
        </div>
        {task && editing?.kind === 'move' && editing.id === block.id && (
          <SlotForm label={`Move ${title}`} task={task} timezone={timezone} initialDate={localDate(block.start_at, timezone)}
            initialTime={localClock(block.start_at, timezone)} submitLabel="Move block" error={slotError(key)} busy={busy}
            onSubmit={(slot, late) => void moveBlock(block, task, slot, late)} onCancel={cancel} />
        )}
      </article>
    );
  };

  const weekTitle = `${columns[0]!.label} – ${columns[6]!.label}`;
  return (
    <div className="sh-page planner-page">
      <div className="sh-page-head">
        <h1 tabIndex={-1}>Schedule</h1>
        <div className="sh-actions">
          <Link className="pp-btn" to="/plan">Build schedule</Link>
        </div>
      </div>
      <p className="planner-zone">Times are shown in {zoneLabel(timezone)}. <Link to="/account">Change your time zone</Link></p>
      {fault?.area === 'page' && <Banner kind="err">{fault.message}</Banner>}

      <section className="sh-card planner-availability" aria-labelledby="availability-heading">
        <h2 id="availability-heading">Availability</h2>
        {windows.length === 0
          ? <p className="planner-empty">No availability this week. Add the hours you can work so tasks can be placed.</p>
          : (
            <ul className="planner-list">
              {windows.map((window) => (
                <li key={window.id}>
                  <span>{stampLabel(window.start_at, timezone)}–{localClock(window.end_at, timezone)}</span>
                  <button type="button" className="pp-btn pp-btn--ghost" disabled={busy}
                    aria-label={`Remove availability ${stampLabel(window.start_at, timezone)} to ${localClock(window.end_at, timezone)}`}
                    onClick={() => void removeWindow(window)}>Remove</button>
                </li>
              ))}
            </ul>
          )}
        <form className="planner-form planner-window-form" onSubmit={(event) => void addWindow(event)} aria-label="Add availability" noValidate>
          <div className="pp-field">
            <label className="pp-label" htmlFor="avail-date">Date</label>
            <input id="avail-date" className="pp-input" type="date" value={draftDate} onChange={(e) => setWindowDraft({ ...windowDraft, date: e.currentTarget.value })} required />
          </div>
          <div className="pp-field">
            <label className="pp-label" htmlFor="avail-from">From</label>
            <input id="avail-from" className="pp-input" type="time" value={windowDraft.from} onChange={(e) => setWindowDraft({ ...windowDraft, from: e.currentTarget.value })} required />
          </div>
          <div className="pp-field">
            <label className="pp-label" htmlFor="avail-to">To</label>
            <input id="avail-to" className="pp-input" type="time" value={windowDraft.to} onChange={(e) => setWindowDraft({ ...windowDraft, to: e.currentTarget.value })} required />
          </div>
          <button type="submit" className="pp-btn pp-btn--primary" disabled={busy}>Add availability</button>
        </form>
        {fault?.area === 'availability' && <Banner kind="err">{fault.message}</Banner>}
      </section>

      <section aria-labelledby="agenda-heading" className="planner-agenda">
        <div className="planner-week-head">
          <h2 id="agenda-heading">Week of {weekTitle}</h2>
          <div className="sh-actions" role="group" aria-label="Choose week">
            <button type="button" className="pp-btn" onClick={() => setOffset(offset - 1)}>Previous week</button>
            <button type="button" className="pp-btn" disabled={offset === 0} onClick={() => setOffset(0)}>This week</button>
            <button type="button" className="pp-btn" onClick={() => setOffset(offset + 1)}>Next week</button>
          </div>
        </div>
        <ol className="planner-days">
          {columns.map((column) => (
            <li className="planner-day" key={column.date} aria-label={column.label}>
              <h3>{column.label}{column.date === today && <span className="planner-today"> Today</span>}</h3>
              {column.windows.map((window) => (
                <p className="planner-window" key={window.id}>Available {timeRange(window.start_at, window.end_at, timezone)}</p>
              ))}
              {column.blocks.map(renderBlock)}
              {column.windows.length === 0 && column.blocks.length === 0 && <p className="planner-empty">Nothing planned</p>}
            </li>
          ))}
        </ol>
      </section>

      <section className="sh-card" aria-labelledby="unscheduled-heading">
        <h2 id="unscheduled-heading">Unscheduled tasks <span>{unscheduled.length}</span></h2>
        {unscheduled.length === 0
          ? <p className="planner-empty">{allTasks.length === 0 ? 'No tasks yet. Add a task to plan it.' : 'Every open task has a block.'}</p>
          : unscheduled.map((task) => {
            const key = `schedule:${task.id}`;
            const start = firstWindowStart ?? { date: dates.includes(today) ? today : monday, time: '09:00' };
            return (
              <article className="planner-task" key={task.id}>
                <div className="planner-block-head">
                  <Link className="planner-block-title" to={`/tasks/${task.id}`}>{task.title}</Link>
                  <span className="planner-block-time">
                    {task.duration_minutes === null ? 'No duration yet' : `${task.duration_minutes} min`}
                    {task.due_at && ` · due ${stampLabel(task.due_at, timezone)}`}
                  </span>
                </div>
                <div className="sh-actions">
                  {task.duration_minutes === null
                    ? <Link className="pp-btn" to={`/tasks/${task.id}`} aria-label={`Set a duration for ${task.title}`}>Set duration</Link>
                    : <button type="button" id={`open-schedule-${task.id}`} className="pp-btn pp-btn--primary" aria-label={`Schedule ${task.title}`} onClick={() => open('schedule', task.id)}>Schedule</button>}
                </div>
                {editing?.kind === 'schedule' && editing.id === task.id && (
                  <SlotForm label={`Schedule ${task.title}`} task={task} timezone={timezone} initialDate={start.date} initialTime={start.time}
                    submitLabel="Add block" error={slotError(key)} busy={busy}
                    onSubmit={(slot, late) => void createBlock(task, slot, late)} onCancel={cancel} />
                )}
              </article>
            );
          })}
      </section>

      {elsewhere.length > 0 && (
        <section className="sh-card" aria-labelledby="elsewhere-heading">
          <h2 id="elsewhere-heading">Scheduled in other weeks <span>{elsewhere.length}</span></h2>
          {elsewhere.map(renderBlock)}
        </section>
      )}
      {scheduled.length > 0 && <p className="planner-hint">{scheduled.length} scheduled {scheduled.length === 1 ? 'block' : 'blocks'} in total.</p>}
    </div>
  );
}
