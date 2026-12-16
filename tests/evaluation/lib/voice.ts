/**
 * DC-025 voice evaluation scoring (Blueprint Section 12, voice gate):
 *   - 24 real spoken commands across create, edit, complete/reopen, schedule, move/unschedule and plan,
 *   - at least 2 consenting speakers, on desktop and on mobile,
 *   - at least 20/24 correct intent and target BEFORE any correction,
 *   - every ambiguity handled explicitly (the panel asks; it never picks for the user),
 *   - zero unconfirmed writes (account snapshot before == after, every command cancelled),
 *   - devices, browser versions, errors and correction rates recorded.
 * Results are typed in by the person running the session (results.csv); nothing here invents a row.
 */
export interface VoiceCommand {
  id: string;
  intent: string;
  say: string;
  target_title: string | null;
  ambiguity: 'duplicate_target' | 'unclear_time' | null;
  expected_handling: string | null;
  speaker_slot: string;
  device: 'desktop' | 'mobile';
}
export interface Corpus { version: number; intent_headings: Record<string, string>; commands: VoiceCommand[] }
export interface Speaker { id: string; consent: boolean; consent_date: string | null; language?: string; notes?: string }
export interface WritesCheck { equal: boolean; before_taken_at: string; after_taken_at: string; differences: string[]; api: string }

export const RESULT_COLUMNS = [
  'command_id', 'speaker_id', 'device', 'os', 'browser', 'browser_version', 'app_commit', 'spoken_at', 'transcript_shown',
  'heading_shown', 'target_shown', 'question_shown', 'question_text', 'fields_corrected', 'cancelled', 'error', 'notes',
] as const;
export type ResultRow = Record<(typeof RESULT_COLUMNS)[number], string>;

export const VOICE_TARGETS = { commands: 24, correct: 20, speakers: 2 } as const;

/** RFC 4180 CSV. Accepts "," or ";" (Excel in Turkish and other locales saves with ";") and a UTF-8 BOM. */
export function parseCsv(text: string): string[][] {
  const src = text.replace(/^\uFEFF/, '');
  const firstLine = src.split(/\r?\n/, 1)[0] ?? '';
  const sep = (firstLine.match(/;/g)?.length ?? 0) > (firstLine.match(/,/g)?.length ?? 0) ? ';' : ',';
  const rows: string[][] = [];
  let row: string[] = []; let field = ''; let quoted = false;
  for (let i = 0; i < src.length; i++) {
    const ch = src[i]!;
    if (quoted) {
      if (ch === '"' && src[i + 1] === '"') { field += '"'; i++; }
      else if (ch === '"') quoted = false;
      else field += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === sep) { row.push(field); field = ''; }
    else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && src[i + 1] === '\n') i++;
      row.push(field); field = '';
      if (row.some((f) => f.trim() !== '')) rows.push(row);
      row = [];
    } else field += ch;
  }
  row.push(field);
  if (row.some((f) => f.trim() !== '')) rows.push(row);
  return rows;
}

export function readResults(text: string): { rows: ResultRow[]; problems: string[] } {
  const [header, ...body] = parseCsv(text);
  if (!header) return { rows: [], problems: ['results.csv is empty'] };
  const names = header.map((h) => h.trim());
  const missing = RESULT_COLUMNS.filter((c) => !names.includes(c));
  if (missing.length) return { rows: [], problems: [`results.csv is missing column(s): ${missing.join(', ')}`] };
  const rows = body.map((cells) => Object.fromEntries(RESULT_COLUMNS.map((c) => [c, (cells[names.indexOf(c)] ?? '').trim()])) as ResultRow);
  return { rows, problems: [] };
}

const yes = (v: string) => /^(y|yes|true|1|evet|e)$/i.test(v.trim());
const norm = (v: string) => v.trim().toLowerCase().replace(/\s+/g, ' ').replace(/^["']|["']$/g, '');

export interface VoiceRowResult {
  command_id: string; speaker_id: string; device: string; intent: string; heading_shown: string;
  intent_correct: boolean; target_correct: boolean; correct: boolean;
  ambiguity: string | null; ambiguity_handled: boolean | null;
  corrected: boolean; error: string;
}

export interface VoiceScore {
  gate: 'PASS' | 'FAIL' | 'NOT_RUN';
  gate_reasons: string[];
  rows: VoiceRowResult[];
  correct: number;
  total: number;
  ambiguities_handled: number;
  ambiguities_total: number;
  corrected: number;
  errors: number;
  speakers: string[];
  devices: { device: string; os: string; browser: string; browser_version: string }[];
  by_intent: Record<string, { correct: number; total: number }>;
  writes: WritesCheck | null;
}

export function scoreVoice(corpus: Corpus, speakers: Speaker[] | null, rows: ResultRow[], writes: WritesCheck | null): VoiceScore {
  const notRun: string[] = [];
  const byId = new Map(corpus.commands.map((c) => [c.id, c]));
  const headingToIntent = new Map(Object.entries(corpus.intent_headings).flatMap(([intent, heading]) => [[norm(heading), intent], [intent, intent]] as const));

  // --- Is this a complete, real session? ------------------------------------------------------
  if (!speakers) notRun.push('speakers.json is missing (who spoke, and their consent)');
  if (!rows.length) notRun.push('no results recorded: the spoken session has not been run');
  const seen = new Set<string>();
  for (const r of rows) {
    if (!byId.has(r.command_id)) notRun.push(`row for unknown command "${r.command_id}"`);
    if (seen.has(r.command_id)) notRun.push(`${r.command_id} is recorded twice`);
    seen.add(r.command_id);
    if (!['desktop', 'mobile'].includes(r.device)) notRun.push(`${r.command_id}: device must be desktop or mobile`);
    for (const f of ['os', 'browser', 'browser_version', 'app_commit', 'spoken_at', 'transcript_shown'] as const) {
      if (!r[f]) notRun.push(`${r.command_id}: ${f} is empty`);
    }
    if (!yes(r.cancelled)) notRun.push(`${r.command_id}: not cancelled (protocol: every command is cancelled after recording the panel)`);
    const speaker = speakers?.find((s) => s.id === r.speaker_id);
    if (speakers && !speaker) notRun.push(`${r.command_id}: speaker "${r.speaker_id}" is not in speakers.json`);
    else if (speaker && !(speaker.consent && speaker.consent_date)) notRun.push(`${r.command_id}: speaker ${speaker.id} has no recorded consent`);
  }
  const missing = corpus.commands.filter((c) => !seen.has(c.id)).map((c) => c.id);
  if (rows.length && missing.length) notRun.push(`${missing.length} command(s) not recorded: ${missing.join(', ')}`);
  const speakerIds = [...new Set(rows.map((r) => r.speaker_id).filter(Boolean))];
  if (rows.length && speakerIds.length < VOICE_TARGETS.speakers) notRun.push(`${speakerIds.length} speaker(s), at least ${VOICE_TARGETS.speakers} are needed`);
  for (const d of ['desktop', 'mobile']) if (rows.length && !rows.some((r) => r.device === d)) notRun.push(`no command was spoken on ${d}`);
  if (!writes) notRun.push('no write check: run voice-snapshot.mjs before and after the session');

  // --- Per command ----------------------------------------------------------------------------
  const results: VoiceRowResult[] = rows.filter((r) => byId.has(r.command_id)).map((r) => {
    const c = byId.get(r.command_id)!;
    const shownIntent = headingToIntent.get(norm(r.heading_shown)) ?? null;
    const intent_correct = shownIntent === c.intent;
    const asked = yes(r.question_shown);
    // Two tasks share the name: there is no single right target, the panel must ask (checked below).
    const target_correct = !c.target_title || c.ambiguity === 'duplicate_target' || norm(r.target_shown) === norm(c.target_title);
    const ambiguity_handled = c.ambiguity ? asked : null;
    return {
      command_id: c.id, speaker_id: r.speaker_id, device: r.device, intent: c.intent, heading_shown: r.heading_shown,
      intent_correct, target_correct, correct: intent_correct && target_correct && ambiguity_handled !== false,
      ambiguity: c.ambiguity, ambiguity_handled, corrected: yes(r.fields_corrected), error: r.error,
    };
  });

  const by_intent: VoiceScore['by_intent'] = {};
  for (const r of results) {
    by_intent[r.intent] ??= { correct: 0, total: 0 };
    by_intent[r.intent]!.total++;
    if (r.correct) by_intent[r.intent]!.correct++;
  }
  const devices = [...new Map(rows.map((r) => [`${r.device}|${r.os}|${r.browser}|${r.browser_version}`,
    { device: r.device, os: r.os, browser: r.browser, browser_version: r.browser_version }])).values()];
  const ambiguous = results.filter((r) => r.ambiguity);
  const s: VoiceScore = {
    gate: 'NOT_RUN', gate_reasons: [], rows: results,
    correct: results.filter((r) => r.correct).length, total: results.length,
    ambiguities_handled: ambiguous.filter((r) => r.ambiguity_handled).length, ambiguities_total: ambiguous.length,
    corrected: results.filter((r) => r.corrected).length, errors: results.filter((r) => r.error).length,
    speakers: speakerIds, devices, by_intent, writes,
  };
  if (notRun.length) { s.gate_reasons = [...new Set(notRun)]; return s; }

  const fails: string[] = [];
  if (s.correct < VOICE_TARGETS.correct) fails.push(`${s.correct}/24 correct intent and target before correction, target at least 20/24`);
  if (s.ambiguities_handled < s.ambiguities_total) {
    fails.push(`ambiguity not handled explicitly: ${ambiguous.filter((r) => !r.ambiguity_handled).map((r) => r.command_id).join(', ')}`);
  }
  if (writes && !writes.equal) fails.push(`account changed without a confirmation: ${writes.differences.length} difference(s)`);
  s.gate = fails.length ? 'FAIL' : 'PASS';
  s.gate_reasons = fails.length ? fails : ['all Section 12 voice targets met'];
  return s;
}
