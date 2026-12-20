/**
 * DC-068 route.
 *   GET /api/v1/usage   this period's plan allowance, used units and bought units, per unit (AI jobs and audio seconds)
 * Numbers and dates only. The caller cannot choose the account; it is taken from the sign-in.
 */
import type { FastifyInstance } from 'fastify';
import { invalid, validRequest, validResponse } from '../domain/http.js';
import { requireIdentity } from '../identity/boundary.js';
import type { PlanMeter } from './plan.js';

export function registerUsage(app: FastifyInstance, meter: PlanMeter) {
  app.get('/api/v1/usage', async (request, reply) => {
    const owner = requireIdentity(request).ownerId.toLowerCase();
    if (!validRequest('getUsage', { params: {}, query: request.query, body: undefined })) throw invalid();
    const summary = await meter.summary(owner);
    const body = {
      tier: summary.tier,
      period_start: summary.periodStart.toISOString(),
      period_end: summary.periodEnd.toISOString(),
      units: { ai_job: summary.units.ai_job, audio_second: summary.units.audio_second },
    };
    if (!validResponse('getUsage', 200, body)) throw new Error('Invalid domain response.');
    return reply.code(200).send(body);
  });
}
