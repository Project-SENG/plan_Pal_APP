/**
 * DC-068 routes without a database: GET /api/v1/usage and GET /api/v1/wallet/packs.
 * The meter and the top-up service are fakes; these tests check sign-in, the response shape and the account they read for.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { createApp } from '../../apps/api/src/app.js';
import type { DatabaseDependency } from '../../apps/api/src/database.js';
import type { PlanMeter } from '../../apps/api/src/modules/usage/plan.js';
import type { TopUpService } from '../../apps/api/src/modules/wallet/service.js';

const PAID = '11111111-1111-4111-8111-111111111111';
const identity = { async verify(token: string) {
  if (token === 'paid') return { ownerId: PAID, sessionId: 's' };
  throw new Error('bad');
} };
const database: DatabaseDependency = { async ping() {}, async close() {}, async transaction() { throw new Error('the database must not be reached'); } };

const seenOwners: string[] = [];
const meter = {
  async summary(owner: string) {
    seenOwners.push(owner);
    return {
      tier: 'pro',
      periodStart: new Date('2026-05-01T00:00:00.000Z'),
      periodEnd: new Date('2026-06-01T00:00:00.000Z'),
      units: {
        ai_job: { allowance: 300, used: 12, wallet: 50 },
        audio_second: { allowance: 3600, used: 0, wallet: 600 },
      },
    };
  },
} as unknown as PlanMeter;
const wallet = {
  packs: () => [{ platform: 'google', product_id: 'planpal.topup.ai50', unit: 'ai_job', units: 50 }],
} as unknown as TopUpService;

const apps: Array<{ close(): Promise<unknown> }> = [];
afterEach(async () => { while (apps.length) await apps.pop()!.close(); seenOwners.length = 0; });
const build = () => { const app = createApp({ database, identity, usage: meter, wallet }); apps.push(app); return app; };
const get = (app: ReturnType<typeof build>, url: string, token: string | null) =>
  app.inject({ method: 'GET', url, headers: token ? { authorization: `Bearer ${token}` } : {} });

describe('GET /api/v1/usage', () => {
  it('requires sign-in (401)', async () => {
    expect((await get(build(), '/api/v1/usage', null)).statusCode).toBe(401);
  });
  it('returns the plan allowance and bought units per unit, for the signed-in account only', async () => {
    const response = await get(build(), '/api/v1/usage', 'paid');
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      tier: 'pro',
      period_start: '2026-05-01T00:00:00.000Z',
      period_end: '2026-06-01T00:00:00.000Z',
      units: {
        ai_job: { allowance: 300, used: 12, wallet: 50 },
        audio_second: { allowance: 3600, used: 0, wallet: 600 },
      },
    });
    expect(seenOwners).toEqual([PAID]);
  });
});

describe('GET /api/v1/wallet/packs', () => {
  it('requires sign-in (401)', async () => {
    expect((await get(build(), '/api/v1/wallet/packs', null)).statusCode).toBe(401);
  });
  it('lists the catalogue packs', async () => {
    const response = await get(build(), '/api/v1/wallet/packs', 'paid');
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      items: [{ platform: 'google', product_id: 'planpal.topup.ai50', unit: 'ai_job', units: 50 }],
    });
  });
});
