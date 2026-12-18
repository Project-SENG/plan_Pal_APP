import type { Api } from './client';
import type { Task, TaskQuery } from './types';

/** The most the API returns in one page (DC-002 `TaskQuery.limit`). */
export const PAGE_SIZE = 50;

/**
 * Reads up to `maxPages` pages of a task list by following `nextCursor` (DC-053: a person with more
 * than one page of tasks must be able to reach all of them). `more` is true when the list goes on.
 */
export async function listTaskPages(api: Pick<Api, 'listTasks'>, query: Omit<TaskQuery, 'limit' | 'cursor'>, maxPages: number): Promise<{ items: Task[]; more: boolean }> {
  const items: Task[] = [];
  let cursor: string | null = null;
  for (let page = 0; page < maxPages; page++) {
    const result = await api.listTasks({ ...query, limit: PAGE_SIZE, ...(cursor ? { cursor } : {}) });
    items.push(...result.items);
    cursor = result.nextCursor;
    if (!cursor) break;
  }
  return { items, more: cursor !== null };
}
