import type { DatabaseDependency } from '../../database.js';
import { DomainError, ENSURE_PROFILE, missing, type Client } from '../domain/http.js';
import { CONTRACT_STATES_THAT_BLOCK_FUNDING, lockOrganization } from '../usage/org-budget.js';
import { may, type Action, type Role } from './permissions.js';

/**
 * DC-071: reading and configuring organization AI budgets. Three audiences, kept apart:
 *  - owner, admin and billing contacts read the AGGREGATE report and export (totals per period and per pseudonymous seat);
 *  - every active member reads only its OWN seat (`mine`);
 *  - finance operators (FINANCE_OPERATOR_IDS, as DC-070) set the caps. A client can never raise its own organization's caps.
 * Nothing here reads or returns task text, titles, notes, prompts or transcripts, and no person id: the tables it reads hold
 * numbers, labels and pseudonymous seat ids only. Every amount is ASSUMED (micro-USD from the assumed DC-048 price book).
 */
export type Caps = Readonly<{ day_micros: number; day_tokens: number; month_micros: number; month_tokens: number }>;
export type Usage = Readonly<{
  operations: number; spent_micros: number; spent_tokens: number; reserved_micros: number; reserved_tokens: number; remaining_micros: number; remaining_tokens: number;
}>;
export type BudgetConfigInput = Readonly<{ funding_state: 'active' | 'suspended'; suspended_reason?: string; approved?: boolean; org_caps: Caps; seat_caps: Caps }>;

const forbidden = () => new DomainError(403, 'FORBIDDEN', 'Your role does not allow this.');
const iso = (value: unknown) => new Date(value as string).toISOString();
const num = (value: unknown) => Number(value ?? 0);

type ConfigRow = {
  funding_state: 'active' | 'suspended'; approved: boolean; contract_state: string | null;
  org_day_micros: string; org_day_tokens: string; org_month_micros: string; org_month_tokens: string;
  seat_day_micros: string; seat_day_tokens: string; seat_month_micros: string; seat_month_tokens: string;
};
const CONFIG_COLUMNS = `b.funding_state, b.approved, CASE WHEN c.org_id IS NULL THEN NULL ELSE dc070_contract_state(c.status, c.starts_at, c.ends_at, c.grace_days) END AS contract_state,
  b.org_day_micros::text, b.org_day_tokens::text, b.org_month_micros::text, b.org_month_tokens::text,
  b.seat_day_micros::text, b.seat_day_tokens::text, b.seat_month_micros::text, b.seat_month_tokens::text`;
const capsOf = (row: ConfigRow, scope: 'org' | 'seat'): Caps => ({
  day_micros: num(row[`${scope}_day_micros`]), day_tokens: num(row[`${scope}_day_tokens`]),
  month_micros: num(row[`${scope}_month_micros`]), month_tokens: num(row[`${scope}_month_tokens`]),
});
const usageOf = (row: Record<string, unknown> | undefined, operations: number, cap: { micros: number; tokens: number } | null): Usage => {
  const spentMicros = num(row?.spent_micros), reservedMicros = num(row?.reserved_micros), spentTokens = num(row?.spent_tokens), reservedTokens = num(row?.reserved_tokens);
  return {
    operations, spent_micros: spentMicros, spent_tokens: spentTokens, reserved_micros: reservedMicros, reserved_tokens: reservedTokens,
    remaining_micros: cap ? Math.max(0, cap.micros - spentMicros - reservedMicros) : 0, remaining_tokens: cap ? Math.max(0, cap.tokens - spentTokens - reservedTokens) : 0,
  };
};

export class OrganizationBudgetService {
  constructor(private readonly database: DatabaseDependency, private readonly options: { operators?: ReadonlySet<string> } = {}) {}

  isOperator(user: string) { return Boolean(this.options.operators?.has(user.toLowerCase())); }

  #tx<T>(run: (client: Client) => Promise<T>): Promise<T> {
    if (!this.database.transaction) throw new DomainError(503, 'PROVIDER_UNAVAILABLE', 'Data service is unavailable.');
    return this.database.transaction(run);
  }

  async #role(client: Client, orgId: string, user: string, action: Action): Promise<Role> {
    const { rows } = await client.query<{ role: Role }>('SELECT role FROM organization_members WHERE org_id = $1 AND user_id = $2', [orgId, user]);
    const role = rows[0]?.role;
    if (!role) throw missing(); // another tenant's organization answers exactly like a missing one
    if (!may(role, action)) throw forbidden();
    return role;
  }

  async #config(client: Client, orgId: string): Promise<ConfigRow | null> {
    const { rows } = await client.query<ConfigRow>(
      `SELECT ${CONFIG_COLUMNS} FROM org_budgets b LEFT JOIN organization_contracts c ON c.org_id = b.org_id WHERE b.org_id = $1`, [orgId]);
    return rows[0] ?? null;
  }

  #state(config: ConfigRow | null) {
    const suspended = config !== null && (config.funding_state === 'suspended' || (config.contract_state !== null && CONTRACT_STATES_THAT_BLOCK_FUNDING.includes(config.contract_state)));
    return {
      funding_state: (config ? (suspended ? 'suspended' : 'active') : 'not_configured') as 'active' | 'suspended' | 'not_configured',
      accepts_funded_calls: config !== null && !suspended,
    };
  }

  async #period(client: Client, orgId: string, kind: 'day' | 'month', seatId: string | null) {
    const sql = seatId === null
      ? `SELECT period_start, period_end, reserved_micros::text, spent_micros::text, reserved_tokens::text, spent_tokens::text FROM org_budget_period WHERE org_id = $1 AND kind = $2 AND period_start = budget_period_start($2::text)`
      : `SELECT period_start, period_end, reserved_micros::text, spent_micros::text, reserved_tokens::text, spent_tokens::text FROM org_budget_seat_period WHERE seat_id = $1 AND kind = $2 AND period_start = budget_period_start($2::text)`;
    return (await client.query(sql, [seatId ?? orgId, kind])).rows[0] as Record<string, unknown> | undefined;
  }

  async #bounds(client: Client, kind: 'day' | 'month') {
    const row = (await client.query<{ s: Date; e: Date }>('SELECT budget_period_start($1::text) AS s, budget_period_end($1::text) AS e', [kind])).rows[0]!;
    return { start: iso(row.s), end: iso(row.e) };
  }

  /** Aggregate report: totals per period, per pseudonymous seat, the caps and what remains. Owner, admin and billing only. */
  report(user: string, orgId: string) {
    return this.#tx(async (client) => {
      await this.#role(client, orgId, user, 'budget.read');
      const config = await this.#config(client, orgId);
      const org = config ? capsOf(config, 'org') : null, seat = config ? capsOf(config, 'seat') : null;
      const periods = {} as Record<'day' | 'month', { period_start: string; period_end: string; usage: Usage }>;
      for (const kind of ['day', 'month'] as const) {
        const ops = (await client.query<{ n: string }>(`SELECT count(*)::text AS n FROM org_budget_spend WHERE org_id = $1 AND ${kind}_start = budget_period_start($2::text)`, [orgId, kind])).rows[0]!.n;
        const bounds = await this.#bounds(client, kind);
        periods[kind] = { period_start: bounds.start, period_end: bounds.end, usage: usageOf(await this.#period(client, orgId, kind, null), num(ops), org ? { micros: org[`${kind}_micros`], tokens: org[`${kind}_tokens`] } : null) };
      }
      const seats = (await client.query<{ id: string; ordinal: number; active: boolean }>(`
        SELECT s.id, s.ordinal, (m.user_id IS NOT NULL) AS active FROM org_budget_seats s
        LEFT JOIN organization_members m ON m.org_id = s.org_id AND m.user_id = s.user_id WHERE s.org_id = $1 ORDER BY s.ordinal LIMIT 200`, [orgId])).rows;
      const seatItems = [];
      for (const row of seats) {
        const entry: { seat_label: string; active: boolean; day?: Usage; month?: Usage } = { seat_label: `Seat ${row.ordinal}`, active: row.active };
        for (const kind of ['day', 'month'] as const) {
          const ops = (await client.query<{ n: string }>(`SELECT count(*)::text AS n FROM org_budget_spend WHERE seat_id = $1 AND ${kind}_start = budget_period_start($2::text)`, [row.id, kind])).rows[0]!.n;
          entry[kind] = usageOf(await this.#period(client, orgId, kind, row.id), num(ops), seat ? { micros: seat[`${kind}_micros`], tokens: seat[`${kind}_tokens`] } : null);
        }
        seatItems.push(entry);
      }
      const history = (await client.query<{ period_start: Date; operations: string; spent_micros: string; spent_tokens: string }>(`
        SELECT month_start AS period_start, count(*)::text AS operations, COALESCE(sum(micros), 0)::text AS spent_micros, COALESCE(sum(tokens), 0)::text AS spent_tokens
        FROM org_budget_spend WHERE org_id = $1 GROUP BY month_start ORDER BY month_start DESC LIMIT 12`, [orgId])).rows;
      return {
        organization_id: orgId, assumed: true as const, ...this.#state(config), org_caps: org, seat_caps: seat,
        day: periods.day, month: periods.month, seats: seatItems,
        history: history.map((row) => ({ period_start: iso(row.period_start), operations: num(row.operations), spent_micros: num(row.spent_micros), spent_tokens: num(row.spent_tokens) })),
      };
    });
  }

  /** The caller's own seat only. A member never reads another seat. */
  mine(user: string, orgId: string) {
    return this.#tx(async (client) => {
      await this.#role(client, orgId, user, 'budget.self');
      const config = await this.#config(client, orgId);
      const caps = config ? capsOf(config, 'seat') : null;
      const seat = (await client.query<{ id: string; ordinal: number }>('SELECT id, ordinal FROM org_budget_seats WHERE org_id = $1 AND user_id = $2', [orgId, user])).rows[0];
      const usage = {} as Record<'day' | 'month', Usage>;
      for (const kind of ['day', 'month'] as const) {
        const ops = seat ? (await client.query<{ n: string }>(`SELECT count(*)::text AS n FROM org_budget_spend WHERE seat_id = $1 AND ${kind}_start = budget_period_start($2::text)`, [seat.id, kind])).rows[0]!.n : '0';
        usage[kind] = usageOf(seat ? await this.#period(client, orgId, kind, seat.id) : undefined, num(ops), caps ? { micros: caps[`${kind}_micros`], tokens: caps[`${kind}_tokens`] } : null);
      }
      return { organization_id: orgId, assumed: true as const, ...this.#state(config), seat_label: seat ? `Seat ${seat.ordinal}` : null, day: usage.day, month: usage.month };
    });
  }

  /** Flat aggregate rows (month for the last 12 months, day for the last 31 days) per pseudonymous seat. Same audience as the report. */
  export(user: string, orgId: string) {
    return this.#tx(async (client) => {
      await this.#role(client, orgId, user, 'budget.read');
      const { rows } = await client.query<{ period_kind: 'day' | 'month'; period_start: Date; ordinal: number | null; operations: string; spent_micros: string; spent_tokens: string }>(`
        SELECT * FROM (
          SELECT 'month'::text AS period_kind, x.month_start AS period_start, s.ordinal, count(*)::text AS operations, sum(x.micros)::text AS spent_micros, sum(x.tokens)::text AS spent_tokens
          FROM org_budget_spend x LEFT JOIN org_budget_seats s ON s.id = x.seat_id
          WHERE x.org_id = $1 AND x.month_start > budget_period_start('month') - interval '12 months' GROUP BY x.month_start, s.ordinal
          UNION ALL
          SELECT 'day', x.day_start, s.ordinal, count(*)::text, sum(x.micros)::text, sum(x.tokens)::text
          FROM org_budget_spend x LEFT JOIN org_budget_seats s ON s.id = x.seat_id
          WHERE x.org_id = $1 AND x.day_start > budget_period_start('day') - interval '31 days' GROUP BY x.day_start, s.ordinal) rows
        ORDER BY period_start DESC, period_kind, ordinal LIMIT 5000`, [orgId]);
      return {
        organization_id: orgId, generated_at: new Date().toISOString(), assumed: true as const,
        rows: rows.map((row) => ({
          period_kind: row.period_kind, period_start: iso(row.period_start), seat_label: row.ordinal === null ? 'Seat' : `Seat ${row.ordinal}`,
          operations: num(row.operations), spent_micros: num(row.spent_micros), spent_tokens: num(row.spent_tokens),
        })),
      };
    });
  }

  /** Finance operators only; everybody else gets 404 as if the route did not exist. Takes the organization lock, as reservations do. */
  configure(operator: string, orgId: string, input: BudgetConfigInput) {
    return this.#tx(async (client) => {
      if (!this.isOperator(operator)) throw missing();
      await client.query(ENSURE_PROFILE, [operator]);
      if (!(await client.query('SELECT 1 FROM organizations WHERE id = $1', [orgId])).rowCount) throw missing();
      if (input.funding_state === 'suspended' && !input.suspended_reason) throw new DomainError(422, 'VALIDATION_ERROR', 'A suspension needs a reason.');
      await lockOrganization(client, orgId);
      const { org_caps: o, seat_caps: s } = input;
      await client.query(`
        INSERT INTO org_budgets(org_id, funding_state, suspended_reason, approved, org_day_micros, org_day_tokens, org_month_micros, org_month_tokens,
          seat_day_micros, seat_day_tokens, seat_month_micros, seat_month_tokens)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
        ON CONFLICT (org_id) DO UPDATE SET funding_state = EXCLUDED.funding_state, suspended_reason = EXCLUDED.suspended_reason, approved = EXCLUDED.approved,
          org_day_micros = EXCLUDED.org_day_micros, org_day_tokens = EXCLUDED.org_day_tokens, org_month_micros = EXCLUDED.org_month_micros, org_month_tokens = EXCLUDED.org_month_tokens,
          seat_day_micros = EXCLUDED.seat_day_micros, seat_day_tokens = EXCLUDED.seat_day_tokens, seat_month_micros = EXCLUDED.seat_month_micros, seat_month_tokens = EXCLUDED.seat_month_tokens,
          updated_at = now()`,
      [orgId, input.funding_state, input.funding_state === 'suspended' ? input.suspended_reason! : null, input.approved ?? false,
        o.day_micros, o.day_tokens, o.month_micros, o.month_tokens, s.day_micros, s.day_tokens, s.month_micros, s.month_tokens]);
      const config = (await this.#config(client, orgId))!;
      return { organization_id: orgId, assumed: true as const, funding_state: config.funding_state, approved: config.approved, org_caps: capsOf(config, 'org'), seat_caps: capsOf(config, 'seat') };
    });
  }
}
