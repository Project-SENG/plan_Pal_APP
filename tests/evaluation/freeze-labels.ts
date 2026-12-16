/**
 * DC-025: freeze the PO/CR-approved classification labels before any holdout run.
 *
 *   node --import tsx tests/evaluation/freeze-labels.ts --po "Full name of the PO" --cr "Full name of the CR"
 *
 * Requires every case to have approved_label (set by PO and CR in cases.json) and the Section 12 shape.
 * Writes classification/labels.lock.json with the SHA-256 of the labelled content. It never overwrites an
 * existing lock: changing labels after a freeze must be a deliberate, visible act (delete the lock in a
 * reviewed commit and record why), so inconvenient holdout failures cannot be relabelled quietly.
 */
import { existsSync, writeFileSync } from 'node:fs';
import { labelHash, loadClassificationData, validateDataset, type LabelLock } from './lib/dataset.js';

const args = new Map<string, string>();
for (let i = 2; i < process.argv.length; i += 2) args.set(process.argv[i]!.replace(/^--/, ''), process.argv[i + 1] ?? '');
const po = (args.get('po') ?? '').trim();
const cr = (args.get('cr') ?? '').trim();

function stop(message: string): never { console.error(`NOT FROZEN: ${message}`); process.exit(2); }
if (!po || !cr) stop('give the approvers: --po "Name" --cr "Name".');

const { dataset, personas, lockFile } = loadClassificationData();
if (existsSync(lockFile)) stop('labels.lock.json already exists. Labels are frozen; changing them needs a reviewed commit that removes the lock and says why.');
const shape = validateDataset(dataset, personas);
if (shape.length) stop(`the dataset does not have the Section 12 shape:\n  - ${shape.join('\n  - ')}`);
const unapproved = dataset.cases.filter((c) => c.approved_label === null).map((c) => c.id);
if (unapproved.length) stop(`${unapproved.length} case(s) still have no approved_label: ${unapproved.join(', ')}`);

const lock: LabelLock = {
  dataset: dataset.dataset, version: dataset.version, sha256: labelHash(dataset, personas), case_count: dataset.cases.length,
  frozen_at: new Date().toISOString(), approved_by: [{ role: 'PO', name: po }, { role: 'CR', name: cr }],
};
writeFileSync(lockFile, JSON.stringify(lock, null, 1) + '\n');
const changed = dataset.cases.filter((c) => c.approved_label !== c.proposed_label).map((c) => `${c.id} ${c.proposed_label} -> ${c.approved_label}`);
console.log(`FROZEN: ${lock.case_count} cases, sha256 ${lock.sha256}`);
console.log(changed.length ? `PO/CR changed ${changed.length} proposed label(s):\n  ${changed.join('\n  ')}` : 'PO/CR kept every proposed label.');
console.log('Commit tests/evaluation/classification/cases.json and labels.lock.json together, before any holdout run.');
