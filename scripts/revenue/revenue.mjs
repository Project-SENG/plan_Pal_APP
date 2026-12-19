/**
 * DC-063 revenue reconciliation. Operator tool, not an HTTP endpoint.
 *
 *   npm run revenue -- import-store  --operator you@example.com --file apple-2026-11.csv
 *   npm run revenue -- import-ads    --operator you@example.com --file admob-2026-11.csv
 *   npm run revenue -- import-costs  --operator you@example.com --file bills-2026-11.csv
 *   npm run revenue -- report        --operator you@example.com --from 2026-11 [--to 2026-12] [--currency USD] [--json]
 *
 * The operator must be on REVENUE_OPERATORS. Every import, report and refusal is written to revenue_audit.
 * File layouts: docs/runbooks/revenue-reporting.md. The database URL is never printed.
 */
import { readFileSync } from 'node:fs';
import { PostgresDatabase } from '../../apps/api/src/database.ts';
import { OperatorRefused, audit, readOperators, requireOperator } from '../../apps/api/src/modules/revenue/access.ts';
import { ImportError, importAdDays, importCosts, importStoreTransactions, parseCsv } from '../../apps/api/src/modules/revenue/importers.ts';
import { buildReport, monthPeriod, renderReport } from '../../apps/api/src/modules/revenue/report.ts';

const [command, ...rest] = process.argv.slice(2);
const option = (name) => { const at = rest.indexOf(`--${name}`); return at >= 0 ? rest[at + 1] : undefined; };
const commands = { 'import-store': ['import_store', importStoreTransactions], 'import-ads': ['import_ads', importAdDays], 'import-costs': ['import_costs', importCosts], report: ['report', null] };

if (!commands[command]) { process.stderr.write('Usage: revenue <import-store|import-ads|import-costs|report> --operator NAME [...]. See docs/runbooks/revenue-reporting.md.\n'); process.exit(2); }
if (!process.env.DATABASE_URL) { process.stderr.write('DATABASE_URL is required.\n'); process.exit(2); }

const database = new PostgresDatabase(process.env.DATABASE_URL);
try {
  const [action, importer] = commands[command];
  const operator = await requireOperator(database, readOperators(process.env), option('operator'), action);
  if (importer) {
    const file = option('file');
    if (!file) throw new ImportError(['--file is required']);
    const rows = parseCsv(readFileSync(file, 'utf8'));
    const summary = await importer(database, operator, rows);
    await audit(database, operator, action, { rows: summary.rows, added: summary.added, unchanged: summary.unchanged, replaced: summary.replaced });
    process.stdout.write(`Imported: ${summary.rows} rows (${summary.added} new, ${summary.unchanged} already imported, ${summary.replaced} replaced).\n`);
  } else {
    const from = option('from');
    if (!from) throw new RangeError('--from YYYY-MM is required.');
    const period = monthPeriod(from, option('to') ?? from);
    const report = await buildReport(database, period, { scenarioCurrency: option('currency') });
    await audit(database, operator, 'report', { from: period.from, to: period.to });
    process.stdout.write(rest.includes('--json') ? `${JSON.stringify(report, null, 2)}\n` : renderReport(report));
  }
} catch (error) {
  if (error instanceof OperatorRefused || error instanceof ImportError || error instanceof RangeError) { process.stderr.write(`${error.message}\n`); process.exitCode = 1; } else throw error;
} finally {
  await database.close();
}
