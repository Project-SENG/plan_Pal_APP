import type { ScheduleBlock, Task } from '../api/types';

/** The least a list needs to be readable offline. Notes, goals and priorities are never saved. */
const MAX_ITEMS = 30;

export type SavedFormat<T> = Readonly<{ name: 'today' | 'tasks'; pack(data: T): unknown; unpack(data: unknown, savedAt: number): T | null }>;

export type TaskRow = Pick<Task, 'id' | 'title' | 'duration_minutes' | 'due_at' | 'classification_status'>;
export type TaskRows = { items: TaskRow[]; /** More open tasks exist than are listed here. */ more: boolean };
export type TodayBlock = Pick<ScheduleBlock, 'id' | 'task_id' | 'start_at' | 'end_at'>;
export type TodayData = { blocks: TodayBlock[]; titles: Record<string, string> };

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null;

const row = ({ id, title, duration_minutes, due_at, classification_status }: TaskRow): TaskRow => ({ id, title, duration_minutes, due_at, classification_status });

export const savedTasks: SavedFormat<TaskRows> = {
  name: 'tasks',
  pack: (data) => ({ items: data.items.slice(0, MAX_ITEMS).map(row), more: data.more || data.items.length > MAX_ITEMS }),
  unpack(data) {
    if (!isRecord(data) || !Array.isArray(data['items'])) return null;
    if (!data['items'].every((item) => isRecord(item) && typeof item['id'] === 'string' && typeof item['title'] === 'string')) return null;
    return { items: data['items'] as TaskRow[], more: data['more'] === true };
  },
};

const day = (time: number) => new Date(time).toDateString();

export const savedToday: SavedFormat<TodayData> = {
  name: 'today',
  pack(data) {
    const blocks = data.blocks.slice(0, MAX_ITEMS).map(({ id, task_id, start_at, end_at }) => ({ id, task_id, start_at, end_at }));
    return { blocks, titles: Object.fromEntries(blocks.flatMap(({ task_id }) => (data.titles[task_id] ? [[task_id, data.titles[task_id]]] : []))) };
  },
  unpack(data, savedAt) {
    // Yesterday's plan must not appear under "Today".
    if (day(savedAt) !== day(Date.now())) return null;
    if (!isRecord(data) || !Array.isArray(data['blocks']) || !isRecord(data['titles'])) return null;
    if (!data['blocks'].every((item) => isRecord(item) && typeof item['id'] === 'string' && typeof item['start_at'] === 'string' && typeof item['end_at'] === 'string')) return null;
    return { blocks: data['blocks'] as TodayBlock[], titles: data['titles'] as Record<string, string> };
  },
};
