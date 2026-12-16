import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Link, useLocation } from 'react-router-dom';
import { Banner, EmptyState, LoadingRows } from '../../components/Parts';
import { useIdentity } from '../identity/IdentityContext';
import { loadTasks } from '../planner/PlannerPage';
import { localDate, stampLabel, zoneLabel } from '../planner/time';
import {
  applyProblem, changeRows, changeSummary, isProposal, newApplyKey, RANGE_LABELS, rangeFor, readableReason, readableWarnings, slotLabel, unplacedHelp,
  type AppliedPlan, type Proposal, type RangeChoice,
} from './review';
import './plan.css';

type Request = (path: string, init?: RequestInit) => Promise<unknown>;
type Options = { range: RangeChoice; includeQ3: boolean; includeQ4: boolean; replanAuto: boolean };
type Phase =
  | { kind: 'options' }
  | { kind: 'review'; proposal: Proposal; options: Options }
  | { kind: 'done'; result: AppliedPlan };

const JSON_HEADERS = { 'Content-Type': 'application/json' };

export function PlanReviewPage() {
  const { session, account } = useIdentity();
  const cache = useQueryClient();
  const owner = session?.user.id;
  const request = account.request.bind(account) as Request;
  // Only the opaque ID travels in history. Keep the proposal in the owner's in-memory cache.
  const planId: unknown = useLocation().state?.commandPlan;
  const incoming = typeof planId === 'string' ? cache.getQueryData<{ proposal: Proposal; payload: {
    from: string; to: string; include_Q3?: boolean; include_Q4?: boolean;
  } }>([owner, 'command-plan', planId]) : undefined;
  const [options, setOptions] = useState<Options>(() => {
    const source = incoming?.payload;
    const range = !source ? 'this' : Date.parse(source.to) - Date.parse(source.from) > 8 * 86400000
      ? 'two' : Date.parse(source.from) > Date.now() ? 'next' : 'this';
    return { range, includeQ3: !!source?.include_Q3, includeQ4: !!source?.include_Q4, replanAuto: false };
  });
  const [phase, setPhase] = useState<Phase>(incoming ? { kind: 'review', proposal: incoming.proposal, options } : { kind: 'options' });
  const [selected, setSelected] = useState<Set<string>>(() => new Set(incoming ? incoming.proposal.placements.map(p => p.id) : []));
  const [applyKey, setApplyKey] = useState<string>(() => incoming ? newApplyKey() : '');
  const [busy, setBusy] = useState<'generate' | 'apply' | null>(null);
  const [problem, setProblem] = useState<{ message: string; regenerate: boolean } | null>(null);

  // Each step replaces the control that was just used, so focus moves to the new step's heading (DC-028).
  const stepHeading = useRef<HTMLHeadingElement>(null);
  const shownPhase = useRef(phase);
  useEffect(() => {
    if (shownPhase.current === phase) return;
    shownPhase.current = phase;
    stepHeading.current?.focus();
  }, [phase]);

  const profile = useQuery({ queryKey: [owner, 'planning-profile'], enabled: Boolean(session), retry: false,
    queryFn: () => request('/api/v1/me') as Promise<{ timezone: string }> });
  const tasks = useQuery({ queryKey: [owner, 'planner-tasks'], enabled: Boolean(session), retry: false, queryFn: () => loadTasks(request) });

  if (!session) return <EmptyState title="Sign in to build a plan" text="Your schedule is private to your account." />;
  if (profile.isPending || tasks.isPending) return <LoadingRows />;
  if (profile.isError || tasks.isError || !profile.data || !tasks.data) {
    return <Banner kind="err" action={<button type="button" className="pp-btn" onClick={() => { void profile.refetch(); void tasks.refetch(); }}>Try again</button>}>We could not load your tasks. Nothing was changed.</Banner>;
  }

  const timezone = profile.data.timezone;
  const today = localDate(Date.now(), timezone);
  const titles = new Map(tasks.data.tasks.map((task) => [task.id, task.title]));
  const titleOf = (taskId: string) => titles.get(taskId) ?? 'Task not found';
  const autoTaskIds = tasks.data.blocks
    .filter((block) => block.source === 'auto' && !block.locked && tasks.data.tasks.some((task) => task.id === block.task_id && task.status === 'open'))
    .map((block) => block.task_id);

  // Generating only reads: the API stores a proposal and changes no saved block.
  const generate = async (chosen: Options) => {
    setBusy('generate');
    setProblem(null);
    try {
      const body = { ...rangeFor(chosen.range, today, timezone), include_Q3: chosen.includeQ3, include_Q4: chosen.includeQ4,
        ...(chosen.replanAuto && autoTaskIds.length ? { replan_task_ids: autoTaskIds } : {}) };
      const answer = await request('/api/v1/plans', { method: 'POST', headers: JSON_HEADERS, body: JSON.stringify(body) });
      if (!isProposal(answer)) { setProblem({ message: 'The plan is not ready yet. Nothing was changed. Try again in a moment.', regenerate: false }); return; }
      setSelected(new Set(answer.placements.map((placement) => placement.id)));
      setApplyKey(newApplyKey());
      setPhase({ kind: 'review', proposal: answer, options: chosen });
    } catch (error) {
      setProblem(applyProblem(error, 'generate'));
    } finally { setBusy(null); }
  };

  // Success is shown only from the API's answer, never before it.
  const apply = async (proposal: Proposal) => {
    setBusy('apply');
    setProblem(null);
    try {
      const result = await request(`/api/v1/plans/${proposal.id}/apply`, { method: 'POST', headers: JSON_HEADERS, body: JSON.stringify({
        expected_version: proposal.version, selected_placement_ids: proposal.placements.filter((p) => selected.has(p.id)).map((p) => p.id), idempotency_key: applyKey }) }) as AppliedPlan;
      await cache.invalidateQueries({ predicate: (query) => query.queryKey[0] === owner && typeof query.queryKey[1] === 'string' && query.queryKey[1].startsWith('planner-') });
      setPhase({ kind: 'done', result });
    } catch (error) {
      setProblem(applyProblem(error, 'apply'));
    } finally { setBusy(null); }
  };

  const toggle = (id: string) => {
    const next = new Set(selected);
    if (next.has(id)) next.delete(id); else next.add(id);
    setSelected(next);
    setApplyKey(newApplyKey()); // a different selection is a different request
    setProblem(null);
  };
  const includeAndRegenerate = (from: Options, quadrant: 'Q3' | 'Q4' | null) => {
    const next = { ...from, includeQ3: from.includeQ3 || quadrant === 'Q3', includeQ4: from.includeQ4 || quadrant === 'Q4' };
    setOptions(next);
    void generate(next);
  };
  const discard = () => { setPhase({ kind: 'options' }); setProblem(null); };

  const head = (
    <>
      <div className="sh-page-head">
        <h1 tabIndex={-1}>Plan preview</h1>
        <div className="sh-actions"><Link className="pp-btn pp-btn--ghost" to="/schedule">Back to schedule</Link></div>
      </div>
      <p className="plan-zone">Times are shown in {zoneLabel(timezone)}.</p>
    </>
  );

  if (phase.kind === 'done') {
    const { result } = phase;
    return (
      <div className="sh-page plan-page">
        {head}
        <section className="sh-card" aria-labelledby="saved-heading">
          <h2 id="saved-heading" ref={stepHeading} tabIndex={-1}>Plan applied</h2>
          {result.blocks.length === 0
            ? <Banner kind="info">No block was saved. Your schedule is unchanged.</Banner>
            : <Banner kind="ok">{result.blocks.length} {result.blocks.length === 1 ? 'block was' : 'blocks were'} saved to your schedule.</Banner>}
          <ul className="plan-list" aria-label="Saved blocks">
            {result.blocks.map((block) => (
              <li key={block.id}><span className="plan-title">{titleOf(block.task_id)}</span><span>{slotLabel(block, timezone)}</span></li>
            ))}
          </ul>
          <div className="sh-actions">
            <Link className="pp-btn pp-btn--primary" to="/schedule">Open schedule</Link>
            <button type="button" className="pp-btn" onClick={discard}>Build another plan</button>
          </div>
        </section>
      </div>
    );
  }

  if (phase.kind === 'review') {
    const { proposal } = phase;
    const rows = changeRows(proposal.placements, tasks.data.blocks);
    const warnings = readableWarnings(proposal.warnings, titleOf);
    const expired = Date.parse(proposal.expires_at) <= Date.now();
    return (
      <div className="sh-page plan-page">
        {head}
        <Banner kind="info">This is a preview. Nothing is saved until you apply it. It expires at {stampLabel(proposal.expires_at, timezone)}.</Banner>
        <section className="sh-card" aria-labelledby="proposed-heading">
          <h2 id="proposed-heading" ref={stepHeading} tabIndex={-1}>Proposed changes <span>{rows.length}</span></h2>
          {rows.length === 0
            ? <p className="plan-empty">No new placement. Every task that can be placed already has a block, or nothing fits.</p>
            : (
              <ul className="plan-list">
                {rows.map(({ placement, kind, previous }) => {
                  const title = titleOf(placement.task_id);
                  const on = selected.has(placement.id);
                  return (
                    <li key={placement.id} className={on ? undefined : 'plan-off'}>
                      <label className="plan-pick">
                        <input type="checkbox" className="pp-check" checked={on} onChange={() => toggle(placement.id)} aria-label={`Include ${title}`} />
                        <span className="plan-title">{title}</span>
                      </label>
                      <span className="plan-change">
                        {kind === 'move' && previous ? `Move from ${slotLabel(previous, timezone)} to ${slotLabel(placement, timezone)}` : `Add ${slotLabel(placement, timezone)}`}
                      </span>
                      <span className="plan-why">{readableReason(placement.explanation)}</span>
                      {!on && <span className="pp-tag">Not selected: stays as it is</span>}
                    </li>
                  );
                })}
              </ul>
            )}
          <p className="plan-summary" role="status">{changeSummary(rows, selected)}</p>
        </section>

        {proposal.unplaced.length > 0 && (
          <section className="sh-card" aria-labelledby="unplaced-heading">
            <h2 id="unplaced-heading">Not placed <span>{proposal.unplaced.length}</span></h2>
            <ul className="plan-list">
              {proposal.unplaced.map((item) => {
                const help = unplacedHelp(item, tasks.data.quadrants.get(item.task_id) ?? null);
                return (
                  <li key={item.task_id}>
                    <span className="plan-title">{titleOf(item.task_id)}</span>
                    <span className="plan-why">{help.label}. {item.explanation}</span>
                    {help.fix && 'to' in help.fix && <Link className="pp-btn" to={help.fix.to}>{help.fix.text}</Link>}
                    {help.fix && 'include' in help.fix && help.fix.include && (
                      <button type="button" className="pp-btn" disabled={busy !== null} onClick={() => includeAndRegenerate(phase.options, help.fix && 'include' in help.fix ? help.fix.include : null)}>{help.fix.text}</button>
                    )}
                  </li>
                );
              })}
            </ul>
          </section>
        )}

        {(warnings.length > 0 || proposal.unchanged_blocks.length > 0) && (
          <section className="sh-card" aria-labelledby="kept-heading">
            <h2 id="kept-heading">Kept as they are</h2>
            {proposal.unchanged_blocks.length > 0 && <p className="plan-empty">{proposal.unchanged_blocks.length} existing {proposal.unchanged_blocks.length === 1 ? 'block is' : 'blocks are'} not touched by this plan.</p>}
            {warnings.length > 0 && <ul className="plan-notes">{warnings.map((warning) => <li key={warning}>{warning}</li>)}</ul>}
          </section>
        )}

        {expired && !problem && <Banner kind="warn">This preview has expired. Generate a new plan to apply it.</Banner>}
        {problem && <Banner kind="err" action={problem.regenerate
          ? <button type="button" className="pp-btn" disabled={busy !== null} onClick={() => void generate(phase.options)}>Generate a new plan</button>
          : undefined}>{problem.message}</Banner>}
        <div className="sh-actions plan-actions">
          <button type="button" className="pp-btn pp-btn--primary" disabled={busy !== null || selected.size === 0 || expired || Boolean(problem?.regenerate)}
            onClick={() => void apply(proposal)}>{busy === 'apply' ? 'Applying…' : `Apply ${selected.size} selected`}</button>
          {expired && !problem && <button type="button" className="pp-btn" onClick={() => void generate(phase.options)}>Generate a new plan</button>}
          <button type="button" className="pp-btn pp-btn--ghost" disabled={busy === 'apply'} onClick={discard}>Discard preview</button>
        </div>
      </div>
    );
  }

  const submit = (event: FormEvent) => { event.preventDefault(); void generate(options); };
  return (
    <div className="sh-page plan-page">
      {head}
      {planId != null && !incoming && <Banner kind="info">This plan preview is no longer available. Generate it again.</Banner>}
      <form className="sh-card plan-options" onSubmit={submit} aria-label="Plan options">
        <h2 ref={stepHeading} tabIndex={-1}>Build a plan</h2>
        <p className="plan-empty">Plan Pal proposes times for your open tasks inside your availability. You review every change before anything is saved.</p>
        <fieldset className="plan-fieldset">
          <legend>Range</legend>
          {(Object.keys(RANGE_LABELS) as RangeChoice[]).map((choice) => (
            <label className="sh-radio" key={choice}>
              <input type="radio" className="pp-check" name="range" checked={options.range === choice} onChange={() => setOptions({ ...options, range: choice })} />
              <span>{RANGE_LABELS[choice]}</span>
            </label>
          ))}
        </fieldset>
        <fieldset className="plan-fieldset">
          <legend>Tasks to include</legend>
          <p className="plan-empty">Q1 Do first and Q2 Schedule are always included.</p>
          <label className="sh-radio"><input type="checkbox" className="pp-check" checked={options.includeQ3} onChange={(e) => setOptions({ ...options, includeQ3: e.currentTarget.checked })} /><span>Also Q3 Handle quickly</span></label>
          <label className="sh-radio"><input type="checkbox" className="pp-check" checked={options.includeQ4} onChange={(e) => setOptions({ ...options, includeQ4: e.currentTarget.checked })} /><span>Also Q4 Consider later</span></label>
          <label className="sh-radio"><input type="checkbox" className="pp-check" checked={options.replanAuto} disabled={autoTaskIds.length === 0} onChange={(e) => setOptions({ ...options, replanAuto: e.currentTarget.checked })} />
            <span>Re-place my automatic blocks ({autoTaskIds.length}). Blocks you set or locked are never moved.</span></label>
        </fieldset>
        {problem && <Banner kind="err">{problem.message}</Banner>}
        <div className="sh-actions">
          <button type="submit" className="pp-btn pp-btn--primary" disabled={busy !== null}>{busy === 'generate' ? 'Generating…' : 'Generate plan'}</button>
          <Link className="pp-btn pp-btn--ghost" to="/schedule">Cancel</Link>
        </div>
      </form>
    </div>
  );
}
