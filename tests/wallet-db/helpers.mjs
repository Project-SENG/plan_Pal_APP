import { randomUUID } from 'node:crypto';
import { DEFAULT_PLAN_POLICY, PlanMeter } from '../../apps/api/src/modules/usage/plan.ts';
import { EntitlementService } from '../../apps/api/src/modules/entitlements/service.ts';
import { TestStoreAdapter } from '../../apps/api/src/modules/entitlements/test-adapter.ts';
import { TopUpService } from '../../apps/api/src/modules/wallet/service.ts';
import { signTestTopUp, signTestTopUpNotification, TestTopUpAdapter } from '../../apps/api/src/modules/wallet/test-adapter.ts';
import { createLedgerEnv } from '../budget-db/helpers.mjs';

export { owners, request, REQUEST_MICROS, roomy, subscribe, identity, consentGranted, shared } from '../budget-db/helpers.mjs';

export const SECRET = 'test-only-signing-secret-for-dc067'; // a test double's key; protects nothing
export const CATALOG = new Map([
  ['apple:planpal.topup.ai50', { unit: 'ai_job', units: 50 }], ['google:planpal.topup.ai50', { unit: 'ai_job', units: 50 }],
  ['apple:planpal.topup.voice600', { unit: 'audio_second', units: 600 }], ['google:planpal.topup.voice600', { unit: 'audio_second', units: 600 }],
]);
export const HOUR = 3_600_000;
export const iso = (ms) => new Date(ms).toISOString();

/** The budget-db environment (two replicas, one scratch database) plus a top-up service per replica and a store double per platform. */
export async function createWalletEnv() {
  const env = await createLedgerEnv();
  const adapters = { apple: new TestTopUpAdapter('apple', SECRET), google: new TestTopUpAdapter('google', SECRET) };
  const subscriptionAdapters = [new TestStoreAdapter('apple', SECRET), new TestStoreAdapter('google', SECRET)];
  const services = env.replicas.map((database) => new TopUpService(database, new PlanMeter(database, DEFAULT_PLAN_POLICY), { adapters: Object.values(adapters), catalog: CATALOG }));
  const entitlements = env.replicas.map((database) => new EntitlementService(database, { adapters: subscriptionAdapters }));
  return {
    ...env, adapters, services, entitlements,
    async reset() {
      await env.reset();
      await env.admin.query('DELETE FROM wallet_purchases; DELETE FROM wallet_events; DELETE FROM wallet_refund_notices; DELETE FROM store_account_bindings; DELETE FROM store_events;');
      for (const adapter of Object.values(adapters)) { adapter.refunds.length = 0; adapter.finished.length = 0; adapter.down = false; adapter.finishFails = false; }
    },
    /** The account's own binding token (what the app gets from GET /entitlements). */
    async binding(owner) {
      await env.admin.query('INSERT INTO user_profiles(owner_id) VALUES ($1) ON CONFLICT DO NOTHING', [owner]);
      await env.admin.query('INSERT INTO store_account_bindings(owner_id) VALUES ($1) ON CONFLICT DO NOTHING', [owner]);
      return (await env.admin.query('SELECT binding_token FROM store_account_bindings WHERE owner_id = $1', [owner])).rows[0].binding_token;
    },
  };
}

let counter = 0;
/** A signed purchase proof. `binding` is the account's token (null: made for no account). */
export const topUp = (binding, overrides = {}) => signTestTopUp(SECRET, {
  ref: `order-${++counter}-${randomUUID().slice(0, 8)}`, product: 'planpal.topup.ai50', state: 'purchased', purchasedAt: iso(Date.now() - 1000), binding, ...overrides,
});
/** The same purchase again (a repeat callback). */
export const again = (proofToken) => proofToken;
/** A signed refund notification for a purchase ref. */
export const refundNotice = (ref, overrides = {}) => signTestTopUpNotification(SECRET, { id: `evt-${++counter}-${randomUUID().slice(0, 8)}`, type: 'TOPUP_REFUND', time: iso(Date.now()), ref, ...overrides });
export const refOf = (proofToken) => JSON.parse(Buffer.from(proofToken.split('.')[0], 'base64url').toString('utf8')).ref;
