/**
 * DC-025 voice evaluation scorer.
 *
 *   node --import tsx tests/evaluation/score-voice.ts <session-folder>
 *
 * The session folder (tests/evaluation/results/voice-<date>/) holds what the tester recorded:
 *   speakers.json       pseudonymous speakers with consent (from voice/speakers.template.json)
 *   results.csv         one row per spoken command (from voice/results.template.csv; Excel ";" is fine)
 *   writes-check.json   from voice-snapshot.mjs compare (before/after the session)
 * Writes score.json into the same folder. A missing or incomplete session is NOT_RUN, never estimated.
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readResults, scoreVoice, type Corpus, type Speaker, type WritesCheck } from './lib/voice.js';

const folder = process.argv[2];
if (!folder) { console.error('usage: score-voice.ts <session-folder>'); process.exit(2); }
const corpus = JSON.parse(readFileSync(fileURLToPath(new URL('./voice/corpus.json', import.meta.url)), 'utf8')) as Corpus;
const read = (name: string) => (existsSync(path.join(folder, name)) ? readFileSync(path.join(folder, name), 'utf8') : null);

const speakersText = read('speakers.json');
const speakers = speakersText ? (JSON.parse(speakersText) as { speakers: Speaker[] }).speakers : null;
const parsed = read('results.csv') ? readResults(read('results.csv')!) : { rows: [], problems: [] };
const writesText = read('writes-check.json');
const writes = writesText ? JSON.parse(writesText) as WritesCheck : null;

const score = scoreVoice(corpus, speakers, parsed.rows, writes);
if (parsed.problems.length) { score.gate = 'NOT_RUN'; score.gate_reasons.unshift(...parsed.problems); }
writeFileSync(path.join(folder, 'score.json'), JSON.stringify(score, null, 1) + '\n');

for (const r of score.rows) {
  console.log(`${r.correct ? 'ok  ' : 'MISS'} ${r.command_id} ${r.speaker_id}/${r.device.padEnd(7)} ${r.intent.padEnd(13)} shown "${r.heading_shown}"${r.ambiguity ? ` ambiguity ${r.ambiguity}: ${r.ambiguity_handled ? 'asked' : 'NOT ASKED'}` : ''}`);
}
console.log(`\ncorrect before correction ${score.correct}/${score.total} | ambiguities handled ${score.ambiguities_handled}/${score.ambiguities_total} | corrected ${score.corrected} | errors ${score.errors} | speakers ${score.speakers.length} | writes ${writes ? (writes.equal ? 'none' : `${writes.differences.length} change(s)`) : 'not checked'}`);
console.log(`VOICE GATE: ${score.gate}`);
for (const reason of score.gate_reasons) console.log(`  - ${reason}`);
