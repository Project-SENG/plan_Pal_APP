/**
 * DC-067 routes.
 *   GET  /api/v1/wallet             the account's bought-unit balance and its latest ledger entries
 *   POST /api/v1/wallet/purchases   submit a top-up purchase proof; the server verifies it with the store, binds it to the account,
 *                                   grants its catalog units once and tells the store it was delivered
 * No route accepts a number of units, a product or a price from the caller. Refunds arrive on the store webhook (entitlements/route.ts).
 */
import type { FastifyInstance } from 'fastify';
import { DomainError, invalid, validRequest, validResponse } from '../domain/http.js';
import { requireIdentity } from '../identity/boundary.js';
import { OwnerThrottle } from '../../security/limits.js';
import type { Platform } from '../entitlements/lifecycle.js';
import type { TopUpService } from './service.js';

const PURCHASE_LIMITS = { perMinute: 10, perDay: 200 };

export function registerWallet(app: FastifyInstance, service: TopUpService, now: () => number = Date.now) {
  const throttle = new OwnerThrottle(PURCHASE_LIMITS);
  const respond = (operation: string, body: unknown) => {
    if (!validResponse(operation, 200, body)) throw new Error('Invalid domain response.');
    return body;
  };

  app.get('/api/v1/wallet', async (request, reply) => {
    const owner = requireIdentity(request).ownerId.toLowerCase();
    if (!validRequest('getWallet', { params: {}, query: request.query, body: undefined })) throw invalid();
    return reply.code(200).send(respond('getWallet', await service.read(owner)));
  });

  // DC-068: the catalogue the store products come from (STORE_TOPUPS). The client picks its own platform's products.
  app.get('/api/v1/wallet/packs', async (request, reply) => {
    requireIdentity(request);
    if (!validRequest('listTopUpPacks', { params: {}, query: request.query, body: undefined })) throw invalid();
    return reply.code(200).send(respond('listTopUpPacks', { items: service.packs() }));
  });

  app.post('/api/v1/wallet/purchases', async (request, reply) => {
    const owner = requireIdentity(request).ownerId.toLowerCase();
    if (!validRequest('submitTopUpPurchase', { params: {}, query: request.query, body: request.body })) throw invalid();
    const taken = throttle.take(owner, now());
    if (!taken.ok) {
      void reply.header('Retry-After', String(taken.retryAfterSeconds));
      throw new DomainError(429, 'RATE_LIMITED', 'Too many purchase checks. Wait a moment and try again.');
    }
    const proof = request.body as { platform: Platform; token: string };
    return reply.code(200).send(respond('submitTopUpPurchase', await service.purchase(owner, proof.platform, proof.token)));
  });
}
