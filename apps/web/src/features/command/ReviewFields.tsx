import { TaskFields } from '../tasks/TaskFields';
import { wall, type Detail, type Review } from './draft';

export function ReviewFields({ review, selected, choose }: {
  review: Review; selected: string; choose: (id: string) => void;
}) {
  const { draft, zone, details, lists } = review;
  const { intent, payload, candidates } = draft;
  const detail = candidates.length ? details.find(d => d.task.id === selected) : details[0];
  const fields = { ...detail?.task, ...(intent === 'edit_task' ? payload?.changes : payload) };
  const stampLabel = (value: string) => new Intl.DateTimeFormat('en-GB', {
    timeZone: zone, dateStyle: 'medium', timeStyle: 'medium',
  }).format(new Date(value));
  const label = (d: Detail) => [
    d.task.title, d.task.notes?.slice(0, 96), d.task.duration_minutes && d.task.duration_minutes + ' min',
    d.task.due_at && 'Due ' + stampLabel(d.task.due_at), candidates.length > 0 && d.task.list_id && lists?.[d.task.list_id] && 'List: ' + lists[d.task.list_id],
  ].filter(Boolean).join(' · ');
  return <>
    {draft.clarification_questions.map(q => <p key={q.id}>{q.question}</p>)}
    {candidates.length > 0 && <fieldset className="cmd-options">
      <legend>Select a task</legend>
      {details.map(d => <label key={d.task.id} className="cmd-choice">
        <input type="radio" className="pp-check" name="target" required checked={selected === d.task.id}
          onChange={() => choose(d.task.id)} />{label(d)}
      </label>)}
    </fieldset>}
    {detail && !candidates.length && <strong>{label(detail)}</strong>}
    {detail?.block && <p>Currently scheduled for {stampLabel(detail.block.start_at)} – {stampLabel(detail.block.end_at)}</p>}
    {(!candidates.length || detail) && <div key={selected} className="cmd-fields">
      {(intent === 'create_task' || intent === 'edit_task') && <>
        <TaskFields values={{ title: fields.title ?? '', notes: fields.notes ?? '',
          duration: String(fields.duration_minutes ?? ''), deadline: wall(fields.due_at, zone) }} />
        {fields.due_at && <p>Draft deadline · {stampLabel(fields.due_at)}</p>}
      </>}
      {(intent === 'schedule' || intent === 'reschedule') && <>
        <div className="cmd-pair">
          <label>Start<input className="pp-input" name="start" type="datetime-local" required defaultValue={wall(payload?.start_at, zone)} /></label>
          <label>End<input className="pp-input" name="end" type="datetime-local" required defaultValue={wall(payload?.end_at, zone)} /></label>
        </div>
        {detail?.task.duration_minutes && <p>Allow {detail.task.duration_minutes} minutes for this task.</p>}
        {detail?.task.due_at && <label className="cmd-choice"><input type="checkbox" className="pp-check" name="late"
          defaultChecked={payload?.late_acknowledged} />Allow finishing after the deadline of {stampLabel(detail.task.due_at)}</label>}
      </>}
      {payload?.from && payload.to && <>
        <p>{stampLabel(payload.from)} – {stampLabel(payload.to)}</p>
        <p>Include Q3 · Handle quickly: {payload.include_Q3 ? 'Yes' : 'No'} · Q4 · Consider later: {payload.include_Q4 ? 'Yes' : 'No'}</p>
        <p>You’ll review the proposal before applying any changes.</p>
      </>}
    </div>}
  </>;
}
