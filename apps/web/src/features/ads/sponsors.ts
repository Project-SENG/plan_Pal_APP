import type { Creative } from './core';

/**
 * DC-062 web inventory: first-party sponsored placements, bundled with the app. No third-party ad script, no ad network request,
 * no cookie. A creative here is text and an https link only.
 *
 * TEST creatives are served only in test mode and say so in their copy. PRODUCTION creatives are added by the owner when a real
 * sponsor agreement exists; the list ships empty, so a production build shows nothing (no fill) until then.
 * Web ad networks (for example AdSense) are NOT used: whether a signed-in task app qualifies for their inventory was not
 * verified, and it is not claimed. See docs/runbooks/advertising.md.
 */
export const TEST_SPONSORS: readonly Creative[] = Object.freeze([
  Object.freeze({
    id: 'test-sponsor-1', advertiser: 'Example Sponsor (test)', title: 'Test advertisement',
    body: 'This is a test ad. It is shown only in test builds.', cta: 'Visit sponsor', href: 'https://example.com/plan-pal-test-ad', test: true,
  }),
]);

export const PRODUCTION_SPONSORS: readonly Creative[] = Object.freeze([]);
