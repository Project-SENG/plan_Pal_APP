/**
 * DC-062: the rules of non-rewarded advertising. Pure TypeScript: no React, no DOM, no network, no ad SDK.
 * The web app and the native app import this one file (the native app reaches it the same way it reaches the voice
 * audio code), so both platforms apply exactly the same decision.
 *
 * Every rule fails closed. An ad is requested only when ALL of these hold; anything unknown, loading, offline,
 * undeclared or refused means no request at all, and the app works exactly the same without it.
 *
 *  - the placement is the one the visual specification allows (ADS-01) and its screen has content to show;
 *  - the session is a FREE session: the verified entitlement (DC-056) loaded and does not include `ad_free`.
 *    While it loads, or when it cannot be read, no ad is requested (a paid user is never shown or counted);
 *  - the owner declared the app's audience as general (not child-directed);
 *  - the person accepted ads (DC-062 privacy choice; unset and declined both mean none);
 *  - the device is online and the provider is switched on for this build.
 *
 * There is no reward, credit or callback concept anywhere here: an ad event can only change what is on screen.
 */

export type Placement = 'templates_gallery_end';

/** The only placement that exists. ADS-01: one slot at the bottom of the Templates gallery, a browse area, never a work area. */
export const PLACEMENTS: Readonly<Record<Placement, Readonly<{ surface: 'templates'; fixedHeight: number; label: 'Advertisement' }>>> = Object.freeze({
  templates_gallery_end: Object.freeze({ surface: 'templates', fixedHeight: 96, label: 'Advertisement' }),
});

/** Screens that must never show an ad, from the specification (editing, voice, planning, matrix, payment) plus the screens that handle sign-in and privacy. */
export const AD_FREE_SURFACES = Object.freeze([
  'today', 'tasks', 'list', 'task_detail', 'task_editor', 'matrix', 'schedule', 'plan_preview', 'ai', 'voice',
  'plans', 'billing', 'payment', 'wallet', 'settings', 'privacy', 'auth', 'onboarding', 'help',
] as const);

export type EntitlementInput = Readonly<{ status: 'loading' | 'ready' | 'unavailable'; capabilities: readonly string[] }>;
export type Audience = 'general' | 'child_directed' | 'unknown';
export type AdsMode = 'off' | 'test' | 'production';

/** What the person chose. Default and every invalid value: ads unset, personalisation off (PRV-02, PRV-04). */
export type AdsChoice = Readonly<{ version: 1; ads: 'unset' | 'allowed' | 'declined'; personalized: boolean }>;
export const DEFAULT_CHOICE: AdsChoice = Object.freeze({ version: 1, ads: 'unset', personalized: false });

export function parseChoice(raw: unknown): AdsChoice {
  try {
    const value = typeof raw === 'string' ? JSON.parse(raw) as unknown : raw;
    if (typeof value !== 'object' || value === null) return DEFAULT_CHOICE;
    const { version, ads, personalized } = value as Record<string, unknown>;
    if (version !== 1 || (ads !== 'unset' && ads !== 'allowed' && ads !== 'declined')) return DEFAULT_CHOICE;
    // Personalisation can only be on while ads are allowed, and only an explicit true counts.
    return { version: 1, ads, personalized: ads === 'allowed' && personalized === true };
  } catch { return DEFAULT_CHOICE; }
}

export type AdsContext = Readonly<{
  placement: string;
  /** How many content items (template cards) the screen shows. No content, no ad. */
  contentCount: number;
  entitlement: EntitlementInput;
  audience: Audience;
  choice: AdsChoice;
  online: boolean;
  mode: AdsMode;
}>;

export type NoAdReason =
  | 'placement_not_allowed' | 'no_content' | 'entitlement_unknown' | 'paid_ad_free'
  | 'audience_not_declared' | 'audience_child_directed' | 'consent_unset' | 'consent_declined' | 'offline' | 'provider_off';

export type AdDecision = Readonly<{ show: false; reason: NoAdReason } | { show: true; personalized: boolean }>;

export const isPlacement = (value: string): value is Placement => Object.hasOwn(PLACEMENTS, value);

/** A free session: the verified entitlement loaded and has no ad-free capability. Loading and unreadable are NOT free. */
export const isFreeSession = (entitlement: EntitlementInput) => entitlement.status === 'ready' && !entitlement.capabilities.includes('ad_free');

export function decideAds(context: AdsContext): AdDecision {
  if (!isPlacement(context.placement)) return { show: false, reason: 'placement_not_allowed' };
  if (!Number.isInteger(context.contentCount) || context.contentCount < 1) return { show: false, reason: 'no_content' };
  if (context.entitlement.status !== 'ready') return { show: false, reason: 'entitlement_unknown' };
  if (context.entitlement.capabilities.includes('ad_free')) return { show: false, reason: 'paid_ad_free' };
  if (context.audience === 'child_directed') return { show: false, reason: 'audience_child_directed' };
  if (context.audience !== 'general') return { show: false, reason: 'audience_not_declared' };
  if (context.choice.ads === 'declined') return { show: false, reason: 'consent_declined' };
  if (context.choice.ads !== 'allowed') return { show: false, reason: 'consent_unset' };
  if (!context.online) return { show: false, reason: 'offline' };
  if (context.mode === 'off') return { show: false, reason: 'provider_off' };
  return { show: true, personalized: context.choice.personalized };
}

/** The consent card (PRV-01) is offered only where an ad could otherwise show: a free session on an allowed placement, undecided. */
export function shouldAskConsent(context: AdsContext): boolean {
  return decideAds({ ...context, choice: { ...context.choice, ads: 'allowed' }, online: true, mode: 'test' }).show && context.choice.ads === 'unset';
}

/** Google's published sample ad unit ids use this publisher id. They are test inventory and must never ship. */
const GOOGLE_TEST_PUBLISHER = 'ca-app-pub-3940256099942544';
const REAL_UNIT = /^ca-app-pub-\d{16}\/\d{10}$/;

/**
 * Which ad unit to use. test mode: only the given Google test id, whatever was configured (so a developer can never click
 * a production ad by accident). production mode: a configured, well-formed id that is NOT a Google test id; anything else is null (no ads).
 */
export function resolveUnitId(mode: AdsMode, configured: string | null | undefined, testId: string): string | null {
  if (mode === 'off') return null;
  if (mode === 'test') return testId.startsWith(`${GOOGLE_TEST_PUBLISHER}/`) ? testId : null;
  if (!configured || !REAL_UNIT.test(configured) || configured.startsWith(`${GOOGLE_TEST_PUBLISHER}/`)) return null;
  return configured;
}

export function parseMode(value: unknown): AdsMode { return value === 'test' || value === 'production' ? value : 'off'; }
export function parseAudience(value: unknown): Audience { return value === 'general' || value === 'child_directed' ? value : 'unknown'; }

/**
 * Invalid-traffic guard. No automatic refresh, a minimum gap between two requests of one slot and an hourly cap, so a rendering loop or a
 * bug cannot generate a burst of requests that an ad network would read as invalid traffic.
 */
export class AdRequestBudget {
  #times: number[] = [];
  constructor(private readonly minGapMs = 60_000, private readonly maxPerHour = 6) {}
  tryRequest(now: number): boolean {
    this.#times = this.#times.filter(t => now - t < 3_600_000);
    const last = this.#times.at(-1);
    if (last !== undefined && now - last < this.minGapMs) return false;
    if (this.#times.length >= this.maxPerHour) return false;
    this.#times.push(now);
    return true;
  }
}

/** A sponsored creative (web). Plain data: text, an https target and a label. */
export type Creative = Readonly<{
  id: string; advertiser: string; title: string; body: string; cta: string; href: string; test: boolean;
}>;

const BANNED_COPY = /\b(click|tap)\s+(here|now|me)\b|\b(reward|rewards|earn|bonus|coins?|credits?|points?|win|prize)\b|\bwatch\b.*\bto\b/i;
const HOST = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/i;

/** Returns the reasons a creative must not be shown. Empty means acceptable. */
export function creativeProblems(creative: Creative): string[] {
  const problems: string[] = [];
  const text = (field: string, value: string, max: number) => { if (typeof value !== 'string' || value.trim() === '' || value.length > max) problems.push(`${field} must be 1 to ${max} characters`); };
  text('advertiser', creative.advertiser, 60); text('title', creative.title, 60); text('body', creative.body, 120); text('cta', creative.cta, 24);
  if (BANNED_COPY.test(`${creative.title} ${creative.body} ${creative.cta}`)) problems.push('copy invites a click or promises a reward');
  try {
    const url = new URL(creative.href);
    if (url.protocol !== 'https:' || url.username || url.password || !HOST.test(url.hostname) || url.hostname === 'localhost') problems.push('href must be a plain https address');
    if ([...url.searchParams.keys()].some(key => /user|email|owner|task|session|token|uid/i.test(key))) problems.push('href must not carry user or task data');
  } catch { problems.push('href is not a valid address'); }
  return problems;
}

export interface AdAdapter {
  /** Shown as provider attribution next to the ad. */
  readonly provider: string;
  /** null means no fill. Rejecting means a failure. Neither is shown to the person. */
  request(): Promise<Creative | null>;
}

export type SlotStatus = 'idle' | 'filled' | 'no_fill' | 'error' | 'closed';

/**
 * One ad slot's lifecycle, independent of any UI framework. It counts every request it makes (the network trace), refuses when the
 * decision stops allowing ads (upgrade, consent withdrawn), and after `close()` can never request again.
 */
export class AdSlotSession {
  requests = 0;
  status: SlotStatus = 'idle';
  creative: Creative | null = null;
  #closed = false;
  constructor(private readonly adapter: AdAdapter, private readonly budget: AdRequestBudget, private readonly now: () => number = Date.now) {}

  async load(decision: AdDecision): Promise<SlotStatus> {
    if (this.#closed || !decision.show) return this.status;
    if (!this.budget.tryRequest(this.now())) return this.status;
    this.requests += 1;
    try {
      const creative = await this.adapter.request();
      if (this.#closed) return this.status;
      if (!creative || creativeProblems(creative).length > 0) { this.status = 'no_fill'; this.creative = null; }
      else { this.status = 'filled'; this.creative = creative; }
    } catch { if (!this.#closed) { this.status = 'error'; this.creative = null; } }
    return this.status;
  }

  /** Removes the ad at once (upgrade, consent withdrawn, leaving the screen). Nothing can be requested afterwards. */
  close(): void { this.#closed = true; this.status = 'closed'; this.creative = null; }
}

/** Opens a creative's target. Re-checks the address, adds nothing to it, and never reports anything back to the app. */
export function routeClick(creative: Creative, open: (href: string) => void): boolean {
  if (creativeProblems(creative).length > 0) return false;
  open(creative.href);
  return true;
}
