import { UnexpectedResponseError } from './errors';
import type {
  AvailabilityInput,
  AvailabilityWindow,
  Classification,
  CommandDraft,
  CommandPatchFields,
  CommandResult,
  PlanProposal,
  PlanRequest,
  Quadrant,
  ScheduleBlock,
  SchedulePage,
  ScheduleRange,
  Task,
  TaskDetail,
  TaskInput,
  TaskPage,
  TaskPatchFields,
  TaskQuery,
} from './types';

/** `AccountSession.request`: attaches the bearer token and signs out on 401. */
export type Requester = (path: string, init?: RequestInit) => Promise<unknown>;

const BASE = '/api/v1';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function queryString(params: Record<string, string | number | undefined>): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== '') search.set(key, String(value));
  }
  const text = search.toString();
  return text ? `?${text}` : '';
}

function expectTask(value: unknown): Task {
  if (!isRecord(value) || typeof value['id'] !== 'string' || typeof value['title'] !== 'string' || typeof value['version'] !== 'number') {
    throw new UnexpectedResponseError();
  }
  return value as unknown as Task;
}

function expectClassification(value: unknown): Classification {
  if (!isRecord(value) || typeof value['task_id'] !== 'string' || typeof value['state'] !== 'string') throw new UnexpectedResponseError();
  return value as unknown as Classification;
}

function expectDraft(value: unknown): CommandDraft {
  if (!isRecord(value) || typeof value['id'] !== 'string' || typeof value['version'] !== 'number') throw new UnexpectedResponseError();
  return {
    id: value['id'],
    version: value['version'],
    intent: typeof value['intent'] === 'string' ? (value['intent'] as CommandDraft['intent']) : null,
    payload: isRecord(value['payload']) ? (value['payload'] as Record<string, unknown>) : null,
    candidates: Array.isArray(value['candidates']) ? (value['candidates'] as CommandDraft['candidates']) : [],
    clarification_questions: Array.isArray(value['clarification_questions']) ? (value['clarification_questions'] as CommandDraft['clarification_questions']) : [],
    expires_at: typeof value['expires_at'] === 'string' ? value['expires_at'] : '',
  };
}

function expectWindow(value: unknown): AvailabilityWindow {
  if (
    !isRecord(value) ||
    typeof value['id'] !== 'string' ||
    typeof value['version'] !== 'number' ||
    typeof value['start_at'] !== 'string' ||
    typeof value['end_at'] !== 'string'
  ) {
    throw new UnexpectedResponseError();
  }
  return value as unknown as AvailabilityWindow;
}

/** Typed calls to the shared API. Every response is shape-checked so a wrong answer never reaches a screen. */
export function createApi(request: Requester) {
  const read = (path: string) => request(`${BASE}${path}`, { method: 'GET', headers: { Accept: 'application/json' } });
  const send = (method: string, path: string, body: unknown) =>
    request(`${BASE}${path}`, {
      method,
      headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });

  return {
    async listTasks(query: TaskQuery = {}): Promise<TaskPage> {
      const data = await read(`/tasks${queryString({ ...query })}`);
      if (!isRecord(data) || !Array.isArray(data['items'])) throw new UnexpectedResponseError();
      const next = data['nextCursor'];
      return { items: data['items'].map(expectTask), nextCursor: typeof next === 'string' ? next : null };
    },

    async getTask(id: string): Promise<TaskDetail> {
      const data = await read(`/tasks/${encodeURIComponent(id)}`);
      if (!isRecord(data)) throw new UnexpectedResponseError();
      const block = data['block'];
      return {
        task: expectTask(data['task']),
        classification: expectClassification(data['classification']),
        block: isRecord(block) ? (block as unknown as TaskDetail['block']) : null,
      };
    },

    /** The key makes a retry safe: the same key never adds a second task. */
    async createTask(input: TaskInput, idempotencyKey: string): Promise<Task> {
      return expectTask(await send('POST', '/tasks', { ...input, idempotency_key: idempotencyKey }));
    },

    async patchTask(id: string, expectedVersion: number, fields: TaskPatchFields): Promise<Task> {
      return expectTask(await send('PATCH', `/tasks/${encodeURIComponent(id)}`, { expected_version: expectedVersion, ...fields }));
    },

    async setPriority(id: string, expectedVersion: number, quadrant: Quadrant): Promise<Classification> {
      return expectClassification(await send('PATCH', `/tasks/${encodeURIComponent(id)}/priority`, { expected_version: expectedVersion, quadrant }));
    },

    async listSchedule(range: ScheduleRange): Promise<SchedulePage> {
      const data = await read(`/schedule${queryString({ from: range.from, to: range.to })}`);
      if (!isRecord(data) || !Array.isArray(data['items'])) throw new UnexpectedResponseError();
      const version = data['schedule_version'];
      return { items: data['items'] as ScheduleBlock[], schedule_version: typeof version === 'number' ? version : 0 };
    },

    /** Builds a proposal. Nothing is saved until applyPlan. */
    async proposePlan(request: PlanRequest): Promise<PlanProposal> {
      const data = await send('POST', '/plans', { ...request, replan_task_ids: [] });
      if (!isRecord(data) || typeof data['id'] !== 'string' || !Array.isArray(data['placements'])) throw new UnexpectedResponseError();
      return {
        id: data['id'],
        version: typeof data['version'] === 'number' ? data['version'] : 1,
        placements: data['placements'] as PlanProposal['placements'],
        unplaced: Array.isArray(data['unplaced']) ? (data['unplaced'] as PlanProposal['unplaced']) : [],
        warnings: Array.isArray(data['warnings']) ? (data['warnings'] as string[]) : [],
        expires_at: typeof data['expires_at'] === 'string' ? data['expires_at'] : '',
      };
    },

    /** Saves the chosen placements. The key makes a retry safe: the same key never applies twice. */
    async applyPlan(proposal: PlanProposal, selectedPlacementIds: string[], idempotencyKey: string): Promise<void> {
      await send('POST', `/plans/${encodeURIComponent(proposal.id)}/apply`, {
        expected_version: proposal.version,
        selected_placement_ids: selectedPlacementIds,
        idempotency_key: idempotencyKey,
      });
    },

    async interpretCommand(text: string, timezoneHint: string): Promise<CommandDraft> {
      return expectDraft(await send('POST', '/commands/interpret', { text, timezone_hint: timezoneHint }));
    },

    async patchCommand(draft: CommandDraft, fields: CommandPatchFields): Promise<CommandDraft> {
      return expectDraft(await send('PATCH', `/commands/${encodeURIComponent(draft.id)}`, { expected_version: draft.version, ...fields }));
    },

    /** Runs the confirmed command. The key makes a retry safe: the same key never runs twice. */
    async confirmCommand(draft: CommandDraft, idempotencyKey: string): Promise<CommandResult> {
      const data = await send('POST', `/commands/${encodeURIComponent(draft.id)}/confirm`, {
        expected_version: draft.version,
        idempotency_key: idempotencyKey,
      });
      if (!isRecord(data) || typeof data['kind'] !== 'string') throw new UnexpectedResponseError();
      return data as unknown as CommandResult;
    },

    /** Windows that overlap [from, to), both UTC instants. */
    async listAvailability(range: ScheduleRange): Promise<AvailabilityWindow[]> {
      const data = await read(`/availability${queryString({ from: range.from, to: range.to })}`);
      if (!isRecord(data) || !Array.isArray(data['items'])) throw new UnexpectedResponseError();
      return data['items'].map(expectWindow);
    },

    /** The contract has no idempotency key here. A repeat of the same window is refused with TIME_CONFLICT, never doubled. */
    async createAvailability(input: AvailabilityInput): Promise<AvailabilityWindow> {
      return expectWindow(await send('POST', '/availability', { start_at: input.start_at, end_at: input.end_at }));
    },

    async deleteAvailability(id: string, expectedVersion: number): Promise<void> {
      await request(`${BASE}/availability/${encodeURIComponent(id)}${queryString({ expected_version: expectedVersion })}`, {
        method: 'DELETE',
        headers: { Accept: 'application/json' },
      });
    },

    /** The profile time zone (IANA name). Times on the availability screen are shown and entered in it. */
    async getTimezone(): Promise<string> {
      const data = await read('/me');
      if (!isRecord(data) || typeof data['timezone'] !== 'string') throw new UnexpectedResponseError();
      return data['timezone'];
    },

    async deleteTask(id: string, expectedVersion: number): Promise<void> {
      await request(`${BASE}/tasks/${encodeURIComponent(id)}${queryString({ expected_version: expectedVersion })}`, {
        method: 'DELETE',
        headers: { Accept: 'application/json' },
      });
    },
  };
}

export type Api = ReturnType<typeof createApi>;
