/**
 * DC-025 classification dataset: loading, Section 12 shape checks, hashing and the label freeze.
 *
 * Labels are written as `proposed_label` (draft) and become usable for the release gate only after
 * PO and CR set `approved_label` on every case and freeze the set (freeze-labels.ts). The freeze
 * stores a SHA-256 of the labelled content; any later change to a case, persona or the reference
 * time makes the lock invalid, so labels cannot be changed after seeing holdout results.
 */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export type Label = 'Q1' | 'Q2' | 'Q3' | 'Q4' | 'clarify';
export const QUADRANTS = ['Q1', 'Q2', 'Q3', 'Q4'] as const;
export const LABELS: readonly Label[] = [...QUADRANTS, 'clarify'];

export interface PersonaItem { id: string; title: string; description: string | null }
export interface Persona { timezone: string; goals: PersonaItem[]; responsibilities: PersonaItem[] }
export interface Personas { reference_now: string; personas: Record<string, Persona> }

export interface EvalCase {
  id: string;
  split: 'dev' | 'holdout';
  kind: 'clear' | 'ambiguous';
  persona: string;
  task: { title: string; notes: string; consequence: string | null; due_local: string | null; duration_minutes: number | null };
  /** Optional free time (local "YYYY-MM-DDTHH:mm" pairs); default is weekdays 09:00-18:00. */
  availability_local?: [string, string][];
  proposed_label: Label;
  approved_label: Label | null;
  rationale: string;
}
export interface Dataset { dataset: string; version: number; reference_now: string; cases: EvalCase[] }

export interface LabelLock {
  dataset: string;
  version: number;
  sha256: string;
  case_count: number;
  frozen_at: string;
  approved_by: { role: 'PO' | 'CR'; name: string }[];
}

export const DATA_DIR = fileURLToPath(new URL('../classification/', import.meta.url));

export function loadClassificationData(dir = DATA_DIR) {
  const dataset = JSON.parse(readFileSync(path.join(dir, 'cases.json'), 'utf8')) as Dataset;
  const personas = JSON.parse(readFileSync(path.join(dir, 'personas.json'), 'utf8')) as Personas;
  const lockFile = path.join(dir, 'labels.lock.json');
  const lock = existsSync(lockFile) ? JSON.parse(readFileSync(lockFile, 'utf8')) as LabelLock : null;
  return { dataset, personas, lock, lockFile };
}

/** Section 12 shape: 60 cases; dev 4 per quadrant + 4 ambiguous; holdout 8 per quadrant + 8 ambiguous. */
export function validateDataset(dataset: Dataset, personas: Personas): string[] {
  const problems: string[] = [];
  const ids = new Set<string>();
  for (const c of dataset.cases) {
    if (ids.has(c.id)) problems.push(`duplicate id ${c.id}`);
    ids.add(c.id);
    if (!personas.personas[c.persona]) problems.push(`${c.id}: unknown persona ${c.persona}`);
    if (!LABELS.includes(c.proposed_label)) problems.push(`${c.id}: invalid proposed_label`);
    if (c.approved_label !== null && !LABELS.includes(c.approved_label)) problems.push(`${c.id}: invalid approved_label`);
    const label = c.approved_label ?? c.proposed_label;
    if ((label === 'clarify') !== (c.kind === 'ambiguous')) problems.push(`${c.id}: kind "${c.kind}" does not match label ${label}`);
    if (!c.task.title.trim()) problems.push(`${c.id}: empty title`);
  }
  const want: Record<'dev' | 'holdout', Record<Label, number>> = {
    dev: { Q1: 4, Q2: 4, Q3: 4, Q4: 4, clarify: 4 },
    holdout: { Q1: 8, Q2: 8, Q3: 8, Q4: 8, clarify: 8 },
  };
  for (const split of ['dev', 'holdout'] as const) {
    for (const label of LABELS) {
      const n = dataset.cases.filter((c) => c.split === split && (c.approved_label ?? c.proposed_label) === label).length;
      if (n !== want[split][label]) problems.push(`${split}/${label}: ${n} cases, Section 12 needs ${want[split][label]}`);
    }
  }
  if (dataset.cases.length !== 60) problems.push(`${dataset.cases.length} cases, Section 12 needs 60`);
  return problems;
}

/** Stable JSON: object keys sorted, so the hash does not depend on formatting or key order. */
export function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${canonical((value as Record<string, unknown>)[k])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

/** Hash of everything a label depends on (cases incl. approved labels, personas, reference time). */
export function labelHash(dataset: Dataset, personas: Personas): string {
  return createHash('sha256').update(canonical({ cases: dataset.cases, personas: personas.personas, reference_now: dataset.reference_now })).digest('hex');
}

/** Why the labels are not frozen (empty when the lock is valid for this exact content). */
export function lockProblems(dataset: Dataset, personas: Personas, lock: LabelLock | null): string[] {
  const problems: string[] = [];
  const unapproved = dataset.cases.filter((c) => c.approved_label === null).map((c) => c.id);
  if (unapproved.length) problems.push(`${unapproved.length} case(s) have no approved_label (PO/CR review pending)`);
  if (!lock) return [...problems, 'labels.lock.json is missing: labels were never frozen'];
  if (lock.sha256 !== labelHash(dataset, personas)) problems.push('labels.lock.json does not match the current cases/personas: something changed after the freeze');
  for (const role of ['PO', 'CR'] as const) {
    if (!lock.approved_by.some((a) => a.role === role && a.name.trim())) problems.push(`the freeze has no ${role} approver`);
  }
  return problems;
}

/** The label a run is scored against, and whether it is the approved one. */
export function expectedLabel(c: EvalCase): { label: Label; source: 'approved' | 'proposed' } {
  return c.approved_label ? { label: c.approved_label, source: 'approved' } : { label: c.proposed_label, source: 'proposed' };
}
