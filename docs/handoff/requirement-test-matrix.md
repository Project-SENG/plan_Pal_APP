# DC-034 requirement/test matrix

Each requirement from the blueprint (Jira cards SCRUM-46 to SCRUM-52 and SCRUM-63 to SCRUM-68, and the DC-034 ticket) is paired here with the test or evidence that shows it, and its status on 16 Dec 2026.

**Status words**

| Status | Meaning |
|---|---|
| **PASS** | Measured and met |
| **PARTIAL** | Implemented and tested in code; part of the acceptance is still unproven |
| **NOT RUN** | The check exists or is defined but has not been carried out |
| **BLOCKED** | Waits for an owner or external input |
| **NOT STARTED** | The ticket has no work in the repository |
| **MISSING** | Required but no ticket or work exists |

Any status other than PASS blocks engineering readiness.

## A. Product release gates (blueprint Section 12)

| # | Requirement | Test / evidence | Status | Ticket / owner |
|---|---|---|---|---|
| A1 | Functional gate: all agreed capabilities work together, with real context classification, real scheduling, real microphone voice and manual forms | DC-027 journeys (CI run #197), DC-031 release record | **NOT RUN** (live classification and real-microphone voice unproven) | DC-027, DC-031 · C, B |
| A2 | Classification: 60 frozen labels; ≥28/32 clear holdout; ≥6/8 per quadrant; 8/8 ambiguous handled by clarification; no fabricated evidence | `docs/evaluation/dc025-report.md`, `tests/evaluation/classification/` | **NOT RUN**. Labels not frozen. Only 37/60 reachable with the current code. No funded key. | DC-025 · C, PO/CR |
| A3 | Voice: 24 real commands, ≥2 speakers, desktop and mobile, ≥20/24 correct, 0 unintended writes | DC-025 harness; `docs/evidence/dc027/live-voice-evidence.md` (template) | **NOT RUN** | DC-025, DC-038 · C |
| A4 | Planner: no overlap, no placement after a deadline, gaps respected, deterministic, locks kept, concurrent writes safe, atomic apply | planner-db 7, planner-race-db 40, apply-db 21, schedule-db 7 (DC-031 run at `7a1d7db`) | **PASS** | DC-016, DC-017, DC-026 · B |
| A5 | Visual and usability: every screen group at 390/768/1440, light and dark, keyboard and zoom, PO reviews the real screens, 2 of 3 users complete each journey | DC-028 audit (192 view checks, 0 issues); DC-032 test plan | **NOT RUN**. PO review empty, 3-user test not held. D31-07 open. | DC-028, DC-032 · A |
| A6 | Reliability and operations: no critical defect; staging p95 < 800 ms; 20 s timeout and bounded retries; isolated test DB; fresh setup, backup/restore and live HTTPS voice smoke; release commit and runbook documented | DC-031 release-quality report and defect register | **PARTIAL**. Local checks pass. Staging, HTTPS voice smoke and release commit are missing. | DC-030, DC-031 · C, B |
| A7 | Release decision record filled (SCRUM-52) | DC-031 release decision record | **PASS** as a record: decision BLOCKED, 16 Dec 2026 | DC-031 · B |

## B. Native delivery (blueprint 16.1)

| # | Requirement | Test / evidence | Status | Ticket / owner |
|---|---|---|---|---|
| B1 | Signed iOS IPA/EAS build and Android AAB; dSYM and mapping files | — | **NOT STARTED** | DC-042 · C |
| B2 | Bundle/package IDs and developer accounts settled before signing; credentials in owner stores | `apps/mobile/app.config.ts` reads `PLAN_PAL_*` (DC-035) | **BLOCKED** (owner: Apple and Google accounts, EAS project) | Owner |
| B3 | Physical iPhone and Android phone; minimum/current OS; small and large screens | `docs/evidence/dc035/device-smoke.md`, `docs/evidence/dc038/device-report.md` | **NOT RUN** (no devices) | DC-035, DC-038, DC-053 |
| B4 | Safe areas, keyboard avoidance, native back, interruptions, large text, VoiceOver/TalkBack, secure token storage, recovery deep links | Jest suites on DC-035, DC-036 and DC-038 branches | **PARTIAL** (code and unit tests; no device check; link domain not set) | DC-035, DC-036, DC-038 |
| B5 | Offline: cached data with a stale indicator, text draft only, review on reconnect, no offline audio, purge on logout | — | **NOT STARTED** | DC-039 · A |
| B6 | AI consent before first transfer; denial keeps manual paths; revocation stops jobs | DC-041 branch: `consent.test.ts`, `voice.spec.ts`, `consent.test.tsx` | **PARTIAL** (open PR #48; store declarations BLOCKED on owner) | DC-041 · B |
| B7 | Account deletion in-app and on a public web path; re-auth; revoke sessions; erase; tombstone replay | DC-040 branch: `deletion-db`, `account-deletion.spec.ts` | **PARTIAL** (open PR #47; Supabase key, mail and domain BLOCKED) | DC-040 · B |
| B8 | Email/password baseline identity | DC-003 (main), DC-036 (branch) | **PARTIAL** (web on `main`; native on branch, no real Supabase sign-in) | DC-003, DC-036 |
| B9 | Free core, paid AI/voice subscriptions, non-rewarded ads for Free, referral discounts (Sections 19–21) | DC-008 marks paid classification `manual_required` without entitlement | **MISSING** (no ticket in Jira; DC-056 and DC-065 are referenced in code notes but don't exist) | Owner decision |
| B10 | Owner decides deployment, submission, pricing and release | — | Owner action, outside this ticket | Owner |

## C. Scale, compatibility and operations (blueprint 16.2–16.5)

| # | Requirement | Test / evidence | Status | Ticket / owner |
|---|---|---|---|---|
| C1 | IaC, production rehearsal, environment approval gate | — | **NOT STARTED** | DC-044 · C |
| C2 | Durable queue and jobs: bounded, retry-safe, no stale overwrite | DC-002 `jobs` table; DC-041 cancels queued jobs on revoke | **NOT STARTED** (no worker) | DC-045 · C |
| C3 | Owner-indexed queries, partition rehearsal | — | **NOT STARTED** | DC-046 · B |
| C4 | Observability, alerts, failure drill | Request IDs on errors (DC-031); D31-04 IDs repeat | **NOT STARTED** | DC-047 · C |
| C5 | Distributed quotas, metering, cost model at 100k/1m/10m | In-memory per-instance limits (DC-029, I-10) | **NOT STARTED** | DC-048 · B |
| C6 | Capacity certification (5,000 RPS for 60 min, 10,000 RPS stress) | Local sample only, 100 tasks (DC-031) | **NOT STARTED**. Target capacity **UNVERIFIED**; no 10M claim is allowed. | DC-049 · C |
| C7 | Restore and DR: RPO ≤ 15 min, RTO ≤ 60 min, no resurrected accounts | Local Compose backup/restore PASS (DC-031); erasure replay (DC-040); DC-050 drills and runbook ([disaster-recovery.md](../runbooks/disaster-recovery.md), `docs/evidence/dc050/`) | **PARTIAL**: RPO and RTO met in a local synthetic drill only (RPO set by a 15 s archive timeout, RTO from restore start); not run on AWS | DC-050 · B |
| C8 | Mobile/backend compatibility, minimum-version policy, no native downgrade | [compatibility-matrix.md](compatibility-matrix.md) | **PARTIAL** (matrix here; policy and tests are DC-051) | DC-051 · B |
| C9 | Production security verification | DC-029 hardening (branch); DC-031 security suite | **NOT STARTED** (DC-052) | DC-052 · B |

## D. DC-034 acceptance

| # | Requirement | Test / evidence | Status |
|---|---|---|---|
| D1 | Both native candidates install and pass real-device core flows | — | **NOT RUN** (no candidates, no devices) |
| D2 | Build manifest matches source and backend compatibility | [manifest.json](manifest.json) is reproduced from git by `build-manifest.mjs --check` | **PARTIAL** (source matched; no build IDs exist) |
| D3 | Owner access works | — | **NOT RUN** (owner accounts not set up or not recorded) |
| D4 | Release assets and declarations have evidence | [store-dossier.md](store-dossier.md) | **PARTIAL** (privacy inventory only; no listing assets) |
| D5 | All critical defects closed | DC-031: 0 critical open in tested scope; D31-07 blocks release | **NOT RUN** at release scope |
| D6 | Four current specifications, visual references, this matrix | [README §4](README.md#4-specifications-and-visual-references) | **PARTIAL** (hashes as recorded on 3 Nov; owner confirms they are current) |
| D7 | Actual free-core, paid-AI, ad and budget evidence | Free core: DC-027 manual journey | **PARTIAL**. Free core proven; paid AI, ads and budget have no evidence (B9, C5). |
| D8 | Visual approval honored; implementation visual QA and live cost gates pass | DC-028 | **NOT RUN** |
| D9 | Signed engineering readiness record | [README §9](README.md#9-signatures) | **NOT SIGNED**, because readiness is not reached |
| D10 | Owner handoff exercise | — | **NOT RUN** (planned for DC-054) |
