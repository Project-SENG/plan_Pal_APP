/**
 * DC-063: who may import or read financial data. Not an HTTP route: the operator runs `npm run revenue:*` with database
 * access, and must also be on the REVENUE_OPERATORS allow-list. Every import, report and refusal is written to revenue_audit.
 */
import { ConfigurationError } from '../../config.js';
import type { DatabaseDependency } from '../../database.js';

const OPERATOR = /^[A-Za-z0-9._@+-]{1,100}$/;

/** REVENUE_OPERATORS: comma-separated operator names (for example work e-mail addresses). Empty means nobody. */
export function readOperators(env: Readonly<Record<string, string | undefined>>): ReadonlySet<string> {
  const raw = env.REVENUE_OPERATORS?.trim() ?? '';
  if (!raw) return new Set();
  const names = raw.split(',').map((name) => name.trim().toLowerCase()).filter(Boolean);
  if (names.some((name) => !OPERATOR.test(name))) throw new ConfigurationError(['REVENUE_OPERATORS']);
  return new Set(names);
}

export type RevenueAction = 'import_store' | 'import_ads' | 'import_costs' | 'report';

export class OperatorRefused extends Error {
  constructor() { super('This operator is not allowed to read or import revenue data (REVENUE_OPERATORS).'); }
}

/** Writes one audit row. Detail holds counts and periods only: never an amount, a digest or a row. */
export async function audit(database: DatabaseDependency, operator: string, action: RevenueAction | 'refused', detail: Record<string, string | number | boolean | null>) {
  await database.transaction!(async (client) => {
    await client.query('INSERT INTO revenue_audit(operator, action, detail) VALUES ($1, $2, $3::jsonb)', [operator.slice(0, 100) || 'unknown', action, JSON.stringify(detail)]);
  });
}

/** Refuses (and audits the refusal) unless the operator is allowed. */
export async function requireOperator(database: DatabaseDependency, operators: ReadonlySet<string>, operator: string | undefined, action: RevenueAction): Promise<string> {
  const name = (operator ?? '').trim().toLowerCase();
  if (!name || !OPERATOR.test(name) || !operators.has(name)) {
    await audit(database, name && OPERATOR.test(name) ? name : 'unknown', 'refused', { attempted: action });
    throw new OperatorRefused();
  }
  return name;
}
