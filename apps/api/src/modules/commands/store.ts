/**
 * DC-021 database access. Interpretation reads the owner's tasks, blocks and
 * profile, and inserts one command_drafts row. It never writes tasks, blocks,
 * plans or execution records.
 */
import type pg from 'pg';
import type { OwnedTask } from './resolve.js';
import type { DraftCore } from './resolve.js';

const MAX_TASKS = 2000;
const iso = (value: Date | string | null) => (value === null ? null : new Date(value).toISOString());

export interface CommandContextRow { timezone: string; scheduleVersion: number; tasks: OwnedTask[] }

/** One consistent snapshot of what the command may refer to. */
export async function loadCommandContext(client: pg.PoolClient, owner: string): Promise<CommandContextRow> {
  await client.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY');
  const profile = await client.query<{ timezone: string; schedule_version: string }>(
    'SELECT timezone, schedule_version FROM user_profiles WHERE owner_id=$1', [owner]);
  const tasks = await client.query<{
    id: string; version: string; title: string; status: 'open' | 'completed'; duration_minutes: number | null; due_at: Date | null;
    block_id: string | null; block_version: string | null; start_at: Date | null; end_at: Date | null;
  }>(
    `SELECT t.id, t.version, t.title, t.status, t.duration_minutes, t.due_at,
            b.id AS block_id, b.version AS block_version, b.start_at, b.end_at
       FROM tasks t LEFT JOIN schedule_blocks b ON b.owner_id = t.owner_id AND b.task_id = t.id
      WHERE t.owner_id = $1
      ORDER BY t.created_at DESC, t.id
      LIMIT ${MAX_TASKS}`, [owner]);
  return {
    timezone: profile.rows[0]?.timezone ?? 'UTC',
    scheduleVersion: Number(profile.rows[0]?.schedule_version ?? 1),
    tasks: tasks.rows.map((row) => ({
      id: row.id, version: Number(row.version), title: row.title, status: row.status,
      duration_minutes: row.duration_minutes, due_at: iso(row.due_at),
      block: row.block_id ? { id: row.block_id, version: Number(row.block_version), start_at: iso(row.start_at)!, end_at: iso(row.end_at)! } : null,
    })),
  };
}

export interface StoredDraft {
  id: string; owner_id: string; version: number; intent: DraftCore['intent']; payload: DraftCore['payload'];
  candidates: DraftCore['candidates']; clarification_questions: DraftCore['clarification_questions']; expires_at: string;
}

/** Insert the draft (10-minute TTL from the DC-002 column default). The profile row is created if missing, as other routes do. */
export async function insertDraft(client: pg.PoolClient, owner: string, core: DraftCore): Promise<StoredDraft> {
  await client.query('INSERT INTO user_profiles(owner_id) VALUES ($1) ON CONFLICT DO NOTHING', [owner]);
  const { rows } = await client.query<{ id: string; owner_id: string; version: string; intent: DraftCore['intent']; payload: DraftCore['payload'];
    candidates: DraftCore['candidates']; clarification_questions: DraftCore['clarification_questions']; expires_at: Date }>(
    `INSERT INTO command_drafts (owner_id, intent, payload, candidates, clarification_questions)
     VALUES ($1, $2, $3::jsonb, $4::jsonb, $5::jsonb)
     RETURNING id, owner_id, version, intent, payload, candidates, clarification_questions, expires_at`,
    [owner, core.intent, core.payload === null ? null : JSON.stringify(core.payload), JSON.stringify(core.candidates), JSON.stringify(core.clarification_questions)]);
  const row = rows[0]!;
  return { ...row, version: Number(row.version), expires_at: new Date(row.expires_at).toISOString() };
}
