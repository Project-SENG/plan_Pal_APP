/**
 * DC-070 routes.
 *
 * Organization side (tenant-bound like DC-069: a non-member gets 404, a member without the right gets 403):
 *   GET  /api/v1/organizations/{id}/contract          state, quantity, seats, expiry and grace
 *   GET  /api/v1/organizations/{id}/invoice-claims
 *   POST /api/v1/organizations/{id}/invoice-claims    "this invoice was paid": a note for finance, never an activation
 *
 * Finance side (account ids listed in FINANCE_OPERATOR_IDS only; everybody else gets 404 as if it did not exist):
 *   GET  /api/v1/finance/invoice-claims
 *   PUT  /api/v1/finance/organizations/{id}/contract                 terms: quantity, period, grace
 *   POST /api/v1/finance/invoice-claims/{claim_id}/decision          verify (activates) or reject
 *   POST /api/v1/finance/organizations/{id}/contract/suspend | reinstate
 *   GET  /api/v1/finance/organizations/{id}/contract-audit
 */
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { invalid, validRequest, validResponse } from '../domain/http.js';
import { requireIdentity } from '../identity/boundary.js';
import type { ContractService } from './contracts.js';

export function registerContracts(app: FastifyInstance, service: ContractService) {
  const respond = (operation: string, status: number, body: unknown) => {
    if (!validResponse(operation, status, body)) throw new Error('Invalid domain response.');
    return body;
  };
  const user = (request: FastifyRequest) => requireIdentity(request).ownerId.toLowerCase();
  const check = (operation: string, request: FastifyRequest) => {
    if (!validRequest(operation, { params: request.params, query: request.query, body: request.body })) throw invalid();
  };
  /** Finance routes: operators only. The check comes before validation so a non-operator learns nothing about the route. */
  const finance = (operation: string, request: FastifyRequest) => {
    const caller = user(request);
    if (service.isOperator(caller)) check(operation, request);
    return caller; // a non-operator is turned away (404) by the service call itself
  };
  const params = (request: FastifyRequest) => request.params as { id: string; claim_id: string };
  const lower = (value: string) => value.toLowerCase();

  app.get('/api/v1/organizations/:id/contract', async (request, reply) => {
    check('getOrganizationContract', request);
    return reply.code(200).send(respond('getOrganizationContract', 200, await service.get(user(request), lower(params(request).id))));
  });
  app.get('/api/v1/organizations/:id/invoice-claims', async (request, reply) => {
    check('listInvoiceClaims', request);
    return reply.code(200).send(respond('listInvoiceClaims', 200, await service.listClaims(user(request), lower(params(request).id))));
  });
  app.post('/api/v1/organizations/:id/invoice-claims', async (request, reply) => {
    check('createInvoiceClaim', request);
    const body = request.body as { reference: string; note?: string };
    return reply.code(201).send(respond('createInvoiceClaim', 201, await service.createClaim(user(request), lower(params(request).id), body.reference, body.note)));
  });

  app.get('/api/v1/finance/invoice-claims', async (request, reply) => {
    const caller = finance('listFinanceInvoiceClaims', request);
    return reply.code(200).send(respond('listFinanceInvoiceClaims', 200, await service.pendingClaims(caller)));
  });
  app.put('/api/v1/finance/organizations/:id/contract', async (request, reply) => {
    const caller = finance('setContractTerms', request);
    return reply.code(200).send(respond('setContractTerms', 200, await service.setTerms(caller, lower(params(request).id), request.body as never)));
  });
  app.post('/api/v1/finance/invoice-claims/:claim_id/decision', async (request, reply) => {
    const caller = finance('decideInvoiceClaim', request);
    const body = request.body as { decision: 'verified' | 'rejected'; note?: string };
    return reply.code(200).send(respond('decideInvoiceClaim', 200, await service.decide(caller, lower(params(request).claim_id), body.decision, body.note)));
  });
  app.post('/api/v1/finance/organizations/:id/contract/suspend', async (request, reply) => {
    const caller = finance('suspendContract', request);
    return reply.code(200).send(respond('suspendContract', 200, await service.suspend(caller, lower(params(request).id), (request.body as { reason: string }).reason)));
  });
  app.post('/api/v1/finance/organizations/:id/contract/reinstate', async (request, reply) => {
    const caller = finance('reinstateContract', request);
    return reply.code(200).send(respond('reinstateContract', 200, await service.reinstate(caller, lower(params(request).id))));
  });
  app.get('/api/v1/finance/organizations/:id/contract-audit', async (request, reply) => {
    const caller = finance('listContractAudit', request);
    return reply.code(200).send(respond('listContractAudit', 200, await service.audit(caller, lower(params(request).id))));
  });
}
