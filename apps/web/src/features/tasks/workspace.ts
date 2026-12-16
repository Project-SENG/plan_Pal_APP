import { isClarification, type MatrixTaskDetail } from '../matrix/model';
import { addDays, localDate, startOfLocalDay } from '../planner/time';
import { MINUTE, type Block } from '../planner/model';
import type { Task } from './model';

export type Entry = Omit<MatrixTaskDetail, 'block'> & { block: Block | null };
type Page = { items: Pick<Task, 'id'>[]; nextCursor: string | null };

export async function loadWorkspace(request: (path: string) => Promise<unknown>, filters: string) {
  const params = new URLSearchParams(filters);
  params.set('limit', '50');
  const seen = new Set<string>();
  const cursors = new Set<string>();
  const entries: Entry[] = [];
  // Only task detail exposes blocks outside the planner's 31-day range.
  for (;;) {
    const page = await request('/api/v1/tasks?' + params) as Page;
    const ids = page.items.map(item => item.id).filter(id => {
      if (seen.has(id)) return false;
      seen.add(id);
      return true;
    });
    for (let i = 0; i < ids.length; i += 6) {
      entries.push(...await Promise.all(ids.slice(i, i + 6).map(id => request('/api/v1/tasks/' + id) as Promise<Entry>)));
    }
    if (!page.nextCursor) return entries;
    if (cursors.has(page.nextCursor)) throw new Error('Repeated task cursor');
    cursors.add(page.nextCursor);
    params.set('cursor', page.nextCursor);
  }
}

export function overdue(task: Pick<Task, 'status' | 'due_at'>, now: number) {
  return task.status === 'open' && !!task.due_at && Date.parse(task.due_at) < now;
}

export function summarize(entries: Entry[], timezone: string, now: number) {
  const date = localDate(now, timezone);
  const from = Date.parse(startOfLocalDay(date, timezone));
  const to = Date.parse(startOfLocalDay(addDays(date, 1), timezone));
  const scheduled: Entry[] = [];
  const important: Entry[] = [];
  const clarification: Entry[] = [];
  let minutes = 0;
  for (const entry of entries) {
    const { block, classification } = entry;
    if (isClarification(entry)) clarification.push(entry);
    if (!block) {
      if (classification.important) important.push(entry);
      continue;
    }
    const overlap = Math.min(to, Date.parse(block.end_at)) - Math.max(from, Date.parse(block.start_at));
    if (overlap > 0) {
      scheduled.push(entry);
      minutes += overlap / MINUTE;
    }
  }
  scheduled.sort((a, b) => Date.parse(a.block!.start_at) - Date.parse(b.block!.start_at));
  return { date, scheduled, important, clarification, minutes: Math.round(minutes) };
}
