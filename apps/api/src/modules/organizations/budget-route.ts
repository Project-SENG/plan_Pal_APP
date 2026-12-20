/**
 * DC-071 routes: organization AI budgets and the privacy-safe aggregate report.
 *
 * Organization side (tenant-bound like DC-069: a non-member gets 404, a member without the right gets 403):
 *   GET /api/v1/organizations/{id}/budget          aggregate report (owner, admin, billing): caps, totals, remaining, per pseudonymous seat
 *   GET /api/v1/organizations/{id}/budget/export   the same numbers as flat rows (same audience)
 *   GET /api/v1/organizations/{id}/budget/me       the caller's own seat only (every active member)
 *
 * Finance side (account ids listed in FINANCE_OPERATOR_IDS only; everybody else gets 404 as if it did not exist):
 *   PUT /api/v1/finance/organizations/{id}/budget  caps and funding state
 *
 * No route returns task text, titles, notes, prompts, transcripts or a person id, and none reads a task table.
 */
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { invalid, validRequest, validResponse } from '../domain/http.js';
import { requireIdentity } from '../identity/boundary.js';
import type { BudgetConfigInput, OrganizationBudgetService } from './budget.js';

export function registerOrganizationBudgets(app: FastifyInstance, service: OrganizationBudgetService) {
  const respond = (operation: string, status: number, body: unknown) => {
    if (!validResponse(operation, status, body)) throw new Error('Invalid domain response.');
    return body;
  };
  const user = (request: FastifyRequest) => requireIdentity(request).ownerId.toLowerCase();
  const check = (operation: string, request: FastifyRequest) => {
    if (!validRequest(operation, { params: request.params, query: request.query, body: request.body })) throw invalid();
  };
  const orgId = (request: FastifyRequest) => (request.params as { id: string }).id.toLowerCase();

  app.get('/api/v1/organizations/:id/budget', async (request, reply) => {
    check('getOrganizationBudget', request);
    return reply.code(200).send(respond('getOrganizationBudget', 200, await service.report(user(request), orgId(request))));
  });
  app.get('/api/v1/organizations/:id/budget/export', async (request, reply) => {
    check('exportOrganizationBudget', request);
    return reply.code(200).send(respond('exportOrganizationBudget', 200, await service.export(user(request), orgId(request))));
  });
  app.get('/api/v1/organizations/:id/budget/me', async (request, reply) => {
    check('getOrganizationSeatBudget', request);
    return reply.code(200).send(respond('getOrganizationSeatBudget', 200, await service.mine(user(request), orgId(request))));
  });
  app.put('/api/v1/finance/organizations/:id/budget', async (request, reply) => {
    const caller = user(request);
    if (service.isOperator(caller)) check('setOrganizationBudget', request); // a non-operator is turned away (404) by the service call itself
    return reply.code(200).send(respond('setOrganizationBudget', 200, await service.configure(caller, orgId(request), request.body as BudgetConfigInput)));
  });
}
