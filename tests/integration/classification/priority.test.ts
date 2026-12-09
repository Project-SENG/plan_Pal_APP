import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp } from '../../../apps/api/src/app.js';
import { priorityDimensions } from '../../../apps/api/src/modules/domain/tasks.js';
import type { DatabaseDependency } from '../../../apps/api/src/database.js';
import type { Classification } from '../../../apps/api/src/modules/classification/policy-service.js';
import type { Client } from '../../../apps/api/src/modules/domain/http.js';

type StoredTask = {
  id: string;
  owner_id: string;
  version: number;
  title: string;
  notes: string;
  duration_minutes: number | null;
  due_at: string | null;
  goal_id: string | null;
  consequence: string | null;
  list_id: string;
  status: 'open' | 'completed';
  created_at: string;
  updated_at: string;
  completed_at: string | null;
};

class PriorityDatabase implements DatabaseDependency {
  readonly owner = randomUUID();
  readonly #session = randomUUID();
  task: StoredTask | null = null;
  classification: Classification | null = null;
  readonly history: Array<{ owner_id: string; task_id: string; snapshot: Record<string, unknown> }> = [];
  readonly #client = { query: (sql: string, values: unknown[] = []) => this.query(sql, values) };
  readonly identity = {
    verify: async () => ({ ownerId: this.owner, sessionId: this.#session }),
  };

  async transaction<T>(run: (client: Client) => Promise<T>): Promise<T> {
    return run(this.#client as unknown as Client);
  }

  async ping() {}
  async close() {}

  async ownsResource(identity: { ownerId: string }, kind: string, id: string) {
    return kind === 'tasks' && identity.ownerId === this.owner && this.task?.id === id;
  }

  private result<Row>(rows: Row[], rowCount = rows.length) {
    return { rows, rowCount };
  }

  private taskValue() {
    if (!this.task) return null;
    return {
      ...this.task,
      classification_status: this.classification?.state ?? 'manual_required',
    };
  }

  private async query(sql: string, values: unknown[]) {
    const text = sql.replace(/\s+/g, ' ').trim();
    if (text.startsWith('INSERT INTO user_profiles')) return this.result([]);
    if (text.startsWith('SELECT version, context_version FROM user_profiles')) {
      return this.result([{ version: '1', context_version: '1' }]);
    }
    if (text.startsWith('INSERT INTO tasks')) {
      const now = new Date().toISOString();
      this.task = {
        id: randomUUID(),
        owner_id: String(values[0]),
        version: 1,
        title: String(values[1]),
        notes: String(values[2] ?? ''),
        duration_minutes: (values[3] as number | null | undefined) ?? null,
        due_at: (values[4] as string | null | undefined) ?? null,
        goal_id: (values[5] as string | null | undefined) ?? null,
        consequence: (values[6] as string | null | undefined) ?? null,
        list_id: String(values[7] ?? randomUUID()),
        status: 'open',
        created_at: now,
        updated_at: now,
        completed_at: null,
      };
      return this.result([{ id: this.task.id }]);
    }
    if (text.startsWith('INSERT INTO classifications(task_id,owner_id,context_version)')) {
      if (!this.classification) this.classification = this.emptyClassification(String(values[0]));
      return this.result([]);
    }
    if (/SELECT \*, version::text AS version FROM tasks/.test(text)) {
      if (!this.task || this.task.id !== values[1] || this.task.owner_id !== values[0]) return this.result([]);
      return this.result([{ ...this.task, version: String(this.task.version) }]);
    }
    if (/SELECT version::float8 AS version FROM tasks/.test(text)) {
      if (!this.task || this.task.id !== values[1] || this.task.owner_id !== values[0]) return this.result([]);
      return this.result([{ version: this.task.version }]);
    }
    if (text.startsWith('UPDATE tasks SET version=version+1,updated_at=now()')) {
      if (!this.task || this.task.id !== values[1] || this.task.owner_id !== values[0]) return this.result([], 0);
      this.task.version += 1;
      this.task.updated_at = new Date().toISOString();
      return this.result([], 1);
    }
    if (/SELECT important, urgent, quadrant, state, source, explanation/.test(text)) {
      if (!this.classification || this.classification.task_id !== values[1]) return this.result([]);
      return this.result([this.classification]);
    }
    if (/SELECT important, urgent, quadrant, state, important_lock, urgent_lock/.test(text)) {
      if (!this.classification || this.classification.task_id !== values[1]) return this.result([]);
      return this.result([this.classification]);
    }
    if (text.startsWith('INSERT INTO classifications AS cl')) {
      this.classification = {
        task_id: String(values[0]),
        important: values[2] as boolean | null,
        urgent: values[3] as boolean | null,
        quadrant: values[4] as Classification['quadrant'],
        state: values[5] as Classification['state'],
        source: values[6] as Classification['source'],
        explanation: String(values[7]),
        reason_codes: values[8] as string[],
        evidence_refs: JSON.parse(String(values[9])) as string[],
        evidence: values[10] === null ? null : JSON.parse(String(values[10])),
        policy_version: values[11] as string | null,
        context_version: Number(values[12]),
        model_id: values[13] as string | null,
        classified_at: values[14] as string | null,
        important_lock: Boolean(values[15]),
        urgent_lock: Boolean(values[16]),
        stale: false,
      };
      return this.result([], 1);
    }
    if (text.startsWith('INSERT INTO classification_history')) {
      this.history.push({
        owner_id: String(values[0]),
        task_id: String(values[1]),
        snapshot: JSON.parse(String(values[2])) as Record<string, unknown>,
      });
      return this.result([], 1);
    }
    if (text.startsWith('SELECT to_jsonb(c)-\'owner_id\' AS classification')) {
      if (!this.classification) return this.result([]);
      if (text.includes('AS block')) return this.result([{ classification: this.classification, block: null }]);
      return this.result([{ classification: this.classification }]);
    }
    if (text.startsWith('SELECT to_jsonb(item) AS value FROM (SELECT t.*')) {
      const value = this.taskValue();
      return this.result(value ? [{ value }] : []);
    }
    throw new Error(`Unexpected priority integration query: ${text}`);
  }

  private emptyClassification(taskId: string): Classification {
    return {
      task_id: taskId,
      important: null,
      urgent: null,
      quadrant: null,
      state: 'manual_required',
      source: null,
      explanation: '',
      reason_codes: [],
      evidence_refs: [],
      evidence: null,
      policy_version: null,
      context_version: 1,
      model_id: null,
      classified_at: null,
      important_lock: false,
      urgent_lock: false,
      stale: false,
    };
  }
}

const contexts: Array<{ database: PriorityDatabase; app: ReturnType<typeof createApp> }> = [];
function app() {
  const database = new PriorityDatabase();
  const instance = createApp({ database, identity: database.identity });
  contexts.push({ database, app: instance });
  return { database, app: instance };
}

async function request(instance: ReturnType<typeof createApp>, method: 'POST' | 'GET' | 'PATCH', path: string, body?: Record<string, unknown>) {
  return instance.inject({
    method,
    url: `/api/v1${path}`,
    headers: { authorization: 'Bearer priority-integration-test' },
    ...(body === undefined ? {} : { payload: body }),
  });
}

afterEach(async () => {
  await Promise.all(contexts.splice(0).map(async ({ app: instance }) => {
    await instance.close();
  }));
});

describe('DC-013 manual priority mapping', () => {
  it('maps each quadrant to the exact importance and urgency dimensions', () => {
    expect(priorityDimensions({ expected_version: 1, quadrant: 'Q1' })).toEqual({ important: true, urgent: true });
    expect(priorityDimensions({ expected_version: 1, quadrant: 'Q2' })).toEqual({ important: true, urgent: false });
    expect(priorityDimensions({ expected_version: 1, quadrant: 'Q3' })).toEqual({ important: false, urgent: true });
    expect(priorityDimensions({ expected_version: 1, quadrant: 'Q4' })).toEqual({ important: false, urgent: false });
  });

  it('updates, persists and reloads a manual priority, records history, and rejects stale versions', async () => {
    const { database, app: instance } = app();
    const created = await request(instance, 'POST', '/tasks', { title: 'Priority integration task' });
    expect(created.statusCode).toBe(201);
    const task = created.json();

    const moved = await request(instance, 'PATCH', `/tasks/${task.id}/priority`, {
      expected_version: task.version,
      quadrant: 'Q2',
    });
    expect(moved.statusCode).toBe(200);
    expect(moved.json()).toMatchObject({
      task_id: task.id,
      important: true,
      urgent: false,
      quadrant: 'Q2',
      state: 'classified',
      source: 'manual',
      important_lock: true,
      urgent_lock: true,
    });

    const reloaded = await request(instance, 'GET', `/tasks/${task.id}`);
    expect(reloaded.statusCode).toBe(200);
    expect(reloaded.json().classification).toMatchObject({ quadrant: 'Q2', source: 'manual' });
    expect(reloaded.json().task.version).toBe(task.version + 1);
    expect(database.history).toHaveLength(1);
    expect(database.history[0]?.snapshot.current).toMatchObject({ quadrant: 'Q2', source: 'manual' });

    const stale = await request(instance, 'PATCH', `/tasks/${task.id}/priority`, {
      expected_version: task.version,
      quadrant: 'Q4',
    });
    expect(stale.statusCode).toBe(409);
    expect((await request(instance, 'GET', `/tasks/${task.id}`)).json().classification.quadrant).toBe('Q2');
  });

  it('preserves a failed provider classification when a partial manual update remains unknown', async () => {
    const { database, app: instance } = app();
    const created = await request(instance, 'POST', '/tasks', { title: 'Failed provider task' });
    const task = created.json();
    database.classification = {
      ...database.classification!,
      state: 'failed',
      source: 'evidence_policy',
      explanation: 'Provider timed out.',
      reason_codes: ['state.failed', 'evidence.timeout'],
      policy_version: 'dc010-policy-1',
      model_id: 'test-model',
    };

    const partial = await request(instance, 'PATCH', `/tasks/${task.id}/priority`, {
      expected_version: task.version,
      important: true,
    });
    expect(partial.statusCode).toBe(200);
    expect(partial.json()).toMatchObject({
      important: true,
      urgent: null,
      quadrant: null,
      state: 'failed',
      source: 'evidence_policy',
      explanation: 'Provider timed out.',
      reason_codes: ['state.failed', 'evidence.timeout'],
      policy_version: 'dc010-policy-1',
      model_id: 'test-model',
      important_lock: true,
      urgent_lock: false,
    });
  });
});
