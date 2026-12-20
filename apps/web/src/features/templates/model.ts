// DC-072: pure helpers for the template gallery, preview and import messages.
import { ApiError } from '../identity/session';

export type Category = 'study' | 'exam' | 'work';
export type TemplateSummary = {
  id: string; slug: string; version: number; title: string; summary: string; category: Category; access: 'free' | 'paid';
  locked: boolean; task_count: number; list_name: string; last_imported_at: string | null;
};
export type PlannedTask = { key: string; title: string; notes: string; duration_minutes: number | null; due_at: string | null };
export type TemplatePreview = {
  template_id: string; version: number; title: string; start_date: string; timezone: string; list_name: string; locked: boolean; tasks: PlannedTask[];
};
export type TemplateImport = {
  id: string; template_id: string; slug: string; version: number; title: string; start_date: string;
  list_id: string | null; list_created: boolean; task_ids: string[]; created_at: string; undone_at: string | null;
};
export type TemplateUndo = { import: TemplateImport; removed: number; kept: number };

export const CATEGORY_TABS: readonly { value: Category | 'all'; label: string }[] = [
  { value: 'all', label: 'All' }, { value: 'study', label: 'Study' }, { value: 'exam', label: 'Exam' }, { value: 'work', label: 'Work' },
];
export const CATEGORY_LABELS: Record<Category, string> = { study: 'Study', exam: 'Exam', work: 'Work' };
/** TPL-03: how long the Undo button stays after an import. */
export const UNDO_MS = 8000;

/** Category tab plus a case-insensitive search over title and summary (TPL-01, TPL-04). */
export function filterTemplates(items: readonly TemplateSummary[], category: Category | 'all', search: string): TemplateSummary[] {
  const words = search.trim().toLocaleLowerCase().split(/\s+/).filter(Boolean);
  return items.filter((item) => (category === 'all' || item.category === category)
    && words.every((word) => `${item.title} ${item.summary}`.toLocaleLowerCase().includes(word)));
}

export const newImportKey = () => `template-${crypto.randomUUID()}`;

export function durationLabel(minutes: number | null): string | null {
  if (minutes === null) return null;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return hours ? (rest ? `${hours} h ${rest} min` : `${hours} h`) : `${rest} min`;
}

export function taskCountLabel(count: number): string {
  return count === 1 ? '1 task' : `${count} tasks`;
}

export function undoMessage(result: TemplateUndo): string {
  const removed = `Removed ${taskCountLabel(result.removed)}.`;
  if (!result.kept) return removed;
  return `${removed} ${result.kept === 1 ? '1 task was' : `${result.kept} tasks were`} kept because you already changed ${result.kept === 1 ? 'it' : 'them'}.`;
}

export type ImportProblem = { kind: 'repeat'; message: string } | { kind: 'error'; message: string };

/** Maps an import or preview failure to words the person can act on. Nothing was created when this is shown. */
export function importProblem(error: unknown): ImportProblem {
  if (!(error instanceof ApiError)) return { kind: 'error', message: 'We could not reach the server. Nothing was added. Try again.' };
  switch (error.code) {
    case 'TEMPLATE_ALREADY_IMPORTED':
      return { kind: 'repeat', message: 'You already added this template. Adding it again creates a second, separate set of tasks.' };
    case 'QUOTA_EXHAUSTED':
      return { kind: 'error', message: 'This template is part of paid plans. Nothing was added.' };
    case 'TEMPLATE_PACK_NOT_OWNED':
      return { kind: 'error', message: 'This template pack is not unlocked on this account. Nothing was added.' };
    case 'NOT_FOUND':
      return { kind: 'error', message: 'This template or list is no longer available. Nothing was added.' };
    case 'VALIDATION_ERROR':
      return { kind: 'error', message: `${error.detail ?? 'Check the start date and list.'} Nothing was added.` };
    default:
      return { kind: 'error', message: 'Something went wrong. Nothing was added. Try again.' };
  }
}
