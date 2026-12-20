# DC-062 handoff: non-rewarded advertising

Owner C, reviewer B. Base: `main` at `11b35f9`. Depends on DC-035 (mobile), DC-041 (visual spec), DC-056 (entitlements, in `main`) and DC-058.

**Honest scope: PARTIAL. No ad appears in any shipped screen yet.** The ad rules, consent, request guard, web sponsored adapter and native AdMob adapter are built and tested:

- **The AdMob SDK is not installed (review round 2).** Round 1 added `react-native-google-mobile-ads` 17.6.1; the DC-064 launch gate (now on main) refuses an ad SDK that the owner has not approved in `adSdks`, and there is no such decision yet, so it was removed with its Expo plugin. The adapter loads it optionally, so every native slot collapses until it is added back (steps in `docs/runbooks/advertising.md`). It has never run on a device: every native ad test uses a fake SDK.
- **`AdSlot` is mounted** as the last child of `/templates` on web (`TemplatesGalleryEnd`) and native (`app/templates.tsx`, reachable at `/templates` and not yet in the native menu). **No template content exists**, so the gallery has zero cards and ADS-01 keeps the slot collapsed. An ad can only appear once a templates ticket ships cards. The spec forbids ads on every other screen.
- No real ad unit, AdMob app id, `app-ads.txt`, store form or device/sandbox run. The test creative and Google's sample unit are the only inventory.
- **Web inventory eligibility is not verified.** The web adapter shows first-party sponsored text only, and the production sponsor list is empty. No ad network was integrated, and none is claimed to be eligible.
- `network-trace.json` is the `AdSlotSession.requests` counter written by a test, **not a network capture**. Real traces wait for a device build and a gallery with cards (runbook step 6).
- **The native consent interplay** (the app's own card, then Google's `gatherConsent`) has not been tested on a device.

## What was built

| Area | Files |
|---|---|
| Shared rules (web and native) | `apps/web/src/features/ads/core.ts` |
| Web | `sponsors.ts`, `sponsored.ts`, `AdViews.tsx`, `AdSlot.tsx`, `AdsPrivacyPanel.tsx` (in Settings), `useAds.ts`, `choice.ts`, `config.ts`, `runtime.ts`, `entitlement.ts` |
| Native | `apps/mobile/src/features/ads/` (`sdk.ts`, `AdSlot.tsx`, `AdsSettingsSection.tsx` in Settings, `useAds.ts`, `choice.ts`, `config.ts`), `app.config.ts` (`PLAN_PAL_ADS_*`, SDK plugin and app IDs) |
| Templates page with the slot | `apps/web/src/features/templates/TemplatesGalleryEnd.tsx` (rendered by `RoutePage`), `apps/mobile/src/features/templates/TemplatesScreen.tsx`, `apps/mobile/app/templates.tsx` |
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
| Actual privacy declarations | `advertising-privacy.md`: what applies once the SDK is approved and installed, to be re-read at the pinned version. The app's own manifest and SDK inventory are unchanged. **Not submitted** |
| Placement inventory, owner activation runbook | In `docs/runbooks/advertising.md` |

## Tests

- `tests/foundation/ads-core.test.ts`: 57 tests (decision matrix, unit IDs, budget, creatives, request counts, markup, source guards). The mount guard now requires exactly one mount per platform, in the Templates page, as its last child.
- `apps/mobile/src/features/ads/__tests__/`: 10 slot, 5 settings and 7 build-config tests, each on iOS and Android presets. `privacy-manifest.test.ts` pins the SDK and its plugin.
- Web uses one request budget per page session, like native, so a remount cannot reset the 60 s gap or the 6/hour cap.
- Mutation checks: removing the paid gate, the entitlement-unknown gate or the closed-slot guard each makes tests fail.

## Decisions for the owner

1. Audience: is Plan Pal general-audience? Ads stay off until `PLAN_PAL_ADS_AUDIENCE=general`.
2. Accept the PARTIAL scope: no ad can show until template content exists.
3. Offer personalised ads at all (the switch exists, default off).
4. Web sponsors or no web ads.
5. Store forms, privacy policy and `app-ads.txt`.
6. Approve the Google Mobile Ads SDK for the app (DC-064 `adSdks` in `docs/evidence/dc064/approved-offers.json`). Until then it is not installed and no native ad can load.

Jest config gained `modulePaths` so shared code from `apps/web` can be transformed by the mobile test run.
