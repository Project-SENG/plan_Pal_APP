// DC-061: the referral screen API through the real HTTP routes, on scratch PostgreSQL with the DC-059 and DC-060 ledgers.
// Every number the screen shows must be the server's own; nothing the client sends can change a count, a discount or a price.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../../apps/api/src/app.ts';
import { PostgresDatabase } from '../../apps/api/src/database.ts';
import { ReferralLedger } from '../../apps/api/src/modules/referral/ledger.ts';
import { ReferralRedemption } from '../../apps/api/src/modules/referral/redemption.ts';
import { readShareUrlBase, ReferralStatusReader } from '../../apps/api/src/modules/referral/status.ts';
import { ConfigurationError } from '../../apps/api/src/config.ts';
import { createEnv, PRODUCTS } from './helpers.mjs';

let env, database, app;
const sessionId = randomUUID();
const identity = { async verify(ownerId) { return { ownerId, sessionId }; } };
const shared = (db) => ({ transaction: (run) => db.transaction(run), ping: () => db.ping(), poolStats: () => db.poolStats?.(), ownsResource: (...a) => db.ownsResource(...a), deletionPending: (...a) => db.deletionPending(...a), async close() {} });

function referralApp(options = {}) {
  const ledger = new ReferralLedger(database);
  const redemption = new ReferralRedemption(database, options.signer ?? null);
  const status = new ReferralStatusReader(database, ledger, redemption, options.shareUrlBase ?? null);
  return createApp({ database: shared(database), identity, referrals: { ledger, redemption, status } });
}
const as = (owner) => ({ authorization: `Bearer ${owner}` });
const get = (server, owner, query = '') => server.inject({ method: 'GET', url: `/api/v1/referrals${query}`, headers: as(owner) });
const enter = (server, owner, code) => server.inject({ method: 'POST', url: '/api/v1/referrals/code', headers: as(owner), payload: { code } });
const redeem = (server, owner, body = {}) => server.inject({ method: 'POST', url: '/api/v1/referrals/redemptions', headers: as(owner),
  payload: { platform: 'google', product_key: 'pro_monthly', territory: 'US', idempotency_key: `req-${randomUUID()}`, ...body } });

beforeAll(async () => {
  env = await createEnv();
  database = new PostgresDatabase(env.url.href);
  await env.sql('DELETE FROM referral_offer_mappings');
  await env.seedOffers({ platform: 'google', territory: 'US' });
  app = referralApp({ shareUrlBase: 'https://planpal.example/r/' });
}, 180000);
afterAll(async () => { await app?.close(); await database?.close(); await env?.drop(); });

describe('switch', () => {
  it('without REFERRALS_ENABLED the routes do not exist', async () => {
    const off = createApp({ database: shared(database), identity });
    expect((await get(off, randomUUID())).statusCode).toBe(404);
    await off.close();
  });

  it('needs sign-in', async () => {
    expect((await app.inject({ method: 'GET', url: '/api/v1/referrals' })).statusCode).toBe(401);
  });
});

describe('status: counts agree with the server ledgers', () => {
  it('a new account gets its code and a share link, with nothing earned', async () => {
    const owner = randomUUID();
    const res = await get(app, owner);
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.code).toMatch(/^[A-HJKMNP-Z2-9]{10}$/);
    expect(body.share_url).toBe(`https://planpal.example/r/${body.code}`);
    expect(body).toMatchObject({ friends: { joined: 0, waiting: 0, qualified: 0, under_review: 0 }, rewards_redeemed: 0, discount_percent: 0, next_discount_percent: 10, qualification_days: 14, reward: 'none', campaign: 'unknown', redemption: null, used_code: false });
    expect((await get(app, owner)).json().code).toBe(body.code); // the same code every time
  });

  it('a free signup is "joined", earns nothing and is never shown as a reward', async () => {
    const r = await env.referrer();
    await env.ledgers[0].attribute(randomUUID(), r.code);
    const body = (await get(app, r.owner)).json();
    expect(body.friends).toEqual({ joined: 1, waiting: 0, qualified: 0, under_review: 0 });
    expect(body.discount_percent).toBe(0);
    expect(body.reward).toBe('none');
  });

  it('joined, waiting and qualified friends, the discount and the next step all match the ledger', async () => {
    const r = await env.creditedReferrer(2);                       // two qualified (vested)
    await env.ledgers[0].attribute(randomUUID(), r.code);          // one joined, not subscribed
    const paid = randomUUID();                                     // one subscribed, still in the qualification window
    await env.ledgers[0].attribute(paid, r.code);
    await env.ledgers[0].recordFirstPaid(paid, `store-sub-${randomUUID()}`, new Date(), new Date());
    const body = (await get(app, r.owner, '?platform=google&territory=US')).json();
    const standing = await env.ledgers[0].standing(r.owner);
    expect(body.friends.qualified).toBe(standing.qualified);
    expect(body.discount_percent).toBe(standing.discountPercent);
    expect(body.friends.waiting + body.friends.under_review).toBeGreaterThanOrEqual(1);
    expect(body.friends.waiting + body.friends.joined + body.friends.under_review).toBe(standing.pending + (await env.sql(
      "SELECT count(*)::int AS n FROM referral_attributions x JOIN referral_codes c ON c.code = x.code WHERE c.owner_id = $1 AND x.state = 'attributed'", [r.owner]))[0].n);
    expect(body).toMatchObject({ friends: { qualified: 2 }, discount_percent: 12, next_discount_percent: 14, reward: 'available', campaign: 'open' });
  });

  it('the campaign is shown as blocked where the store has no verified offers', async () => {
    const r = await env.creditedReferrer(1);
    expect((await get(app, r.owner, '?platform=apple&territory=US')).json().campaign).toBe('blocked');
    expect((await get(app, r.owner, '?platform=google&territory=GB')).json().campaign).toBe('blocked');
  });

  it('refuses query fields the contract does not know, and bad territories', async () => {
    const owner = randomUUID();
    expect((await get(app, owner, '?qualified=30')).statusCode).toBe(422);
    expect((await get(app, owner, '?platform=google&territory=usa')).statusCode).toBe(422);
  });
});

describe('typed code fallback', () => {
  it('accepts a friend code typed with spaces or dashes, once', async () => {
    const r = await env.referrer();
    const friend = randomUUID();
    const typed = `${r.code.slice(0, 4)}-${r.code.slice(4, 8)} ${r.code.slice(8)}`.toLowerCase();
    const res = await enter(app, friend, typed);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ accepted: true });
    expect((await get(app, friend)).json().used_code).toBe(true);
    expect((await get(app, r.owner)).json().friends.joined + (await get(app, r.owner)).json().friends.under_review).toBe(1);
    const again = await enter(app, friend, r.code);
    expect(again.statusCode).toBe(409);
  });

  it('refuses an unknown code, your own code, and a body with anything but the code', async () => {
    const r = await env.referrer();
    expect((await enter(app, randomUUID(), 'ZZZZZZZZZZ')).statusCode).toBe(404);
    expect((await enter(app, r.owner, r.code)).statusCode).toBe(422);
    const extra = await app.inject({ method: 'POST', url: '/api/v1/referrals/code', headers: as(randomUUID()), payload: { code: r.code, referrer_id: r.owner } });
    expect(extra.statusCode).toBe(422);
  });

  it('slows down code guessing: 5 tries a minute', async () => {
    const guesser = randomUUID();
    const codes = [];
    for (let i = 0; i < 6; i++) codes.push((await enter(app, guesser, `ZZZZZZZZ${'23456789'[i]}${'23456789'[i]}`)).statusCode);
    expect(codes.slice(0, 5).every((c) => c === 404)).toBe(true);
    expect(codes[5]).toBe(429);
  });
});

describe('redeeming: the exact store terms, once', () => {
  it('reserves the earned reward and returns the stored store price, duration and expiry; status shows the same offer', async () => {
    const r = await env.creditedReferrer(2);
    const res = await redeem(app, r.owner);
    expect(res.statusCode).toBe(200);
    const offer = res.json();
    expect(offer.outcome).toBe('reserved');
    expect(offer.authorization).toBeNull(); // Google offers need no server signature
    const regular = PRODUCTS.pro_monthly;
    expect(offer.redemption).toMatchObject({
      state: 'reserved', platform: 'google', product_key: 'pro_monthly', earned_percent: 12, effective_percent: 12,
      regular_price_minor: regular, offer_price_minor: Math.round(regular * 0.88), currency: 'USD', duration: 'P1M',
      store_product_id: 'planpal.pro_monthly', offer_ref: 'ref-pro_monthly-12',
    });
    expect(new Date(offer.redemption.expires_at).getTime()).toBeGreaterThan(Date.now());
    const status = (await get(app, r.owner, '?platform=google&territory=US')).json();
    expect(status.reward).toBe('in_progress');
    expect(status.redemption).toEqual(offer.redemption);
  });

  it('a second device gets the same reservation, never a second reward', async () => {
    const r = await env.creditedReferrer(1);
    const first = (await redeem(app, r.owner)).json();
    const second = (await redeem(app, r.owner)).json();
    expect(second.outcome).toBe('in_progress');
    expect(second.redemption.id).toBe(first.redemption.id);
    expect(await env.rows(r.owner)).toHaveLength(1);
  });

  it('after the store confirms, the reward reads as redeemed and is counted', async () => {
    const r = await env.creditedReferrer(1);
    const offer = (await redeem(app, r.owner)).json();
    await env.redeem[0].confirm(r.owner, offer.redemption.id, { storeEventId: `evt-${randomUUID()}`, offerRef: offer.redemption.offer_ref });
    const status = (await get(app, r.owner)).json();
    expect(status).toMatchObject({ reward: 'redeemed', rewards_redeemed: 1 });
    expect(status.redemption.state).toBe('consumed');
    expect((await redeem(app, r.owner)).json().outcome).toBe('already_redeemed');
  });

  it('refuses without a reward, for annual plans, where the campaign is blocked, and with client-sent prices', async () => {
    expect((await redeem(app, randomUUID())).statusCode).toBe(409);
    const r = await env.creditedReferrer(1);
    expect((await redeem(app, r.owner, { product_key: 'pro_annual' })).statusCode).toBe(422);
    const blocked = await redeem(app, r.owner, { territory: 'GB' });
    expect(blocked.statusCode).toBe(409);
    expect(blocked.json().error.message).toBe('Referral rewards are not available in this store yet.');
    expect((await redeem(app, r.owner, { offer_price_minor: 1 })).statusCode).toBe(422);
    expect((await redeem(app, r.owner, { idempotency_key: 'short' })).statusCode).toBe(422);
    expect(await env.rows(r.owner)).toHaveLength(0);
  });
});

describe('configuration', () => {
  it('share links must be https without query, fragment or credentials', () => {
    expect(readShareUrlBase({})).toBeNull();
    expect(readShareUrlBase({ REFERRAL_SHARE_URL_BASE: 'https://planpal.example/r' })).toBe('https://planpal.example/r/');
    for (const bad of ['http://planpal.example/r/', 'https://planpal.example/r/?x=1', 'https://u:p@planpal.example/r/', 'not a url']) {
      expect(() => readShareUrlBase({ REFERRAL_SHARE_URL_BASE: bad })).toThrow(ConfigurationError);
    }
  });
});
