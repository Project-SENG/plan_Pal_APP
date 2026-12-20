/**
 * DC-062: non-rewarded advertising. The decision, the unit-id rules, the request guard, the creative rules and the source guards
 * (no reward path, no ad on an editing, voice, planning or payment surface). The "network trace" is the request counter of AdSlotSession.
 */
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { renderToStaticMarkup } from 'react-dom/server';
import { createElement } from 'react';
import { MemoryRouter } from 'react-router-dom';
import { describe, expect, it } from 'vitest';

import {
  AD_FREE_SURFACES, AdRequestBudget, AdSlotSession, DEFAULT_CHOICE, PLACEMENTS, creativeProblems, decideAds, isFreeSession, parseAudience, parseChoice,
  parseMode, resolveUnitId, routeClick, shouldAskConsent, type AdAdapter, type AdsContext, type Creative,
} from '../../apps/web/src/features/ads/core.js';
import { SponsoredAdapter } from '../../apps/web/src/features/ads/sponsored.js';
import { PRODUCTION_SPONSORS, TEST_SPONSORS } from '../../apps/web/src/features/ads/sponsors.js';
import { AD_INFO_TEXT, AdSlotView, AdView, AdsConsentCard } from '../../apps/web/src/features/ads/AdViews.js';

const root = path.resolve(import.meta.dirname, '../..');
const FREE = { status: 'ready', capabilities: ['ai'] } as const;
const PAID = { status: 'ready', capabilities: ['ai', 'voice', 'ad_free'] } as const;
const base: AdsContext = { placement: 'templates_gallery_end', contentCount: 6, entitlement: FREE, audience: 'general', choice: { version: 1, ads: 'allowed', personalized: false }, online: true, mode: 'test' };
const ctx = (patch: Partial<AdsContext>): AdsContext => ({ ...base, ...patch });
const creative: Creative = TEST_SPONSORS[0]!;

class CountingAdapter implements AdAdapter {
  provider = 'Counting'; calls = 0;
  constructor(private readonly result: 'fill' | 'none' | 'throw' = 'fill') {}
  async request() { this.calls += 1; if (this.result === 'throw') throw new Error('network'); return this.result === 'fill' ? creative : null; }
}

function sources(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).flatMap((name) => {
    const full = path.join(dir, name);
    if (name === 'node_modules' || name === '__tests__') return [];
    return statSync(full).isDirectory() ? sources(full) : /\.(ts|tsx)$/.test(name) ? [full] : [];
  });
}

describe('decideAds', () => {
  it('shows only for a verified free session with consent, a declared audience, online and a provider', () => {
    expect(decideAds(base)).toEqual({ show: true, personalized: false });
    expect(decideAds(ctx({ choice: { version: 1, ads: 'allowed', personalized: true } }))).toEqual({ show: true, personalized: true });
  });
  it.each([
    ['paid ad-free', { entitlement: PAID }, 'paid_ad_free'],
    ['plan loading', { entitlement: { status: 'loading', capabilities: [] } }, 'entitlement_unknown'],
    ['plan unreadable', { entitlement: { status: 'unavailable', capabilities: [] } }, 'entitlement_unknown'],
    ['child directed', { audience: 'child_directed' }, 'audience_child_directed'],
    ['audience not declared', { audience: 'unknown' }, 'audience_not_declared'],
    ['consent declined', { choice: { version: 1, ads: 'declined', personalized: false } }, 'consent_declined'],
    ['consent not asked yet', { choice: DEFAULT_CHOICE }, 'consent_unset'],
    ['offline', { online: false }, 'offline'],
    ['provider off', { mode: 'off' }, 'provider_off'],
    ['no template cards', { contentCount: 0 }, 'no_content'],
    ['unknown placement', { placement: 'task_editor' }, 'placement_not_allowed'],
  ] as const)('no ad: %s', (_name, patch, reason) => {
    expect(decideAds(ctx(patch as Partial<AdsContext>))).toEqual({ show: false, reason });
  });
  it('treats a paid session as paid even while other things are unknown, and never as free while loading', () => {
    expect(isFreeSession({ status: 'loading', capabilities: [] })).toBe(false);
    expect(isFreeSession({ status: 'unavailable', capabilities: [] })).toBe(false);
    expect(isFreeSession(PAID)).toBe(false);
    expect(isFreeSession(FREE)).toBe(true);
  });
  it('never shows an ad on an editing, voice, planning, payment or core surface', () => {
    for (const placement of ['today', 'tasks', 'matrix', 'schedule', 'task_editor', 'voice', 'plan_preview', 'billing', 'subscription', 'command']) {
      expect(decideAds(ctx({ placement }))).toEqual({ show: false, reason: 'placement_not_allowed' });
    }
    expect(Object.keys(PLACEMENTS)).toEqual(['templates_gallery_end']);
    expect(PLACEMENTS.templates_gallery_end.surface).toBe('templates');
    expect(AD_FREE_SURFACES).toEqual(expect.arrayContaining(['today', 'task_editor', 'voice', 'plan_preview', 'payment']));
  });
  it('asks for consent only where an ad could otherwise show', () => {
    expect(shouldAskConsent(ctx({ choice: DEFAULT_CHOICE }))).toBe(true);
    expect(shouldAskConsent(ctx({ choice: DEFAULT_CHOICE, entitlement: PAID }))).toBe(false);
    expect(shouldAskConsent(ctx({ choice: DEFAULT_CHOICE, entitlement: { status: 'loading', capabilities: [] } }))).toBe(false);
    expect(shouldAskConsent(ctx({ choice: DEFAULT_CHOICE, audience: 'unknown' }))).toBe(false);
    expect(shouldAskConsent(ctx({ choice: DEFAULT_CHOICE, contentCount: 0 }))).toBe(false);
    expect(shouldAskConsent(ctx({ choice: DEFAULT_CHOICE, placement: 'voice' }))).toBe(false);
    expect(shouldAskConsent(ctx({ choice: { version: 1, ads: 'declined', personalized: false } }))).toBe(false);
  });
});

describe('stored choice (PRV-04)', () => {
  it('falls back to the most private value on anything invalid', () => {
    for (const raw of [null, undefined, '', 'x', '{', '[]', '{"version":2,"ads":"allowed"}', '{"version":1,"ads":"yes"}', 5]) expect(parseChoice(raw)).toEqual(DEFAULT_CHOICE);
    expect(DEFAULT_CHOICE).toEqual({ version: 1, ads: 'unset', personalized: false });
  });
  it('personalisation needs ads allowed and an explicit true', () => {
    expect(parseChoice('{"version":1,"ads":"declined","personalized":true}').personalized).toBe(false);
    expect(parseChoice('{"version":1,"ads":"allowed","personalized":"true"}').personalized).toBe(false);
    expect(parseChoice('{"version":1,"ads":"allowed","personalized":true}').personalized).toBe(true);
  });
  it('config parsers default to off and unknown', () => {
    expect(parseMode(undefined)).toBe('off'); expect(parseMode('prod')).toBe('off'); expect(parseMode('test')).toBe('test'); expect(parseMode('production')).toBe('production');
    expect(parseAudience(undefined)).toBe('unknown'); expect(parseAudience('adult')).toBe('unknown'); expect(parseAudience('general')).toBe('general');
  });
});

describe('ad unit ids', () => {
  const googleTest = 'ca-app-pub-3940256099942544/6300978111';
  const real = 'ca-app-pub-1234567890123456/1234567890';
  it('test mode serves only the Google test unit, whatever is configured', () => {
    expect(resolveUnitId('test', real, googleTest)).toBe(googleTest);
    expect(resolveUnitId('test', null, googleTest)).toBe(googleTest);
    expect(resolveUnitId('test', null, real)).toBeNull();
  });
  it('production mode needs a well-formed real unit and refuses Google test units', () => {
    expect(resolveUnitId('production', real, googleTest)).toBe(real);
    expect(resolveUnitId('production', googleTest, googleTest)).toBeNull();
    expect(resolveUnitId('production', null, googleTest)).toBeNull();
    expect(resolveUnitId('production', 'ca-app-pub-1/2', googleTest)).toBeNull();
  });
  it('off mode has no unit', () => { expect(resolveUnitId('off', real, googleTest)).toBeNull(); });
});

describe('invalid-traffic guard', () => {
  it('has a minimum gap and an hourly cap, and never refreshes by itself', () => {
    const budget = new AdRequestBudget(60_000, 3);
    expect(budget.tryRequest(0)).toBe(true);
    expect(budget.tryRequest(1_000)).toBe(false);
    expect(budget.tryRequest(61_000)).toBe(true);
    expect(budget.tryRequest(122_000)).toBe(true);
    expect(budget.tryRequest(183_000)).toBe(false);
    expect(budget.tryRequest(3_600_001)).toBe(true);
  });
  it('a render loop of 1000 loads makes at most one request', async () => {
    const adapter = new CountingAdapter();
    const session = new AdSlotSession(adapter, new AdRequestBudget(), () => 5);
    for (let i = 0; i < 1000; i += 1) await session.load({ show: true, personalized: false });
    expect(adapter.calls).toBe(1);
    expect(session.requests).toBe(1);
  });
});

describe('network trace: request counts per session type', () => {
  const trace: Record<string, { requests: number; status: string }> = {};
  async function run(name: string, context: AdsContext, adapter = new CountingAdapter()) {
    const session = new AdSlotSession(adapter, new AdRequestBudget());
    await session.load(decideAds(context));
    trace[name] = { requests: adapter.calls, status: session.status };
    return { adapter, session };
  }
  it('a paid ad-free session makes zero ad requests', async () => {
    expect((await run('paid_ad_free', ctx({ entitlement: PAID }))).adapter.calls).toBe(0);
  });
  it('a free session with consent makes exactly one', async () => {
    const { adapter, session } = await run('free_consented', base);
    expect(adapter.calls).toBe(1);
    expect(session.status).toBe('filled');
  });
  it('makes none while the plan is loading or unreadable, consent denied or unset, audience undeclared, offline or off', async () => {
    const cases: [string, Partial<AdsContext>][] = [
      ['plan_loading', { entitlement: { status: 'loading', capabilities: [] } }], ['plan_unreadable', { entitlement: { status: 'unavailable', capabilities: [] } }],
      ['consent_declined', { choice: { version: 1, ads: 'declined', personalized: false } }], ['consent_unset', { choice: DEFAULT_CHOICE }],
      ['audience_unknown', { audience: 'unknown' }], ['child_directed', { audience: 'child_directed' }], ['offline', { online: false }], ['provider_off', { mode: 'off' }],
    ];
    for (const [name, patch] of cases) expect((await run(name, ctx(patch))).adapter.calls).toBe(0);
  });
  it('no fill and a failing network collapse without an error and without a retry', async () => {
    const none = await run('no_fill', base, new CountingAdapter('none'));
    expect(none.session.status).toBe('no_fill'); expect(none.adapter.calls).toBe(1);
    const failed = await run('network_error', base, new CountingAdapter('throw'));
    expect(failed.session.status).toBe('error'); expect(failed.adapter.calls).toBe(1);
  });
  it('an upgrade removes the ad at once and nothing can be requested afterwards', async () => {
    const adapter = new CountingAdapter();
    const session = new AdSlotSession(adapter, new AdRequestBudget(0, 99));
    await session.load(decideAds(base));
    expect(session.creative).not.toBeNull();
    session.close();
    expect(session.creative).toBeNull(); expect(session.status).toBe('closed');
    await session.load(decideAds(base));
    expect(adapter.calls).toBe(1);
    trace.upgrade_removal = { requests: adapter.calls, status: session.status };
  });
  it('a request that finishes after close() is dropped', async () => {
    let release: (value: Creative) => void = () => undefined;
    const slow: AdAdapter = { provider: 'Slow', request: () => new Promise<Creative>((resolve) => { release = resolve; }) };
    const session = new AdSlotSession(slow, new AdRequestBudget());
    const loading = session.load({ show: true, personalized: false });
    session.close(); release(creative); await loading;
    expect(session.creative).toBeNull(); expect(session.status).toBe('closed');
  });
  it('writes the trace as evidence', () => {
    const dir = path.join(root, 'docs/evidence/dc062'); mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, 'network-trace.json'), `${JSON.stringify({ note: 'Ad requests counted by AdSlotSession per scenario. The web adapter is local (no network); the native SDK is not installed in this build.', scenarios: trace }, null, 2)}\n`);
    expect(Object.keys(trace).length).toBeGreaterThanOrEqual(12);
    expect(trace.paid_ad_free).toEqual({ requests: 0, status: 'idle' });
  });
});

describe('creatives and click routing', () => {
  it('accepts the test creative and the web inventory ships no production creative', () => {
    expect(creativeProblems(creative)).toEqual([]);
    expect(creative.test).toBe(true);
    expect(PRODUCTION_SPONSORS).toEqual([]);
  });
  it.each([
    ['http link', { href: 'http://example.com/a' }], ['credentials in link', { href: 'https://u:p@example.com/a' }], ['localhost', { href: 'https://localhost/a' }],
    ['not a link', { href: 'javascript:alert(1)' }], ['task data in query', { href: 'https://example.com/a?task=buy-milk' }], ['user id in query', { href: 'https://example.com/a?uid=7' }],
    ['click bait', { title: 'Click here' }], ['reward copy', { body: 'Earn a bonus' }], ['credit copy', { cta: 'Get credits' }], ['too long', { title: 'x'.repeat(61) }], ['empty', { advertiser: '' }],
  ] as const)('rejects %s', (_name, patch) => {
    expect(creativeProblems({ ...creative, ...patch }).length).toBeGreaterThan(0);
  });
  it('routes a click to the creative address only, and refuses an invalid creative', () => {
    const opened: string[] = [];
    expect(routeClick(creative, (href) => opened.push(href))).toBe(true);
    expect(opened).toEqual([creative.href]);
    expect(routeClick({ ...creative, href: 'http://x.example' }, (href) => opened.push(href))).toBe(false);
    expect(opened).toHaveLength(1);
  });
  it('the web adapter serves test creatives only in test mode and nothing in off or empty production', async () => {
    expect(await new SponsoredAdapter('test').request()).toEqual(creative);
    expect(await new SponsoredAdapter('off').request()).toBeNull();
    expect(await new SponsoredAdapter('production').request()).toBeNull();
    expect(await new SponsoredAdapter('production', [creative]).request()).toBeNull();
    expect(await new SponsoredAdapter('test', [], [{ ...creative, test: false }]).request()).toBeNull();
  });
});

describe('web markup', () => {
  const wrap = (node: React.ReactElement) => renderToStaticMarkup(createElement(MemoryRouter, null, node));
  const noop = () => undefined;
  it('labels the ad, names the provider, and offers Ad info and Go ad-free (ADS-01, ADS-03)', () => {
    const html = wrap(createElement(AdView, { creative, provider: 'Direct sponsor', onClick: noop, onInfo: noop }));
    expect(html).toContain('Advertisement'); expect(html).toContain('Direct sponsor'); expect(html).toContain('Ad info'); expect(html).toContain('Go ad-free');
    expect(html).toContain('rel="noopener noreferrer sponsored"'); expect(html).toContain('min-height:96px');
  });
  it('shows the consent card with equal Accept and Reject (PRV-01) only for an undecided free session', () => {
    const asking = wrap(createElement(AdSlotView, { context: ctx({ choice: DEFAULT_CHOICE }), onChoose: noop, adapter: new CountingAdapter() }));
    expect(asking).toContain('Accept ads'); expect(asking).toContain('Reject ads'); expect(asking).toContain('Manage');
    expect(wrap(createElement(AdsConsentCard, { onChoose: noop }))).toContain('never used for ads');
  });
  it('renders nothing at all (no container, no gap) for paid, loading, declined, offline and empty galleries', () => {
    const adapter = new CountingAdapter();
    for (const patch of [{ entitlement: PAID }, { entitlement: { status: 'loading', capabilities: [] } }, { choice: { version: 1, ads: 'declined', personalized: false } }, { online: false }, { contentCount: 0 }, { mode: 'off' }, { audience: 'unknown' }] as Partial<AdsContext>[]) {
      expect(wrap(createElement(AdSlotView, { context: ctx(patch), onChoose: noop, adapter }))).toBe('');
    }
    expect(adapter.calls).toBe(0);
  });
  it('states that task content is never used', () => { expect(AD_INFO_TEXT).toMatch(/never used/); });
});

describe('source guards', () => {
  const adFiles = [...sources(path.join(root, 'apps/web/src/features/ads')), ...sources(path.join(root, 'apps/mobile/src/features/ads'))];
  it('finds the ad sources', () => { expect(adFiles.length).toBeGreaterThanOrEqual(15); });
  it('has no rewarded, interstitial or credit path anywhere in the ad code', () => {
    for (const file of adFiles) {
      const text = readFileSync(file, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|\s)\/\/.*$/gm, '');
      expect(text, file).not.toMatch(/Rewarded|Interstitial|AppOpen|onUserEarnedReward|RewardedAdEventType/);
      expect(text, file).not.toMatch(/referral|entitlement[s]?\/(service|lifecycle)|redeem|grantCredit|mintCredit|ledger/i);
    }
  });
  it('the ad code never reads tasks, lists, notes, voice or command content', () => {
    for (const file of adFiles) {
      const text = readFileSync(file, 'utf8');
      expect(text, file).not.toMatch(/features\/(tasks|voice|command|planner|lists|notes)|useTasks|transcript/);
    }
  });
  it('the slot is mounted exactly once per platform, in the Templates gallery, and on no editing, voice, planning, payment or core screen', () => {
    const screens = [...sources(path.join(root, 'apps/web/src')), ...sources(path.join(root, 'apps/mobile/app')), ...sources(path.join(root, 'apps/mobile/src'))]
      .filter((file) => !file.includes(`${path.sep}ads${path.sep}`) && !file.includes(`${path.sep}__tests__${path.sep}`));
    const mounted = screens.filter((file) => /<AdSlot\b/.test(readFileSync(file, 'utf8'))).map((file) => path.relative(root, file).split(path.sep).join('/')).sort();
    expect(mounted).toEqual(['apps/mobile/src/features/templates/TemplatesScreen.tsx', 'apps/web/src/features/templates/TemplatesGalleryEnd.tsx']);
    for (const file of mounted) expect(readFileSync(path.join(root, file), 'utf8')).toMatch(/<AdSlot placement="templates_gallery_end" contentCount=\{TEMPLATE_CARDS\.length\} \/>/);
  });
  it('the slot is the last child of the Templates page on web and native', () => {
    const native = readFileSync(path.join(root, 'apps/mobile/src/features/templates/TemplatesScreen.tsx'), 'utf8');
    expect(native).toMatch(/<AdSlot [^>]*\/>\s*<\/Page>/);
    expect(readFileSync(path.join(root, 'apps/mobile/app/templates.tsx'), 'utf8')).toMatch(/TemplatesScreen/);
    const page = readFileSync(path.join(root, 'apps/web/src/features/RoutePage.tsx'), 'utf8');
    expect(page).toMatch(/\{route\.id === 'templates' && <TemplatesGalleryEnd \/>\}\s*<\/>/);
  });
  it('no template content exists yet, so the mounted slot is collapsed: zero cards never show an ad', () => {
    for (const file of ['apps/web/src/features/templates/TemplatesGalleryEnd.tsx', 'apps/mobile/src/features/templates/TemplatesScreen.tsx']) {
      expect(readFileSync(path.join(root, file), 'utf8'), file).toMatch(/TEMPLATE_CARDS: readonly unknown\[\] = \[\];/);
    }
    expect(decideAds(ctx({ contentCount: 0 })).show).toBe(false);
  });
  it('web uses one request budget per page session, not one per mount (remounting cannot reset the gap or the cap)', () => {
    const views = readFileSync(path.join(root, 'apps/web/src/features/ads/AdViews.tsx'), 'utf8');
    expect(views).toMatch(/^let budget = new AdRequestBudget\(\);/m);
    expect(views.match(/new AdRequestBudget\(/g)).toHaveLength(2); // the module budget and the test reset only
    expect(views).toMatch(/new AdSlotSession\(adapter, budget\)/);
  });
  it('a paid session cannot reach the SDK: the mobile slot decides before it loads anything, and the SDK type has no rewarded member', () => {
    const sdk = readFileSync(path.join(root, 'apps/mobile/src/features/ads/sdk.ts'), 'utf8');
    expect(sdk).toMatch(/export type AdsSdk/);
    expect(sdk.match(/export type AdsSdk[\s\S]*?\}>;/)![0]).not.toMatch(/Rewarded|Interstitial/);
    const slot = readFileSync(path.join(root, 'apps/mobile/src/features/ads/AdSlot.tsx'), 'utf8');
    expect(slot.indexOf('decideAds(context)')).toBeLessThan(slot.indexOf('prepareAds(sdk)'));
  });
  it('the native SDK is not installed or configured until the owner approves it in DC-064 adSdks; the slot then loads nothing', () => {
    const approved = JSON.parse(readFileSync(path.join(root, 'docs/evidence/dc064/approved-offers.json'), 'utf8')) as { adSdks?: string[] };
    const pkg = JSON.parse(readFileSync(path.join(root, 'apps/mobile/package.json'), 'utf8')) as { dependencies: Record<string, string> };
    const lock = JSON.parse(readFileSync(path.join(root, 'apps/mobile/package-lock.json'), 'utf8')) as { packages: Record<string, unknown> };
    const configured = /'react-native-google-mobile-ads'/.test(readFileSync(path.join(root, 'apps/mobile/app.config.ts'), 'utf8'));
    const installed = 'react-native-google-mobile-ads' in pkg.dependencies || 'node_modules/react-native-google-mobile-ads' in lock.packages;
    if (!(approved.adSdks ?? []).includes('react-native-google-mobile-ads')) {
      expect({ installed, configured }).toEqual({ installed: false, configured: false });
    }
    // The optional require keeps the build and every slot working without the package.
    expect(readFileSync(path.join(root, 'apps/mobile/src/features/ads/sdk.ts'), 'utf8')).toMatch(/try \{[\s\S]*require\('react-native-google-mobile-ads'\)[\s\S]*\} catch \{ return null; \}/);
  });
});
