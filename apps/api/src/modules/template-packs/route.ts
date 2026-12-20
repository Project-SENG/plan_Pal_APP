/**
 * DC-073 routes.
 *   GET  /api/v1/template-packs            the packs this account owns (and revoked ones), the same on every device of the account
 *   POST /api/v1/template-packs/purchases  submit a pack purchase proof; the server verifies it with the store, binds it to the account,
 *                                          unlocks the pack once and tells the store it was delivered
 *   POST /api/v1/template-packs/restore    submit the proofs the device's store account holds; each is re-verified with the store
 * No route accepts a pack id, a product or a price from the caller. Refunds arrive on the store webhook (entitlements/route.ts).
 * Every answer carries AI_ALLOWANCE_NOTICE: pack ownership and the AI allowance are separate.
 */
import type { FastifyInstance } from 'fastify';
import { DomainError, invalid, validRequest, validResponse } from '../domain/http.js';
import { requireIdentity } from '../identity/boundary.js';
import { OwnerThrottle } from '../../security/limits.js';
import type { Platform } from '../entitlements/lifecycle.js';
import type { TemplatePackService } from './service.js';

const PURCHASE_LIMITS = { perMinute: 10, perDay: 200 };

export function registerTemplatePacks(app: FastifyInstance, service: TemplatePackService, now: () => number = Date.now) {
  const throttle = new OwnerThrottle(PURCHASE_LIMITS);
  const respond = (operation: string, body: unknown) => {
    if (!validResponse(operation, 200, body)) throw new Error('Invalid domain response.');
    return body;
  };
  const limited = (owner: string, reply: { header(name: string, value: string): unknown }) => {
    const taken = throttle.take(owner, now());
    if (taken.ok) return;
    void reply.header('Retry-After', String(taken.retryAfterSeconds));
    throw new DomainError(429, 'RATE_LIMITED', 'Too many purchase checks. Wait a moment and try again.');
  };

  app.get('/api/v1/template-packs', async (request, reply) => {
    const owner = requireIdentity(request).ownerId.toLowerCase();
    if (!validRequest('listTemplatePacks', { params: {}, query: request.query, body: undefined })) throw invalid();
    return reply.code(200).send(respond('listTemplatePacks', await service.list(owner)));
  });

  app.post('/api/v1/template-packs/purchases', async (request, reply) => {
    const owner = requireIdentity(request).ownerId.toLowerCase();
    if (!validRequest('submitTemplatePackPurchase', { params: {}, query: request.query, body: request.body })) throw invalid();
    limited(owner, reply);
    const proof = request.body as { platform: Platform; token: string };
    return reply.code(200).send(respond('submitTemplatePackPurchase', await service.purchase(owner, proof.platform, proof.token)));
  });

  app.post('/api/v1/template-packs/restore', async (request, reply) => {
    const owner = requireIdentity(request).ownerId.toLowerCase();
    if (!validRequest('restoreTemplatePacks', { params: {}, query: request.query, body: request.body })) throw invalid();
    limited(owner, reply);
    const { proofs } = request.body as { proofs: Array<{ platform: Platform; token: string }> };
    return reply.code(200).send(respond('restoreTemplatePacks', await service.restore(owner, proofs)));
  });
}
