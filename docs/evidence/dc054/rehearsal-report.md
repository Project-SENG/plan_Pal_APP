# DC-054 rehearsal report

**Date:** 18 December 2026 · **Commit rehearsed:** `main` at `008d831` · **Done by:** engineer C's workspace, without store accounts, a device or a signed build.
**Result: PARTIAL.** The walkthrough could be done end to end on paper and the repository's own checks passed. No store step was run, and the package is not complete.

## What this rehearsal was

A desk walkthrough of the owner publishing runbook ([owner-publishing.md](../../runbooks/owner-publishing.md)) against what is really in the repository, plus the commands that can run without accounts. **Nothing was submitted, uploaded or published.** Public publication stays an owner action.

## Walkthrough by step

| Step | Walked? | Result |
|---|---|---|
| 1. Account roles | On paper | Roles are listed. Whether the owner holds each account is **unknown** (checklist C1 to C5). Role names in the consoles are unverified. |
| 2. Build selection | Partly | The build guard refuses to start without the owner's three identifiers and accepts when they are set (log below). No real build, so the commit, checksum and `client-policy` checks could not be run on a real artifact. |
| 3. Upload | No | Needs the accounts and signed builds. |
| 4. Metadata and declarations | Partly | Listing limits pass. Each privacy answer traces to `sdk-privacy-inventory.md` §5. Gaps are named in the checklist (D3 to D8). |
| 5. Production approval | On paper | The approval gate and `public_access` switch are documented in `production.md`. The AWS rehearsal behind them has not run. |
| 6. Failure response | On paper | Containment steps exist (`incidents.md`, `client-compatibility.md`, `disaster-recovery.md`). DR drills ran on a local database only. |

## Commands and results

| Command | Result | Log |
|---|---|---|
| `npm run security:scan` | 1177 files, 0 findings | [security-scan.log](logs/security-scan.log) |
| `node docs/evidence/dc043/check-listing.mjs` | PASS, 8 fields within limits, no banned names, no BLOCKED claims | [check-listing.log](logs/check-listing.log) |
| `node docs/evidence/dc033/check-links.mjs` | 263 links and references, PASS | [check-links.log](logs/check-links.log) |
| `node scripts/release-build.mjs --profile production --dry-run` with no owner identifiers | **Refused** with 3 problems (iOS bundle ID, Android package, EAS project ID). This is the "missing store eligibility is visible" case. | [release-dry-run-no-owner-ids.log](logs/release-dry-run-no-owner-ids.log) |
| Same command with made-up rehearsal values | Preconditions met, nothing sent to EAS | [release-dry-run-rehearsal-ids.log](logs/release-dry-run-rehearsal-ids.log) |
| `npm run compat:check` | Passed: 35 operations, current contract expands the previous supported build | [compat-check.log](logs/compat-check.log) |
| `npx jest release-config` (apps/mobile) | 20 passed | [mobile-release-config-test.log](logs/mobile-release-config-test.log) |

The rehearsal values are not real identifiers and no EAS call was made.

## What the owner would not know today

1. **Exact build and commit:** there is none. The owner cannot yet name what would be submitted.
2. **Access:** nobody has confirmed that the owner holds the Apple, Google, Expo, GitHub, AWS and Supabase accounts.
3. **Assets:** icon PNGs, screenshots and the feature recording do not exist. Links for privacy, support and deletion are not live.
4. **Dependencies:** DC-049 (PR #72), DC-052 (PR #59) and DC-053 are not in `main`.
5. **Declarations:** age rating, export compliance and content rights are not covered by any file. Ads, subscriptions and referrals (DC-055) are a proposal and would change the privacy answers.
6. **Evidence on real infrastructure:** the AWS rehearsal and the DR drill on AWS have not run.

## Blockers

| Blocker | Owner of the fix |
|---|---|
| Merge DC-049, DC-052, DC-053; cut a release commit and tag | C, B, A |
| Create the EAS project and store accounts; set identifiers; build signed candidates | Owner, then C (DC-042) |
| Run the device checklist on both builds | Owner (devices), A (DC-053) |
| Host the privacy, support and deletion pages; write the privacy policy | Owner |
| Capture screenshots and the recording; export icon PNGs | A (DC-043), after a candidate exists |
| Rerun this rehearsal against real accounts and a real candidate | C and the owner |

## Verdict

The owner can **read** a complete publishing procedure and see exactly what is missing. The owner cannot yet **follow** it, because the matched package (commit, signed builds, assets, live links, accounts) does not exist. This ticket should stay open for the real rehearsal after DC-042 and DC-053 produce a candidate.
