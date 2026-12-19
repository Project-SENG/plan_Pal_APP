/**
 * DC-063 without a database: CSV parsing, periods, operator configuration, the sensitivity scenarios, and the guard that
 * revenue (ads included) can never feed quotas, plans or entitlements.
 */
import { readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { ConfigurationError } from '../../apps/api/src/config.js';
import { readOperators } from '../../apps/api/src/modules/revenue/access.js';
import { digest, parseCsv } from '../../apps/api/src/modules/revenue/importers.js';
import { monthPeriod } from '../../apps/api/src/modules/revenue/report.js';
import { MAX_REFERRAL_PERCENT, marginAfterMaxReferral, scenarios, type ScenarioInputs } from '../../apps/api/src/modules/revenue/scenarios.js';

const root = fileURLToPath(new URL('../../', import.meta.url));

describe('CSV', () => {
  it('reads quoted fields, doubled quotes, CRLF, a BOM and blank lines', () => {
    const rows = parseCsv('\uFEFFa,b,c\r\n1,"x, y","say ""hi"""\r\n\r\n2,,last\n');
    expect(rows).toEqual([{ a: '1', b: 'x, y', c: 'say "hi"' }, { a: '2', b: '', c: 'last' }]);
  });
  it('gives nothing for an empty file', () => { expect(parseCsv('')).toEqual([]); });
  it('hashes store ids per platform, so the raw id is never kept', () => {
    expect(digest('apple', '1000')).toMatch(/^[0-9a-f]{64}$/);
    expect(digest('apple', '1000')).not.toBe(digest('google', '1000'));
  });
});

describe('periods', () => {
  it('covers whole UTC months, both ends included', () => {
    expect(monthPeriod('2026-11')).toEqual({ from: '2026-11', to: '2026-11', start: '2026-11-01T00:00:00.000Z', end: '2026-12-01T00:00:00.000Z' });
    expect(monthPeriod('2026-11', '2027-01').end).toBe('2027-02-01T00:00:00.000Z');
  });
  it('refuses bad or reversed months and more than 24 months', () => {
    expect(() => monthPeriod('2026-13')).toThrow(RangeError);
    expect(() => monthPeriod('2026-11', '2026-10')).toThrow(RangeError);
    expect(() => monthPeriod('2024-01', '2026-02')).toThrow(RangeError);
  });
});

describe('operators', () => {
  it('is nobody by default, and names are compared in lower case', () => {
    expect(readOperators({}).size).toBe(0);
    expect([...readOperators({ REVENUE_OPERATORS: ' Owner@Example.com, finance@example.com ' })]).toEqual(['owner@example.com', 'finance@example.com']);
  });
  it('refuses a malformed list without echoing it', () => {
    expect(() => readOperators({ REVENUE_OPERATORS: 'ok@example.com,not allowed;drop' })).toThrow(ConfigurationError);
    try { readOperators({ REVENUE_OPERATORS: 'secret value' }); } catch (error) { expect(String(error)).not.toContain('secret'); }
  });
});

const inputs = (patch: Partial<ScenarioInputs> = {}): ScenarioInputs => ({
  currency: 'USD', activeFree: 900, activePaid: 100, paidMix: { pro: 0.75, pro_plus: 0.25 }, netPerPaid: { pro: 1000, pro_plus: 2000 },
  infraPerActive: 10, aiPerFree: 5, aiPerPaid: 50, adsPerFree: 2, ...patch,
});

describe('scenarios', () => {
  it('computes the actual month from measured inputs', () => {
    const [actual] = scenarios(inputs());
    // proceeds 100 x (0.75x1000 + 0.25x2000) = 125000; ads 900x2 = 1800; infra -10000; AI -4500 -5000
    expect(actual).toMatchObject({ name: 'actual', known: true, contributionMinor: 125000 + 1800 - 10000 - 4500 - 5000 });
  });
  it('moves accounts to Free at 1% conversion, keeping the total', () => {
    const s = scenarios(inputs()).find((x) => x.name === 'conversion_1_percent')!;
    expect(s).toMatchObject({ known: true, activeFree: 990, activePaid: 10 });
  });
  it('drops only the ad line with zero ads, and does not need ad data', () => {
    const all = scenarios(inputs({ adsPerFree: null }));
    expect(all.find((x) => x.name === 'zero_ads')).toMatchObject({ known: true, contributionMinor: 125000 - 10000 - 4500 - 5000 });
    expect(all.find((x) => x.name === 'actual')).toMatchObject({ known: false, missing: ['finalized ad earnings'] });
  });
  it('applies the largest referral discount to every paid month', () => {
    const s = scenarios(inputs()).find((x) => x.name === `max_referral_${MAX_REFERRAL_PERCENT}_percent`)!;
    expect(MAX_REFERRAL_PERCENT).toBe(30);
    expect(s).toMatchObject({ known: true, contributionMinor: Math.round(125000 * 0.7) + 1800 - 10000 - 4500 - 5000 });
    expect(marginAfterMaxReferral(inputs())).toEqual({ pro: 700 - 50 - 10, pro_plus: 1400 - 50 - 10 });
  });
  it('combines all three downsides', () => {
    const s = scenarios(inputs()).find((x) => x.name === 'worst_case')!;
    expect(s).toMatchObject({ known: true, activeFree: 990, activePaid: 10, contributionMinor: Math.round(10 * 1250 * 0.7) - 10000 - 990 * 5 - 10 * 50 });
  });
  it('never fills a missing input with a default: the scenario is unknown and says what is missing', () => {
    const all = scenarios(inputs({ infraPerActive: null, netPerPaid: { pro: null, pro_plus: 2000 }, aiPerPaid: null }));
    for (const s of all) {
      expect(s.known).toBe(false);
      if (!s.known) expect(s.missing).toEqual(expect.arrayContaining(['store proceeds for pro', 'infrastructure cost (no bill imported for the period)', 'AI cost in USD']));
    }
    expect(scenarios(inputs({ paidMix: null }))[0]).toMatchObject({ known: false, missing: ['paid plan mix (no active subscription)'] });
    expect(marginAfterMaxReferral(inputs({ netPerPaid: { pro: null, pro_plus: 2000 } })).pro).toBeNull();
  });
  it('ignores a plan nobody is on', () => {
    expect(scenarios(inputs({ paidMix: { pro: 1, pro_plus: 0 }, netPerPaid: { pro: 1000, pro_plus: null } }))[0]!.known).toBe(true);
  });
});

describe('ad revenue never increases quotas', () => {
  const files = (dir: string): string[] => readdirSync(dir).flatMap((name) => {
    const full = path.join(dir, name);
    return statSync(full).isDirectory() ? files(full) : /\.(ts|tsx|mjs)$/.test(name) ? [full] : [];
  });
  it('no API code outside the revenue module reads revenue tables or imports it', () => {
    const api = path.join(root, 'apps/api/src');
    const offenders = files(api)
      .filter((file) => !file.includes(`${path.sep}modules${path.sep}revenue${path.sep}`))
      .filter((file) => /revenue_(store_transactions|ad_days|costs|audit)|modules\/revenue|['"]\.\.?\/revenue\//.test(readFileSync(file, 'utf8')));
    expect(offenders.map((file) => path.relative(root, file))).toEqual([]);
  });
  it('the revenue module only reads, never writes, quota, plan, entitlement or referral tables', () => {
    const dir = path.join(root, 'apps/api/src/modules/revenue');
    for (const file of files(dir)) {
      const text = readFileSync(file, 'utf8');
      expect(text, path.basename(file)).not.toMatch(/(INSERT INTO|UPDATE|DELETE FROM)\s+(usage_|plan_|store_|referral_|entitlement)/i);
      expect(text, path.basename(file)).not.toMatch(/from '\.\.\/(usage|entitlements)\//);
    }
  });
});
