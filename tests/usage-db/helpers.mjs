import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { PostgresDatabase } from '../../apps/api/src/database.ts';
import { DEFAULT_POOL_CONFIG } from '../../apps/api/src/data/pool-config.ts';
import { DEFAULT_USAGE_LIMITS, UsageGovernor } from '../../apps/api/src/modules/usage/governor.ts';
import { createScratchDatabase, dropScratchDatabase, migrate } from '../../scripts/db/dc046-lib.mjs';

export const sessionId = randomUUID();

/** Same defaults as production, with overrides merged one level deep. */
export function limits(patch = {}) {
  const d = DEFAULT_USAGE_LIMITS;
  return {
    owner: { ...d.owner, ...patch.owner },
    global: { ...d.global, ...patch.global },
    spike: { ...d.spike, ...patch.spike },
    spendAlertMicrosPerDay: patch.spendAlertMicrosPerDay ?? d.spendAlertMicrosPerDay,
  };
}

/**
 * One scratch database, migrated with every repository migration, and TWO independent connection pools
 * on it. Each pool stands in for one API replica: they share nothing except PostgreSQL.
 */
export async function createReplicas() {
  const scratch = await createScratchDatabase('planpal_dc046');
  migrate(scratch.url);
  const replicas = [new PostgresDatabase(scratch.url.href, { ...DEFAULT_POOL_CONFIG, connectionTimeoutMs: 10000 }), new PostgresDatabase(scratch.url.href, { ...DEFAULT_POOL_CONFIG, connectionTimeoutMs: 10000 })];
  const admin = new pg.Pool({ connectionString: scratch.url.href, max: 2 });
  return {
    replicas, url: scratch.url, admin,
    sql: async (text, params) => (await admin.query(text, params)).rows,
    governors: (patch, options) => replicas.map((database) => new UsageGovernor(database, limits(patch), options)),
    async reset() {
      await admin.query('DELETE FROM usage_events; DELETE FROM usage_quota_owner; DELETE FROM usage_quota_global;');
      await admin.query("UPDATE provider_protection SET tripped_until='-infinity', trip_count=0, last_reason=NULL, last_tripped_at=NULL");
    },
    async drop() {
      await Promise.all(replicas.map((database) => database.close()));
      await admin.end();
      await dropScratchDatabase(scratch.name);
    },
  };
}

export const reservation = (owner, patch = {}) => ({ owner, feature: 'command', model: 'test-model', inputTokens: 100, outputTokens: 50, ...patch });

export const identity = { async verify(ownerId) { return { ownerId, sessionId }; } };
export const consentGranted = { async allowsAiSharing() { return true; } };

/** Same layout as apps/web/src/features/voice/audio.ts encodeWav: 16 kHz, mono, 16-bit PCM. */
export function wav(seconds) {
  const rate = 16000, dataBytes = Math.round(seconds * rate) * 2;
  const bytes = new Uint8Array(44 + dataBytes);
  const view = new DataView(bytes.buffer);
  const text = (at, value) => [...value].forEach((c, i) => { bytes[at + i] = c.charCodeAt(0); });
  text(0, 'RIFF'); view.setUint32(4, 36 + dataBytes, true); text(8, 'WAVE');
  text(12, 'fmt '); view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true);
  view.setUint32(24, rate, true); view.setUint32(28, rate * 2, true); view.setUint16(32, 2, true); view.setUint16(34, 16, true);
  text(36, 'data'); view.setUint32(40, dataBytes, true);
  for (let i = 44; i < bytes.length; i += 2) bytes[i] = 7;
  return bytes;
}

export async function multipartAudio(bytes) {
  const form = new FormData();
  form.append('audio', new Blob([bytes], { type: 'audio/wav' }), 'speech.wav');
  const request = new Request('http://local/x', { method: 'POST', body: form });
  return { payload: Buffer.from(await request.arrayBuffer()), headers: { 'content-type': request.headers.get('content-type') } };
}

/** An app closes its database when it closes; tests share the pools, so the app gets a view that cannot be closed. */
export const shared = database => ({ transaction: run => database.transaction(run), ping: () => database.ping(), poolStats: () => database.poolStats?.(), async close() {} });
