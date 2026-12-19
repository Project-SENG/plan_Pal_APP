# DC-062 handoff: non-rewarded advertising

Owner C, reviewer B. Base: `main` at `11b35f9`. Depends on DC-035 (mobile), DC-041 (visual spec), DC-056 (entitlements, in `main`) and DC-058.

**Honest scope: PARTIAL.** The ad rules, consent, request guard, web sponsored adapter and native AdMob adapter are built and tested. **No real ad can load and no ad appears in any shipped screen**:

- The AdMob SDK (`react-native-google-mobile-ads`) is **not installed**. Installing it changes the native build, the privacy manifest and the store declarations, which the owner must approve (steps in `docs/runbooks/advertising.md`).
- The **Templates gallery does not exist** in web or mobile. ADS-01 is the only allowed placement, so `AdSlot` is a ready component mounted on no screen. This is deliberate: the spec forbids ads on Today, Tasks, Matrix, Schedule, the editor, voice, plan preview and payment.
- No real ad unit, AdMob app id, `app-ads.txt`, store form or device/sandbox run. The test creative and Google's sample unit are the only inventory.
- **Web inventory eligibility is not verified.** The web adapter shows first-party sponsored text only, and the production sponsor list is empty. No ad network was integrated, and none is claimed to be eligible.
- The "network trace" is the request counter of the slot session, not a packet capture, because there is no SDK to capture.

## What was built

| Area | Files |
|---|---|
| Shared rules (web and native) | `apps/web/src/features/ads/core.ts` |
| Web | `sponsors.ts`, `sponsored.ts`, `AdViews.tsx`, `AdSlot.tsx`, `AdsPrivacyPanel.tsx` (in Settings), `useAds.ts`, `choice.ts`, `config.ts`, `runtime.ts`, `entitlement.ts` |
| Native | `apps/mobile/src/features/ads/` (`sdk.ts`, `AdSlot.tsx`, `AdsSettingsSection.tsx` in Settings, `useAds.ts`, `choice.ts`, `config.ts`), `app.config.ts` (`PLAN_PAL_ADS_*`) |
| Docs | `docs/runbooks/advertising.md` (owner activation, placement inventory, rollback), `docs/architecture/advertising-privacy.md` (declarations, owner decisions) |
| Evidence | `docs/evidence/dc062/network-trace.json` (written by the test run) |

## Acceptance, item by item

| Requirement | Result |
|---|---|
| Paid sessions request zero ads | Tested: web request counter 0; native fake SDK never initialised, no banner, no consent card, no container. Real traffic capture: **not possible yet** (no SDK) |
| Free core works with consent denied, no-fill, offline | Tested: slot collapses, no error text, no retry. The app screens do not depend on the slot |
| Test ad render and click routing, no production clicks | Tested: test unit only in test mode; `routeClick` opens only the validated https address; production mode refuses Google test ids and test mode is refused for the production build profile |
| No callback can mint credits | The ad code imports no referral, entitlement-write or ledger code (source scan), and the SDK type has no rewarded, interstitial or app-open member |
| No ads in editing, voice, planning, payment | `decideAds` allows one placement only; a source scan fails if `AdSlot` is mounted in a file that is not a templates screen |
| No task or audio content in targeting | No keywords or content URL are set; the ad code does not import task, voice or command features (scanned) |
| Consent and audience checks, label, attribution, no-fill, upgrade removal | Built and tested (consent card with equal Accept and Reject, "Advertisement" label with provider, Ad info dialog, silent collapse, instant removal on upgrade) |
| Invalid-traffic monitoring | Code guard (no refresh, 60 s gap, 6 per hour). Console monitoring is an owner step in the runbook |
| Actual privacy declarations | `advertising-privacy.md`: what applies if the SDK is installed, marked to be re-read at the pinned version. **Not submitted** |
| Placement inventory, owner activation runbook | In `docs/runbooks/advertising.md` |

## Tests

- `tests/foundation/ads-core.test.ts`: 54 tests (decision matrix, unit ids, budget, creatives, request counts, markup, source guards).
- `apps/mobile/src/features/ads/__tests__/`: 10 slot, 5 settings and 6 build-config tests, each on iOS and Android presets.
- Mutation checks: removing the paid gate, the entitlement-unknown gate or the closed-slot guard each makes tests fail.

## Decisions for the owner

1. Audience: is Plan Pal general-audience? Ads stay off until `PLAN_PAL_ADS_AUDIENCE=general`.
2. Install the SDK now or after the Templates gallery exists.
3. Offer personalised ads at all (the switch exists, default off).
4. Web sponsors or no web ads.
5. Store forms, privacy policy and `app-ads.txt`.

Jest config gained `modulePaths` so shared code from `apps/web` can be transformed by the mobile test run.
