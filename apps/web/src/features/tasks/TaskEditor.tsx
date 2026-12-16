import { useEffect, useState, type FormEvent } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import { useIdentity } from '../identity/IdentityContext';
import { ApiError } from '../identity/session';
import type { MatrixTaskDetail } from '../matrix/model';
import { useShell } from '../../shell/ShellContext';
import { draftPrefix } from './drafts';
import { TaskFields, type Values } from './TaskFields';
import { fields, prepare, questions, type Task, type Profile } from './model';
import { json, useDetail, useLists, useProfile } from './data';
import { Priority, Status } from './Priority';
import './tasks.css';

type Props = { id?: string | undefined; listId?: string | undefined; close: () => void };
export function TaskEditor(props: Props) {
  const { session } = useIdentity();
  const profile = useProfile();
  const detail = useDetail(props.id);
  if (!session) return <Link to="/sign-in" onClick={props.close}>Sign in to save tasks</Link>;
  if (props.id && detail.isError && !detail.data) return <p role="alert">Could not load this task.</p>;
  if ((props.id && (!detail.data || (!detail.isFetchedAfterMount && detail.isFetching))) || profile.isPending) return <p role="status">Loading task…</p>;
  const storage = draftPrefix + session.user.id + ':' + (props.id ?? 'new:' + (props.listId ?? ''));
  return <Editor key={storage} {...props} storage={storage} detail={detail.data} profile={profile.data} />;
}

type Draft = { task?: Task | undefined; base: Values; values: Values };
function Editor({ storage, close, listId, profile, detail }: Props & {
  storage: string; profile?: Profile | undefined; detail?: MatrixTaskDetail | undefined;
}) {
  const { account, session } = useIdentity();
  const cache = useQueryClient();
  const { notify } = useShell();
  const lists = useLists();
  const zone = profile?.timezone;
  const [draft, setDraft] = useState<Draft>(() => {
    try {
      const saved = sessionStorage.getItem(storage);
      if (saved) return JSON.parse(saved) as Draft;
    } catch { /* Storage may be disabled. */ }
    const base = fields(detail?.task, zone ?? 'UTC');
    return { task: detail?.task, base, values: { ...base, list_id: detail ? base.list_id! : listId ?? '' } };
  });
  useEffect(() => { document.querySelector<HTMLElement>('dialog[open] .task-editor [data-autofocus]')?.focus(); }, []);
  const [conflict, setConflict] = useState<MatrixTaskDetail>();
  const [errors, setErrors] = useState<Values>({});
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const { values, base } = draft;
  const change = (key: string, value: string) => {
    setDraft({ ...draft, values: { ...values, [key]: value } });
    setErrors({ ...errors, [key]: '' });
  };
  useEffect(() => {
    const initial = draft.task ? base : { ...base, list_id: listId ?? '' };
    if (Object.keys(values).every(k => values[k] === (initial[k] ?? ''))) {
      try { sessionStorage.removeItem(storage); } catch { /* Optional storage. */ }
      return;
    }
    try { sessionStorage.setItem(storage, JSON.stringify(draft)); } catch { /* Keep the in-memory copy. */ }
  }, [storage, draft, values, base, listId]);
  function clear() {
    try { sessionStorage.removeItem(storage); } catch { /* Optional storage. */ }
    close();
  }
  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const { body, errors, priority } = prepare(values, base, zone);
    for (const name of ['duration', 'deadline']) {
      if ((event.currentTarget.elements.namedItem(name) as HTMLInputElement).validity.badInput) errors[name] = 'Enter a valid value.';
    }
    setErrors(errors);
    if (Object.keys(errors).length) {
      setMessage('');
      (event.currentTarget.elements.namedItem(Object.keys(errors)[0]!) as HTMLElement)?.focus();
      return;
    }
    const answers = questions(detail?.classification).flatMap(([question_id]) =>
      values[question_id]?.trim() ? [{ question_id, answer: values[question_id]!.trim() }] : []);
    if (answers.length && Object.keys(body).length) {
      setMessage('Save answers separately from task edits. Editing the task may change the questions.');
      return;
    }
    setBusy(true);
    setMessage('');
    let task = conflict?.task ?? draft.task;
    let committed = false;
    try {
      if (!task || Object.keys(body).length || answers.length) {
        if (answers.length && task) {
          const result = await account.request('/api/v1/tasks/' + task.id + '/clarify',
            json('POST', { expected_version: task.version, answers })) as MatrixTaskDetail;
          task = result.task;
        } else {
          task = await account.request('/api/v1/tasks' + (task ? '/' + task.id : ''),
            json(task ? 'PATCH' : 'POST', task ? { ...body, expected_version: task.version } : body)) as Task;
        }
        committed = true;
        setConflict(undefined);
        // Retry only the remaining priority write after a partial save.
        if (Object.keys(priority).length) {
          const next = fields(task, zone ?? 'UTC');
          const remainder = { task, base: next, values: { ...next, important: values.important ?? '', urgent: values.urgent ?? '' } };
          setDraft(remainder);
          try { sessionStorage.setItem(storage, JSON.stringify(remainder)); } catch { /* In memory only. */ }
        }
      }
      if (Object.keys(priority).length) {
        await account.request('/api/v1/tasks/' + task.id + '/priority', json('PATCH', { expected_version: task.version, ...priority }));
      }
      notify(detail ? 'Task saved.' : 'Task added.');
      clear();
    } catch (error) {
      if (error instanceof ApiError && error.status === 409 && task) {
        try {
          const current = await account.request('/api/v1/tasks/' + task.id) as MatrixTaskDetail;
          setConflict(current);
          setMessage(current.task.version === task.version ? error.detail ?? 'Check the current schedule.' : 'This task changed. Review the current values before reapplying your edits.');
        } catch { setMessage('Could not load the current version. Your edits are still here.'); }
      } else if (error instanceof ApiError && error.status === 422) {
        const key = answers.find(a => error.detail?.includes(a.question_id))?.question_id;
        if (key) setErrors({ [key]: error.detail! });
        setMessage(error.detail ?? 'Check your task fields.');
      } else setMessage(committed ? 'Task saved. Retry to finish setting priority.' : 'Could not save. Check your connection and try again.');
    } finally {
      setBusy(false);
      void cache.invalidateQueries({ queryKey: ['tasks', session?.user.id, 'page'] });
      if (task) void cache.invalidateQueries({ queryKey: ['tasks', session?.user.id, 'tasks/' + task.id] });
      void cache.invalidateQueries({ queryKey: [session?.user.id, 'planner-tasks'] });
      void cache.invalidateQueries({ queryKey: [session?.user.id, 'planner-schedule'] });
      void cache.invalidateQueries({ queryKey: ['matrix'] });
    }
  }
  return <form className="task-editor" noValidate onSubmit={e => void save(e)}>
    <fieldset disabled={busy}>
      <TaskFields values={values} change={change} errors={errors} />
      <p className="pp-hint">{zone ? 'Times in ' + zone : 'Profile unavailable. Retry before setting a deadline.'}</p>
      <div className="cmd-pair">
        <label>Goal<select className="pp-input" value={values.goal_id} onChange={e => change('goal_id', e.target.value)}>
          <option value="">No goal</option>
          {profile?.goals?.filter(g => g.active || g.id === values.goal_id).map(g => <option key={g.id} value={g.id}>{g.title}</option>)}
        </select></label>
        <label>List<select className="pp-input" value={values.list_id} onChange={e => change('list_id', e.target.value)}>
          {!base.list_id && <option value="">Inbox</option>}
          {lists.data?.items?.filter(l => (!l.archived_at && (!l.is_inbox || base.list_id)) || l.id === values.list_id)
            .map(l => <option key={l.id} value={l.id}>{l.name}</option>)}
        </select></label>
      </div>
      <label>Consequence of delay<textarea rows={2} className="pp-input" maxLength={500} value={values.consequence}
        onChange={e => change('consequence', e.target.value)} /></label>
      <Priority c={detail?.classification} values={values} errors={errors} change={change} />
      {message && <p role="alert" className="pp-error-text">{message}</p>}
      {conflict && <section><strong>Current saved values</strong>
        <dl>{Object.entries(fields(conflict.task, zone ?? 'UTC')).map(([name, value]) =>
          <div key={name}><dt>{name === 'goal_id' ? 'Goal' : name === 'list_id' ? 'List' : name}</dt>
            <dd>{(name === 'goal_id' ? profile?.goals.find(g => g.id === value)?.title :
              name === 'list_id' ? lists.data?.items.find(l => l.id === value)?.name :
              name === 'deadline' && value ? value.replace('T', ' ') + ' (' + (zone ?? 'UTC') + ')' :
              name === 'duration' && value ? value + ' min' : value) || '—'}</dd></div>)}</dl>
        <p>Important: {String(conflict.classification.important ?? 'Unset')} · Urgent: {String(conflict.classification.urgent ?? 'Unset')}</p>
        <Status c={conflict.classification} />
      </section>}
      <div className="sh-actions">
        <button className="pp-btn pp-btn--primary" type="submit">{busy ? 'Saving…' : conflict ? 'Reapply edits' : draft.task ? 'Save changes' : 'Add task'}</button>
        <button className="pp-btn" type="button" onClick={clear}>Discard</button>
      </div>
    </fieldset>
  </form>;
}
