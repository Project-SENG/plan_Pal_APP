/**
 * DC-021: turn a validated interpretation into a command draft.
 *
 * Pure and deterministic: no database, no clock, no provider. The caller passes
 * a snapshot of the owner's own tasks and the server's reference time. Rules:
 *  - targets come only from the owner's tasks; a model-supplied id that is not
 *    one of them is discarded (never copied into the draft);
 *  - two or more equally good matches -> candidates + a selection question;
 *  - the model only copies the user's date words; every date is resolved here
 *    by DC-010's resolveDatePhrase in the profile time zone, and every instant
 *    is computed here; unclear AM/PM, an unclear date, a skipped or repeated
 *    local time, a missing time or a time in the past -> a question, never a guess;
 *  - anything the model itself reports as unclear (ambiguities) becomes a
 *    question, and then no action is drafted;
 *  - nothing here writes anything.
 */
import { resolveDatePhrase } from '../classification/dates.js';
import type { Intent, Interpretation } from './intent-schema.js';
import { addDays, localDate, localToUtc, mondayOf, weekBounds } from './local-time.js';

export interface OwnedTask {
  id: string; version: number; title: string; status: 'open' | 'completed';
  duration_minutes: number | null; due_at: string | null;
  block: { id: string; version: number; start_at: string; end_at: string } | null;
}
export interface ResolveContext {
  now: number; timezone: string; scheduleVersion: number; tasks: readonly OwnedTask[];
  /** The user's own command text: date words from the model must appear in it, and a bare hour in it is always asked about. */
  text: string;
}
export interface Candidate { task_id: string; title: string; version: number }
export interface Question { id: string; question: string }
export interface DraftCore {
  intent: Intent | null;
  payload: Record<string, unknown> | null;
  candidates: Candidate[];
  clarification_questions: Question[];
  /** For logs/tests only, never returned to the client. */
  diagnostics: { rejected_model_task_id: boolean; converted_from?: Intent; model_ambiguities?: number };
}

const MAX_CANDIDATES = 10;
const MINUTE = 60_000;
const SUPPORTED = 'I can add, edit, complete or reopen a task, schedule, move or unschedule it, or plan your week.';

const normalize = (text: string) => text.toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '')
  .replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
const words = (text: string) => normalize(text).split(' ').filter((w) => w.length > 0 && !['the', 'a', 'an', 'my', 'task'].includes(w));
const quote = (text: string) => `"${text.length > 60 ? `${text.slice(0, 57)}...` : text}"`;

const ask = (id: string, question: string): Question => ({ id, question });
const asCandidates = (tasks: readonly OwnedTask[]) => [...tasks]
  .sort((a, b) => a.title.localeCompare(b.title) || a.id.localeCompare(b.id))
  .slice(0, MAX_CANDIDATES)
  .map((t) => ({ task_id: t.id, title: t.title, version: t.version }));

type TargetFilter = (task: OwnedTask) => boolean;
type TargetResult =
  | { kind: 'task'; task: OwnedTask }
  | { kind: 'choose'; candidates: Candidate[]; question: Question }
  | { kind: 'ask'; question: Question };

/** Best matches for the user's words: exact title first, then titles containing every word, then any overlap. */
function match(phrase: string, tasks: readonly OwnedTask[]): OwnedTask[] {
  const wanted = normalize(phrase);
  if (!wanted) return [];
  const exact = tasks.filter((t) => normalize(t.title) === wanted);
  if (exact.length) return exact;
  const needed = words(phrase);
  if (!needed.length) return [];
  const all = tasks.filter((t) => { const have = new Set(words(t.title)); return needed.every((w) => have.has(w)); });
  if (all.length) return all;
  return tasks.filter((t) => normalize(t.title).includes(wanted) || (wanted.includes(normalize(t.title)) && words(t.title).length > 0));
}

function resolveTarget(interpretation: Interpretation, tasks: readonly OwnedTask[], fits: TargetFilter, unfitMessage: (t: OwnedTask) => string, diagnostics: DraftCore['diagnostics']): TargetResult {
  const modelId = interpretation.target.task_id;
  if (modelId !== null) {
    const owned = tasks.find((t) => t.id === modelId.toLowerCase());
    if (owned && fits(owned)) return { kind: 'task', task: owned };
    diagnostics.rejected_model_task_id = !owned; // an id that is not the owner's is never used or echoed
    if (owned) return { kind: 'ask', question: ask('task', unfitMessage(owned)) };
  }
  const phrase = interpretation.target.title_phrase?.trim() ?? '';
  if (!phrase) return { kind: 'ask', question: ask('task', 'Which task do you mean?') };
  const found = match(phrase, tasks.filter(fits));
  if (found.length === 1) return { kind: 'task', task: found[0]! };
  if (found.length > 1) {
    const same = found.every((t) => normalize(t.title) === normalize(found[0]!.title));
    return { kind: 'choose', candidates: asCandidates(found), question: ask('task', same
      ? `You have ${found.length} tasks called ${quote(found[0]!.title)}. Which one do you mean?`
      : `Several tasks match ${quote(phrase)}. Which one do you mean?`) };
  }
  const elsewhere = match(phrase, tasks.filter((t) => !fits(t)));
  if (elsewhere.length === 1) return { kind: 'ask', question: ask('task', unfitMessage(elsewhere[0]!)) };
  return { kind: 'ask', question: ask('task', `I couldn't find a task matching ${quote(phrase)}. Which task do you mean?`) };
}

type Instant = { ok: true; value: string } | { ok: false; question: Question };

/*
 * Clock times that could be morning or evening: an hour 1-12 (written without a leading zero) with no
 * am/pm after it. Three shapes, in the user's own words:
 *   CLOCK   "5:30", "12:30", "5.30" anywhere ("05:30" and "17:30" are 24-hour, so not ambiguous)
 *   AFTER   "at 5", "by 6", "around 5", "@ 7" (not "at 2 shops"? -> see unclearTimeInText, which drops titles)
 *   DAYHOUR "tomorrow 5", "friday 6" (a bare number right after a day word)
 */
const NOT_MERIDIEM = String.raw`(?!\s*(?:am|pm|a\.m\.|p\.m\.)(?![a-z]))`;
const CLOCK = new RegExp(String.raw`(?<![\d:./-])([1-9]|1[0-2])[:.]([0-5]\d)(?![\d:./])` + NOT_MERIDIEM, 'gi');
const AFTER = new RegExp(String.raw`(?:\b(?:at|by|before|around|about|after|until|till|from)|@)\s*([1-9]|1[0-2])(?![\d:./])` + NOT_MERIDIEM
  + String.raw`(?!\s*(?:st|nd|rd|th|min|mins|minutes?|hours?|hrs?|days?|weeks?|months?|years?)\b)`, 'gi');
const DAYHOUR = new RegExp(String.raw`\b(?:today|tonight|tomorrow|tmrw|monday|tuesday|wednesday|thursday|friday|saturday|sunday|mon|tue|tues|wed|thu|thur|thurs|fri|sat|sun)\s+([1-9]|1[0-2])(?![\d:./])`
  + NOT_MERIDIEM + String.raw`(?!\s*(?:st|nd|rd|th)\b)`, 'gi');

/** The first clock time in `text` that could be am or pm, as written ("5:30", "5"), or null. */
export function unclearTime(text: string): string | null {
  let first: { at: number; time: string } | null = null;
  for (const pattern of [CLOCK, AFTER, DAYHOUR]) {
    pattern.lastIndex = 0;
    for (const match of text.matchAll(pattern)) {
      const time = pattern === CLOCK ? `${match[1]}:${match[2]}` : match[1]!;
      if (!first || match.index! < first.at) first = { at: match.index!, time };
    }
  }
  return first?.time ?? null;
}

const meridiemQuestion = (time: string) => time.startsWith('12')
  ? `Did you mean ${time} in the afternoon or just after midnight?`
  : `Did you mean ${time} in the morning or ${time} in the evening?`;

type Phrase = { ok: true; date: string; time: string | null } | { ok: false; question: Question };

/** The user's date words -> a local date (and time, if given), by DC-010's rules. Never a guess. */
const squash = (text: string) => text.toLowerCase().replace(/\s+/g, ' ').trim();

function resolvePhrase(phrase: string, context: ResolveContext, id: string): Phrase {
  // The model must COPY the user's words. A phrase that is not in the text (e.g. it added "pm" or turned
  // "next Monday" into a date) is never trusted: ask instead.
  if (!squash(context.text).includes(squash(phrase))) {
    return { ok: false, question: ask(id, id === 'deadline' ? 'When is the deadline? Give the day (and time, if any).' : 'When should it happen? Give a day and a time.') };
  }
  // The time is the unclear part ("tomorrow at 5:30", "tomorrow 5", "around 5"): ask about the time.
  const unclear = unclearTime(phrase);
  if (unclear) return { ok: false, question: ask(id === 'when' ? 'time' : id, meridiemQuestion(unclear)) };
  const result = resolveDatePhrase(phrase, new Date(context.now), context.timezone);
  if (result.kind === 'question') return { ok: false, question: ask(id, result.question) };
  return { ok: true, date: result.date, time: result.time };
}

/** A start time: needs a day (or today, from a time alone) and a time. */
function startInstant(phrase: string | null, context: ResolveContext): Instant {
  if (!phrase?.trim()) return { ok: false, question: ask('when', 'When should it happen? Give a day and a time.') };
  const resolved = resolvePhrase(phrase.trim(), context, 'when');
  if (!resolved.ok) return resolved;
  if (resolved.time === null) return { ok: false, question: ask('time', `At what time on ${resolved.date}?`) };
  return toInstant(resolved.date, resolved.time, context, 'time');
}

/** A deadline: a day alone means the end of that local day (team rule DC-009/DC-011). */
function deadlineInstant(phrase: string, context: ResolveContext): Instant {
  const resolved = resolvePhrase(phrase.trim(), context, 'deadline');
  if (!resolved.ok) return resolved;
  if (resolved.time === null) {
    const end = localToUtc(`${resolved.date}T23:59`, context.timezone);
    if (end.ok) return { ok: true, value: new Date(Date.parse(end.value) + 59_000).toISOString() };
    return { ok: false, question: ask('deadline', 'That deadline day could not be read. Which day do you mean?') };
  }
  return toInstant(resolved.date, resolved.time, context, 'deadline');
}

function toInstant(date: string, time: string, context: ResolveContext, id: string): Instant {
  if (!isRealDate(date)) return { ok: false, question: ask(id, 'That date could not be read. Which day do you mean?') };
  const result = localToUtc(`${date}T${time}`, context.timezone);
  if (result.ok) return result;
  if (result.error === 'nonexistent') return { ok: false, question: ask(id, `${time} does not exist on ${date} because the clock changes. Choose another time.`) };
  if (result.error === 'ambiguous') return { ok: false, question: ask(id, `${time} happens twice on ${date} because the clock changes. Choose a time outside the repeated hour.`) };
  return { ok: false, question: ask(id, 'That time could not be read. When do you mean?') };
}

const isRealDate = (date: string) => { const t = Date.parse(`${date}T00:00:00Z`); return Number.isFinite(t) && new Date(t).toISOString().slice(0, 10) === date; };
const addMinutes = (instant: string, minutes: number) => new Date(Date.parse(instant) + minutes * MINUTE).toISOString();

function draft(intent: Intent | null, payload: Record<string, unknown> | null, questions: Question[], candidates: Candidate[], diagnostics: DraftCore['diagnostics']): DraftCore {
  // DC-002: a draft without a payload must ask at least one question.
  const clarification_questions = payload === null && questions.length === 0 ? [ask('intent', `I couldn't tell what to do. ${SUPPORTED}`)] : questions;
  return { intent, payload, candidates, clarification_questions, diagnostics };
}

const TITLE_MAX = 120;
function cleanTitle(raw: string | null): { title: string; overflow: string | null } | null {
  const text = (raw ?? '').replace(/\s+/g, ' ').trim();
  if (!text) return null;
  if (text.length <= TITLE_MAX) return { title: text, overflow: null };
  const cut = text.slice(0, TITLE_MAX - 1);
  const space = cut.lastIndexOf(' ');
  return { title: `${(space > 60 ? cut.slice(0, space) : cut).trim()}…`, overflow: text };
}

/** The editable task fields the user asked to set (title, notes, duration, deadline). */
function fieldChanges(interpretation: Interpretation, context: ResolveContext, questions: Question[]) {
  const changes: Record<string, unknown> = {};
  const { title, notes, duration_minutes, deadline } = interpretation.changes;
  const cleaned = cleanTitle(title);
  if (cleaned) {
    changes.title = cleaned.title;
    if (cleaned.overflow && notes === null) changes.notes = cleaned.overflow.slice(0, 2000);
  }
  if (notes !== null) changes.notes = notes.trim().slice(0, 2000);
  if (duration_minutes !== null) {
    if (duration_minutes >= 15 && duration_minutes <= 480) changes.duration_minutes = duration_minutes;
    else questions.push(ask('duration', 'A task can last from 15 minutes to 8 hours. How long should it take?'));
  }
  if (deadline !== null && deadline.trim() !== '') {
    const due = deadlineInstant(deadline, context);
    if (due.ok) changes.due_at = due.value; else questions.push(due.question);
  }
  return changes;
}

const AMBIGUITY_MAX = 300;
/** The model's own "this is unclear" notes, as plain questions (no control characters, bounded, no duplicates). */
function ambiguityQuestions(interpretation: Interpretation): Question[] {
  const seen = new Set<string>();
  const out: Question[] = [];
  for (const raw of interpretation.ambiguities) {
    // eslint-disable-next-line no-control-regex
    const text = raw.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, AMBIGUITY_MAX);
    if (!text || seen.has(text.toLowerCase())) continue;
    seen.add(text.toLowerCase());
    out.push(ask(`ambiguity_${out.length + 1}`, /[?]$/.test(text) ? text : `Please clarify: ${text}`));
    if (out.length === 3) break;
  }
  return out;
}

/**
 * Resolve, then honour the model's own doubts: if it reported anything as unclear, those become
 * questions and NO action is drafted (the user answers first). Candidates are kept for selection.
 */
/** Intents where a time matters; for these, a clock time without am/pm in the user's text is asked about. */
const TIMED: ReadonlySet<Intent> = new Set(['create_task', 'edit_task', 'schedule', 'reschedule']);

/**
 * The user's text without the parts the model says are names or notes (task title, notes, the words for
 * the target task), so "Add buy apples at 2 shops" or "review by 5 people" are not read as clock times.
 * Only exact (case-insensitive) copies can be removed; anything else stays and may cause a question.
 */
function textOutsideNames(interpretation: Interpretation, text: string): string {
  let rest = text;
  for (const name of [interpretation.changes.title, interpretation.changes.notes, interpretation.target.title_phrase]) {
    const value = name?.trim();
    if (!value) continue;
    const at = rest.toLowerCase().indexOf(value.toLowerCase());
    if (at >= 0) rest = `${rest.slice(0, at)} ${rest.slice(at + value.length)}`;
  }
  return rest;
}

export function resolveDraft(interpretation: Interpretation, context: ResolveContext): DraftCore {
  let core = resolveCore(interpretation, context);
  // Detected in the user's own text (outside task names), not trusted from the model: "due tomorrow at 5"
  // must never become an end-of-day deadline or a 05:00 start because the model left the time out of its phrase.
  const unclear = unclearTime(textOutsideNames(interpretation, context.text));
  if (core.intent && TIMED.has(core.intent) && unclear
    && !core.clarification_questions.some((q) => q.id === 'time' || q.id === 'deadline' || q.id === 'when')) {
    core = { ...core, payload: null, clarification_questions: [...core.clarification_questions.filter((q) => q.id !== 'late'),
      ask('time', meridiemQuestion(unclear))] };
  }
  const doubts = ambiguityQuestions(interpretation);
  if (doubts.length === 0) return core;
  const own = core.clarification_questions.filter((q) => q.id !== 'late');
  const base = core.payload === null ? own : own.filter((q) => q.id !== 'intent');
  return { ...core, payload: null, clarification_questions: [...base, ...doubts], diagnostics: { ...core.diagnostics, model_ambiguities: doubts.length } };
}

function resolveCore(interpretation: Interpretation, context: ResolveContext): DraftCore {
  const diagnostics: DraftCore['diagnostics'] = { rejected_model_task_id: false };
  const tasks = context.tasks;
  let intent = interpretation.intent;

  if (intent === null) {
    return draft(null, null, [interpretation.unsupported_request === 'delete_task'
      ? ask('intent', `Deleting isn't available by command, to avoid removing the wrong task. Open the task to delete it. ${SUPPORTED}`)
      : ask('intent', `I couldn't tell what to do. ${SUPPORTED}`)], [], diagnostics);
  }

  if (intent === 'create_task') {
    const questions: Question[] = [];
    const changes = fieldChanges(interpretation, context, questions);
    if (typeof changes.title !== 'string') return draft(intent, null, [ask('title', 'What should the new task be called?'), ...questions], [], diagnostics);
    // A deadline or duration that could not be used must not be dropped silently: ask, and draft nothing yet.
    if (questions.some((q) => q.id === 'deadline' || q.id === 'duration')) return draft(intent, null, questions, [], diagnostics);
    return draft(intent, changes, questions, [], diagnostics);
  }

  if (intent === 'generate_plan') {
    const today = localDate(context.now, context.timezone);
    const monday = mondayOf(today);
    const thisWeek = weekBounds(monday, context.timezone);
    const nextWeek = weekBounds(addDays(monday, 7), context.timezone);
    const range = interpretation.plan.range ?? 'this_week';
    const bounds = range === 'next_week' ? nextWeek : range === 'two_weeks' ? { from: thisWeek.from, to: nextWeek.to } : thisWeek;
    const payload: Record<string, unknown> = { ...bounds };
    if (interpretation.plan.include_Q3 !== null) payload.include_Q3 = interpretation.plan.include_Q3;
    if (interpretation.plan.include_Q4 !== null) payload.include_Q4 = interpretation.plan.include_Q4;
    return draft(intent, payload, [], [], diagnostics);
  }

  // Intents that act on one existing task. A schedule request for an already scheduled task is a move, and vice versa.
  const filters: Record<'edit_task' | 'complete_task' | 'reopen_task' | 'schedule' | 'reschedule' | 'unschedule', [TargetFilter, (t: OwnedTask) => string]> = {
    edit_task: [() => true, () => ''],
    complete_task: [(t) => t.status === 'open', (t) => `${quote(t.title)} is already completed.`],
    reopen_task: [(t) => t.status === 'completed', (t) => `${quote(t.title)} is not completed.`],
    schedule: [(t) => t.status === 'open', (t) => `${quote(t.title)} is completed. Reopen it before scheduling it.`],
    reschedule: [(t) => t.status === 'open', (t) => `${quote(t.title)} is completed. Reopen it before moving it.`],
    unschedule: [(t) => t.block !== null, (t) => `${quote(t.title)} is not scheduled.`],
  };
  const [fits, unfit] = filters[intent];
  const target = resolveTarget(interpretation, tasks, fits, unfit, diagnostics);
  if (target.kind === 'choose') return draft(intent, null, [target.question], target.candidates, diagnostics);
  if (target.kind === 'ask') return draft(intent, null, [target.question], [], diagnostics);
  const task = target.task;

  if (intent === 'edit_task') {
    const questions: Question[] = [];
    const changes = fieldChanges(interpretation, context, questions);
    if (Object.keys(changes).length === 0) return draft(intent, null, questions.length ? questions : [ask('changes', `What should change on ${quote(task.title)}: the title, notes, duration or deadline?`)], [], diagnostics);
    if (questions.some((q) => q.id === 'deadline' || q.id === 'duration')) return draft(intent, null, questions, [], diagnostics);
    return draft(intent, { task_id: task.id, expected_task_version: task.version, changes }, questions, [], diagnostics);
  }

  if (intent === 'complete_task' || intent === 'reopen_task') {
    return draft(intent, { task_id: task.id, expected_task_version: task.version }, [], [], diagnostics);
  }

  if (intent === 'unschedule') {
    const block = task.block!;
    return draft(intent, { block_id: block.id, expected_block_version: block.version, expected_schedule_version: context.scheduleVersion }, [], [], diagnostics);
  }

  // schedule / reschedule
  if (intent === 'schedule' && task.block) { diagnostics.converted_from = 'schedule'; intent = 'reschedule'; }
  else if (intent === 'reschedule' && !task.block) { diagnostics.converted_from = 'reschedule'; intent = 'schedule'; }
  const start = startInstant(interpretation.when, context);
  if (!start.ok) return draft(intent, null, [start.question], [], diagnostics);
  if (Date.parse(start.value) < context.now) return draft(intent, null, [ask('when', 'That time has already passed. Choose a later time.')], [], diagnostics);
  const minutes = task.block ? Math.round((Date.parse(task.block.end_at) - Date.parse(task.block.start_at)) / MINUTE) : task.duration_minutes;
  if (minutes === null) return draft(intent, null, [ask('duration', `${quote(task.title)} has no duration yet. Set how long it takes on the task first, then schedule it.`)], [], diagnostics);
  const end = addMinutes(start.value, minutes);
  const questions: Question[] = [];
  if (task.due_at && Date.parse(end) > Date.parse(task.due_at)) {
    questions.push(ask('late', `This ends after the deadline of ${quote(task.title)}. Confirm only if that is what you want.`));
  }
  const payload = intent === 'schedule'
    ? { task_id: task.id, start_at: start.value, end_at: end, expected_task_version: task.version, expected_schedule_version: context.scheduleVersion }
    : { block_id: task.block!.id, start_at: start.value, end_at: end, expected_block_version: task.block!.version, expected_task_version: task.version, expected_schedule_version: context.scheduleVersion };
  return draft(intent, payload, questions, [], diagnostics);
}
