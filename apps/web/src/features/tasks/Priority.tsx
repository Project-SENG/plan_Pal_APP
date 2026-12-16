import { sourceLabel } from '../matrix/labels';
import { QUADRANT_LABELS, type MatrixClassification } from '../matrix/model';
import { dimensions, questions } from './model';
import type { Values } from './TaskFields';

/** Plain words for the policy's evidence references, so internal names never reach the screen. */
const EVIDENCE: Record<string, string> = {
  'classification.important_lock': 'You set the importance',
  'classification.urgent_lock': 'You set the urgency',
  'clarification.important': 'Your answer about importance',
  'clarification.urgent': 'Your answer about urgency',
  'task.due_at': 'The due date',
  'task.goal_id': 'The linked goal',
  'evidence.goal_matches': 'A match with your goals',
  'evidence.critical_obligation': 'An obligation you described',
  'evidence.explicit_low_impact': 'You said it has little impact',
  'evidence.deadline_candidate': 'A date in the description',
  'evidence.consequence_time': 'When the consequence would happen',
  'evidence.time_sensitive_consequence': 'A time-sensitive consequence',
  'evidence.ambiguities': 'Unclear timing in the description',
  'confirmations.no_deadline': 'You said there is no deadline',
  'confirmations.no_time_sensitive_consequence': 'You said delay has no time-sensitive consequence',
};
export const evidenceLabel = (ref: unknown) => EVIDENCE[String(ref).replace(/\[\d+\]$/, '')] ?? 'Other task details';

export function Status({ c }: { c: MatrixClassification }) {
  const status = { manual_required: 'Manual priority', pending: 'Classification pending', classified: 'Classified',
    failed: 'Classification failed', needs_clarification: 'Needs clarification' };
  return <section className="task-status">
    <strong>{c.quadrant ? QUADRANT_LABELS[c.quadrant] : status[c.state]}</strong>
    {c.source && <span>{sourceLabel(c)}</span>}
    {c.stale && <span role="status">Priority is out of date. Waiting for reclassification.</span>}
    {c.explanation && <p>{c.explanation}</p>}
    {!!c.evidence_refs?.length && <div><strong>Evidence</strong><ul>{[...new Set(c.evidence_refs.map(evidenceLabel))].map((text) =>
      <li key={text}>{text}</li>)}</ul></div>}
    {!!c.reason_codes?.length && <details><summary>Reason codes</summary>{c.reason_codes.join(' · ')}</details>}
  </section>;
}

export function Priority({ c, values, change, errors }: {
  c?: MatrixClassification | undefined; values: Values; change: (key: string, value: string) => void; errors: Values;
}) {
  return <>
    {c && (c.state !== 'manual_required' || c.stale || c.explanation) && <Status c={c} />}
    {questions(c).map(([id, prompt, hint]) => <label key={id}>{prompt}
      <input className="pp-input" value={values[id] ?? ''} maxLength={2000} placeholder={hint}
        name={id} onChange={e => change(id, e.target.value)} aria-invalid={errors[id] ? true : undefined}
        aria-describedby={errors[id] ? id + '-error' : undefined} />
      {errors[id] && <span className="pp-error-text" id={id + '-error'}>{errors[id]}</span>}
    </label>)}
    <section className="task-overrides">
      <strong>{c && (c.state !== 'manual_required' || c.explanation) ? 'Correct priority' : 'Manual priority'}</strong>
      <p className="pp-hint">Choosing Yes or No locks only that choice.</p>
      <div className="cmd-pair">{dimensions.map(key => {
        const locked = c?.[key === 'important' ? 'important_lock' : 'urgent_lock'];
        return <label key={key}>{key === 'important' ? 'Important' : 'Urgent'}
          <select className="pp-input" value={values[key] ?? ''} onChange={e => change(key, e.target.value)}>
            <option value="">{c?.[key] == null ? 'Unset' : c[key] ? 'Yes' : 'No'}{locked ? ' · Locked' : c?.[key] != null ? ' · Automatic' : ''}</option>
            <option value="yes">Yes · Lock</option><option value="no">No · Lock</option>
            {locked && <option value="auto">Return to automatic</option>}
          </select>
        </label>;
      })}</div>
    </section>
  </>;
}
