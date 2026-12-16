import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import { useIdentity } from '../identity/IdentityContext';
import { ApiError } from '../identity/session';
import { isProposal } from '../plan/review';
import { loadTasks } from '../planner/PlannerPage';
import { localDate, weekBounds } from '../planner/time';
import { actions, replacement, stage, type Detail, type Draft, type Review } from './draft';
import { ReviewFields } from './ReviewFields';
import './command.css';

type Props = {
  text: string; setText: (value: string) => void; spoken: boolean; focusInput: boolean;
  reset: () => void; recorder: ReactNode; extras: ReactNode;
};

export function CommandPanel({ text, setText, spoken, focusInput, reset, recorder, extras }: Props) {
  const { account, session } = useIdentity();
  const owner = session?.user.id;
  const cache = useQueryClient();
  const [review, setReview] = useState<Review>();
  const [selected, choose] = useState('');
  const [dirty, setDirty] = useState(false);
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [done, setDone] = useState('');
  const [proposal, setProposal] = useState('');
  const pending = useRef<AbortController | null>(null);
  // Keep one key for the draft revision, even after a definite rejection.
  const key = useRef('');
  const [uncertain, setUncertain] = useState(false);
  const heading = useRef<HTMLHeadingElement>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const draft = review?.draft;
  const mode = draft && stage(draft);
  const rewrite = mode === 'rewrite';
  const editing = !draft || rewrite;
  const title = done || busy || (draft && mode !== 'preview' ? 'A little more detail'
    : draft?.intent ? actions[draft.intent] : spoken ? 'Review transcript' : 'Type a command');

  useEffect(() => () => pending.current?.abort(), []);
  useEffect(() => {
    if (editing && !busy && (focusInput || spoken || draft || error)) input.current?.focus();
    else if (busy || draft || error || done) heading.current?.focus();
  }, [busy, draft, editing, focusInput, spoken, error, done]);

  function clear() {
    pending.current?.abort();
    pending.current = null;
    key.current = ''; setUncertain(false);
    setBusy(''); setReview(undefined); setError(''); setDone(''); setProposal('');
    setDirty(false); choose('');
  }
  function cancel() {
    clear(); setText(''); reset();
    requestAnimationFrame(() => input.current?.focus());
  }

  async function run(operation: 'interpret' | 'patch' | 'confirm', body: unknown) {
    if (pending.current) return;
    const controller = new AbortController();
    pending.current = controller;
    const { signal } = controller;
    const get = (path: string) => account.request('/api/v1/' + path, { signal });
    setError('');
    setBusy(operation === 'confirm' ? 'Confirming…' : operation === 'patch' ? 'Updating preview…' : 'Reading command…');
    try {
      const path = operation === 'interpret' ? 'interpret' : draft!.id + (operation === 'confirm' ? '/confirm' : '');
      const answer = await account.request('/api/v1/commands/' + path, {
        method: operation === 'patch' ? 'PATCH' : 'POST', signal,
        headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
      });
      if (signal.aborted) return;
      if (operation === 'confirm') {
        const result = answer as { kind: string; value?: { title?: string } };
        if (result.kind === 'plan' && isProposal(result.value)) {
          cache.setQueryDefaults([owner, 'command-plan'], { gcTime: Infinity });
          cache.setQueryData([owner, 'command-plan', result.value.id], { proposal: result.value, payload: draft?.payload });
          setProposal(result.value.id);
          setDone('Plan ready for review');
        } else if (result.kind === 'block') setDone('Schedule updated');
        else if (result.kind === 'unscheduled') setDone('Removed from schedule');
        else if (result.kind === 'task' && result.value?.title) setDone('Task saved · ' + result.value.title);
        else throw new Error();
        setUncertain(false);
        void cache.invalidateQueries({ queryKey: [owner] });
        return;
      }
      const next = answer as Draft;
      if (!next?.id || !next.version || !Array.isArray(next.candidates) || !Array.isArray(next.clarification_questions)) throw new Error();
      const { timezone: zone } = await get('me') as { timezone: string };
      if (signal.aborted) return;
      const data: Review = { draft: next, zone, details: [] };
      const ids = next.candidates.map(c => c.task_id);
      if (next.payload?.task_id) ids.push(next.payload.task_id);
      data.details = await Promise.all(ids.map(id => get('tasks/' + id) as Promise<Detail>));
      if (next.payload?.block_id) {
        // Block-only actions carry no task ID. Use the planner's owned task lookup.
        const all = await loadTasks(path => account.request(path, { signal }));
        const block = all.blocks.find(b => b.id === next.payload?.block_id);
        const task = all.tasks.find(t => t.id === block?.task_id);
        if (!task || !block) throw new Error();
        data.details = [{ task, block }];
      }
      if (next.candidates.length) {
        // Tell duplicates apart by list name, never by internal task IDs.
        const { items } = await get('lists') as { items: { id: string; name: string }[] };
        data.lists = Object.fromEntries(items.map(l => [l.id, l.name]));
      }
      if (next.candidates.length && (next.intent === 'schedule' || next.intent === 'reschedule')) {
        const bounds = weekBounds(localDate(Date.now(), zone), zone);
        const schedule = await get('schedule?' + new URLSearchParams(bounds)) as { schedule_version: number };
        data.scheduleVersion = schedule.schedule_version;
      }
      if (signal.aborted) return;
      setReview(data); choose(''); setDirty(false); key.current = '';
    } catch (reason) {
      if (signal.aborted) return;
      const rejected = reason instanceof ApiError && reason.status < 500;
      if (operation === 'confirm') setUncertain(!rejected);
      if (operation === 'patch' && rejected && reason.status === 409 && reason.code === 'VERSION_CONFLICT') {
        setError('This preview changed or expired. Copy your edits, then choose Edit command to start a new preview.');
        return;
      }
      setError(rejected && reason.detail ? reason.detail : operation === 'confirm'
        ? 'The action may already be saved. Retry confirmation to check the same action.'
        : reason instanceof ApiError && reason.detail || 'Could not load the preview. Check your connection and try again.');
    } finally {
      if (pending.current === controller) { pending.current = null; setBusy(''); }
    }
  }

  const needsPatch = dirty || Boolean(draft?.candidates.length || draft?.clarification_questions.length);
  function submit(form: HTMLFormElement) {
    if (busy || done || pending.current) return;
    if (!review || rewrite) {
      if (text.trim()) void run('interpret', { text: text.trim(), timezone_hint: Intl.DateTimeFormat().resolvedOptions().timeZone });
      return;
    }
    const expected_version = review.draft.version;
    if (needsPatch) {
      try {
        const detail = selected ? review.details.find(d => d.task.id === selected) : review.details[0];
        const edited_payload = replacement(review, detail, new FormData(form));
        void run('patch', { expected_version, edited_payload, selected_task_id: selected || undefined });
      } catch (problem) { setError((problem as Error).message); heading.current?.focus(); }
      return;
    }
    setUncertain(true);
    key.current ||= crypto.randomUUID();
    void run('confirm', { expected_version, idempotency_key: key.current });
  }

  return <section className="cmd" aria-label="Command panel" onKeyDown={event => {
    if (event.key === 'Escape' && !event.nativeEvent.isComposing && !uncertain) { event.preventDefault(); cancel(); }
  }}>
    <h2 ref={heading} tabIndex={-1} aria-live="polite">{title}</h2>
    {error && <p role="alert" className="cmd-error">{error}</p>}
    {done ? <div className="sh-actions">
      {proposal && <Link className="pp-btn pp-btn--primary" to="/plan" state={{ commandPlan: proposal }}>Review plan</Link>}
      <button className="pp-btn" onClick={cancel}>New command</button>
    </div> : <form onSubmit={event => { event.preventDefault(); submit(event.currentTarget); }}>
      {editing ? <>
        {draft?.clarification_questions.map(q => <p key={q.id}>{q.question}</p>)}
        <label className="pp-label" htmlFor="cmd-text">{spoken ? 'Transcript (you can edit it)' : 'Command'}</label>
        <textarea ref={input} id="cmd-text" className="pp-input" rows={3} maxLength={2000} value={text}
          placeholder="Add a task to write the report tomorrow" disabled={!!busy}
          onChange={event => setText(event.target.value)} onKeyDown={event => {
            if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
              event.preventDefault(); event.currentTarget.form?.requestSubmit();
            }
          }} />
        <p className="vc-hint" data-testid="voice-next-step">Nothing has been saved.</p>
        <p className="vc-hint" data-testid="command-disclosure">Paid command preview sends only the text of your command to OpenAI (no task names, IDs or dates). OpenAI may keep abuse-monitoring logs for up to 30 days.</p>
      </> : <>
        <p className="vc-hint">Command · {text}</p><p>Times shown in {review.zone}</p>
        <fieldset className="cmd-options" key={draft.version} disabled={!!busy || uncertain} onChange={() => { setDirty(true); setError(''); }}>
          <ReviewFields review={review} selected={selected} choose={choose} />
        </fieldset>
      </>}
      <div className="sh-actions">
        <button type="submit" className="pp-btn pp-btn--primary" disabled={!!busy || !text.trim()}>
          {editing ? 'Preview command' : needsPatch ? 'Review changes' : uncertain && !busy ? 'Retry confirmation' : 'Confirm'}
        </button>
        {uncertain && !busy && <button type="button" className="pp-btn" onClick={cancel}>Leave without checking</button>}
        {!editing && !busy && !uncertain && <button type="button" className="pp-btn" onClick={() => {
          clear(); requestAnimationFrame(() => input.current?.focus());
        }}>Edit command</button>}
        {(busy || draft || text || spoken) && !uncertain && <button type="button" className="pp-btn" onClick={cancel}>Cancel</button>}
        {editing && !busy && extras}
      </div>
    </form>}
    {!draft && !busy && !done && !text && !spoken && recorder}
  </section>;
}
