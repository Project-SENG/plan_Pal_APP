/** DC-048: the operator cost dashboard (GET /usage/dashboard). Operators are listed in USAGE_OPERATOR_OWNERS. */
import type { FastifyInstance } from 'fastify';
import type { DatabaseDependency } from '../../database.js';
import { DomainError, route } from '../domain/http.js';
import { checkSpend, spendByDay } from './report.js';

export type UsageDashboardOptions = Readonly<{ operators: readonly string[]; thresholdMicros: number }>;

export function registerUsageDashboard(app: FastifyInstance, db: DatabaseDependency, options: UsageDashboardOptions | undefined) {
  route(app, db, 'GET', '/usage/dashboard', 'getUsageDashboard', 200, async (_client, owner) => {
    // Non-operators get the same answer as an unknown route, so the dashboard does not reveal itself.
    if (!options?.operators.includes(owner)) throw new DomainError(404, 'NOT_FOUND', 'Resource not found.');
    const check = await checkSpend(db, options.thresholdMicros);
    const spend = await spendByDay(db, 7);
    return {
      generated_at: new Date().toISOString(),
      threshold_micros: check.thresholdMicros,
      today_micros: check.todayMicros,
      over_budget: check.overBudget,
      protection: { active: check.protection.active, trip_count: check.protection.tripCount, last_reason: check.protection.lastReason },
      spend: spend.map((row) => ({
        day: row.day, provider: row.provider, model: row.model, unit: row.unit, price_version: row.priceVersion,
        basis: row.basis, quantity: row.quantity, cost_micros: row.costMicros, events: row.events,
      })),
    };
  });
}
