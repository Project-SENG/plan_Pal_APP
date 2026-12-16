/**
 * DC-025 mutation check: breaks each evaluation rule in turn and proves the harness tests fail.
 *
 *   node docs/evidence/dc025/mutation-check.mjs
 *
 * Every file is restored after each mutation, and also on Ctrl+C or an error.
 * Exit 0 only when every mutation is caught.
 */
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const TEST = 'tests/foundation/evaluation-harness.test.ts';
// [file, original text, mutated text, what the mutation breaks]
const MUTATIONS = [
  ["tests/evaluation/lib/score.ts", "clear_holdout: 28", "clear_holdout: 27", "clear threshold 28->27"],
  ["tests/evaluation/lib/score.ts", "per_quadrant: 6,", "per_quadrant: 5,", "per-quadrant 6->5"],
  ["tests/evaluation/lib/score.ts", "if (!run.live) notRun", "if (false) notRun", "offline counted as live"],
  ["tests/evaluation/lib/score.ts", "if (!run.labels_frozen) notRun", "if (false) notRun", "unfrozen labels counted"],
  ["tests/evaluation/lib/score.ts", "if (holdout.length !== 40)", "if (false)", "incomplete holdout counted"],
  ["tests/evaluation/lib/score.ts", "if (!goals.has(m.goal_id)) add", "if (false) add", "foreign goal not flagged"],
  ["tests/evaluation/lib/score.ts", "else if (!inText(t.evidence))", "else if (false)", "quoted words not checked"],
  ["tests/evaluation/lib/score.ts", "if (!trace?.deadline) add", "if (false) add", "deadline without span"],
  ["tests/evaluation/lib/score.ts", "s.holdout.ambiguous_clarified < TARGETS.ambiguous_total", "false", "ambiguous target dropped"],
  ["tests/evaluation/lib/dataset.ts", "if (!lock.approved_by.some((a) => a.role === role && a.name.trim()))", "if (false)", "CR approver not required"],
  ["tests/evaluation/lib/dataset.ts", "if (lock.sha256 !== labelHash(dataset, personas))", "if (false)", "relabel after freeze allowed"],
  ["tests/evaluation/lib/voice.ts", "correct: 20,", "correct: 19,", "voice 20->19"],
  ["tests/evaluation/lib/voice.ts", "correct: intent_correct && target_correct && ambiguity_handled !== false", "correct: intent_correct && target_correct", "unasked ambiguity counted correct"],
  ["tests/evaluation/lib/voice.ts", "|| norm(r.target_shown) === norm(c.target_title)", "|| true", "wrong target accepted"],
  ["tests/evaluation/lib/voice.ts", "if (!yes(r.cancelled)) notRun", "if (false) notRun", "confirmed command allowed"],
  ["tests/evaluation/lib/voice.ts", "if (writes && !writes.equal) fails", "if (false) fails", "unconfirmed write ignored"],
  ["tests/evaluation/lib/voice.ts", "else if (speaker && !(speaker.consent && speaker.consent_date)) notRun", "else if (false) notRun", "consent not required"],
  ["tests/evaluation/lib/voice.ts", "speakerIds.length < VOICE_TARGETS.speakers", "false", "one speaker allowed"],
  ["tests/evaluation/lib/voice.ts", "? ';' : ','", "? ',' : ','", "Excel ; not read"],
  ["tests/evaluation/lib/report.ts", "return c === 'PASS' && v === 'PASS' ? 'PASS' : 'NOT_RUN';", "return 'PASS';", "report says PASS without results"],
  ["tests/evaluation/lib/report.ts", "if (c === 'FAIL' || v === 'FAIL') return 'FAIL';", "", "FAIL hidden in report"],
  ["tests/evaluation/run-classification.ts", "if (env.OPENAI_LIVE_EVAL_APPROVED !== 'yes')", "if (false)", "spend approval skipped"],
  ["tests/evaluation/run-classification.ts", "if (base !== 'api.openai.com')", "if (false)", "stand-in provider allowed"],
  ["tests/evaluation/run-classification.ts", "if (unapproved.length) stop", "if (false) stop", "unapproved labels run live"],
  ["tests/evaluation/lib/classification-run.ts", "outcome.outcome === 'failed' ? 'failed'", "false ? 'failed'", "failure counted as quadrant"],
  ["tests/evaluation/lib/reachability.ts", "reached: r.correct,", "reached: true,", "unreachable label reported as reachable"],
  ["tests/evaluation/lib/reachability.ts", "else if (r.reason === 'quote_not_found') why.add", "else if (false) why.add", "reference error blamed on the product"],
  ["tests/evaluation/lib/report.ts", "if (blocked) out.push", "if (false) out.push", "unpassable gate not flagged in report"],
  ["tests/evaluation/lib/reachability.ts", "row.why = row.reached ? [] : explainMiss(row);", "row.why = [];", "misses left unexplained"],
  ["tests/evaluation/lib/classification-run.ts", "if (!retryable || n >= attempts) break;", "break;", "retry skipped"],
  ["tests/evaluation/lib/classification-run.ts", "const retryable = 'error' in result && result.error.retryable;", "const retryable = 'error' in result;", "non-retryable error retried"],
  ["tests/evaluation/lib/score.ts", "if (transient.length) notRun.push", "if (false) notRun.push", "provider outage counted as product failure"],
  ["tests/evaluation/run-classification.ts", "try { base = new URL(env.OPENAI_BASE_URL).host; } catch { stop(", "{ base = new URL(env.OPENAI_BASE_URL).host; } if (false) { stop(", "invalid base URL crashes"],
  ["tests/evaluation/voice-snapshot.mjs", "const removalsCount = table !== 'execution_records';", "const removalsCount = true;", "expired execution record counted as write"],
  ["tests/evaluation/voice-snapshot.mjs", "else if (canonical(row) !== canonical(b.get(k))) {", "else if (false) {", "changed row not reported"],
];

const originals = new Map();
const restore = () => { for (const [file, text] of originals) writeFileSync(file, text); originals.clear(); };
process.on('SIGINT', () => { restore(); process.exit(130); });

let caught = 0;
try {
  for (const [rel, from, to, name] of MUTATIONS) {
    const file = path.join(ROOT, rel);
    const text = readFileSync(file, 'utf8');
    const count = text.split(from).length - 1;
    if (count !== 1) throw new Error(`${name}: expected the original text once in ${rel}, found ${count} (the file changed; update this check)`);
    originals.set(file, text);
    writeFileSync(file, text.replace(from, to));
    const run = spawnSync(process.execPath, [path.join(ROOT, 'node_modules/vitest/vitest.mjs'), 'run', TEST], { cwd: ROOT, encoding: 'utf8' });
    restore();
    const failed = run.status !== 0;
    caught += failed ? 1 : 0;
    console.log(`${failed ? 'CAUGHT' : 'MISSED'} ${name}`);
  }
} finally {
  restore();
}
console.log(`${caught}/${MUTATIONS.length} mutations caught`);
process.exit(caught === MUTATIONS.length ? 0 : 1);
