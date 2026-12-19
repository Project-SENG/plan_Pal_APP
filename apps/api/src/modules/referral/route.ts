/**
 * DC-061 routes (registered only when REFERRALS_ENABLED=true).
 *   GET  /api/v1/referrals              the account's code, share link, friend counts, reward state and any open offer
 *   POST /api/v1/referrals/code         a new account types a friend's code (the fallback when no link was used)
 *   POST /api/v1/referrals/redemptions  reserve the earned reward for one store offer; returns the exact store terms
 *
 * No route accepts a count, a discount, a price, a subscriber state or another account's id. Credit (DC-059) is moved
 * only by verified store events; a reservation (DC-060) only by the ledger's own rules. Nothing reads the contacts list:
 * sharing is the phone's own share sheet with a code or link.
 */
import type { FastifyInstance } from 'fastify';
import { DomainError, invalid, validRequest, validResponse } from '../domain/http.js';
import { requireIdentity } from '../identity/boundary.js';
import { OwnerThrottle } from '../../security/limits.js';
import type { ReferralLedger } from './ledger.js';
import type { Platform, ReferralRedemption } from './redemption.js';
import { redemptionView, type ReferralStatusReader } from './status.js';

export type ReferralOptions = Readonly<{ ledger: ReferralLedger; redemption: ReferralRedemption; status: ReferralStatusReader }>;

/** Code guessing is the abuse to slow down: a few tries a minute, a handful a day. */
const CODE_LIMITS = { perMinute: 5, perDay: 20 };
const REDEEM_LIMITS = { perMinute: 10, perDay: 50 };

export function registerReferrals(app: FastifyInstance, options: ReferralOptions, now: () => number = Date.now) {
  const codeThrottle = new OwnerThrottle(CODE_LIMITS);
  const redeemThrottle = new OwnerThrottle(REDEEM_LIMITS);
  const respond = (operation: string, body: unknown) => {
    if (!validResponse(operation, 200, body)) throw new Error('Invalid domain response.');
    return body;
  };
  const limited = (throttle: OwnerThrottle, owner: string, reply: { header(name: string, value: string): unknown }, message: string) => {
    const taken = throttle.take(owner, now());
    if (taken.ok) return;
    void reply.header('Retry-After', String(taken.retryAfterSeconds));
    throw new DomainError(429, 'RATE_LIMITED', message);
  };

  app.get('/api/v1/referrals', async (request, reply) => {
    const owner = requireIdentity(request).ownerId.toLowerCase();
    if (!validRequest('getReferralStatus', { params: {}, query: request.query, body: undefined })) throw invalid();
    const query = request.query as { platform?: Platform; territory?: string };
    return reply.code(200).send(respond('getReferralStatus', await options.status.read(owner, query)));
  });

  app.post('/api/v1/referrals/code', async (request, reply) => {
    const owner = requireIdentity(request).ownerId.toLowerCase();
    if (!validRequest('enterReferralCode', { params: {}, query: request.query, body: request.body })) throw invalid();
    limited(codeThrottle, owner, reply, 'Too many codes tried. Wait a while and try again.');
    // 'attributed' and 'held' answer the same: a held code is reviewed by a person, and the friend is not told.
    await options.ledger.attribute(owner, (request.body as { code: string }).code);
    return reply.code(200).send(respond('enterReferralCode', { accepted: true }));
  });

  app.post('/api/v1/referrals/redemptions', async (request, reply) => {
    const owner = requireIdentity(request).ownerId.toLowerCase();
    if (!validRequest('redeemReferralReward', { params: {}, query: request.query, body: request.body })) throw invalid();
    limited(redeemThrottle, owner, reply, 'Too many attempts. Wait a moment and try again.');
    const body = request.body as { platform: Platform; product_key: string; territory: string; idempotency_key: string };
    const offer = await options.redemption.reserveForAccount(owner, {
      idempotencyKey: body.idempotency_key, platform: body.platform, productKey: body.product_key, territory: body.territory,
    });
    const outcome = offer.outcome === 'key_reused' ? 'in_progress' : offer.outcome; // key_reused is raised by reserve; never reached
    return reply.code(200).send(respond('redeemReferralReward', {
      outcome,
      redemption: redemptionView(offer.redemption),
      authorization: offer.authorization
        ? { key_id: offer.authorization.keyId, signature: offer.authorization.signature, issued_at: offer.authorization.issuedAt.toISOString() }
        : null,
    }));
  });
}
