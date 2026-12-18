# DC-051 · Mobile and backend version compatibility

The fields follow the blueprint handoff template.

| Field | Value |
|---|---|
| Ticket and specification version | DC-051. Owner B, Reviewer A, estimate 14 h. Blueprint 16.5 (build and release compatibility). |
| Single final outcome | Current and prior supported mobile builds remain safe across a backend deployment. **Reached in code and tests for the one baseline that exists** (mobile source 0.1.0 at `main` 55d017e, contract 1). No store build, no physical device and no real OTA channel exist, so field behaviour is **not** shown. |
| Repository, base commit and branch | Project-SENG/plan_Pal_APP, branch `arda-dc-051`, created from `origin/main` 55d017e (contains DC-017, DC-022, DC-042, DC-044). Code commit 9554378. Not pushed, no PR opened. |
| Upstream contract/design versions | DC-002 contract (35 operations, 77 schemas), DC-017 and DC-022 replay rules, DC-042 `runtimeVersion` policy `fingerprint`, Expo SDK 58.1.4 (unchanged pins). |
| Changed paths and migrations | **No migration.** API: `apps/api/src/modules/compat/{policy,route}.ts`, hooks in `app.ts`, `boundary.ts` (public policy path, CORS headers), `access-log.ts`, `server.ts`. Mobile: `apps/mobile/src/features/compat/*`, `session.ts`, `identity.ts`, `errors.ts`, `app/_layout.tsx`, `app/settings.tsx`, `app.config.ts`, `scripts/ota-guard.mjs`. Checks: `scripts/compat/*`, `tests/compat`, `tests/compat-db`, `tests/foundation/client-compat.test.ts`. Config: `.env.example`, `compose.staging.yaml`, `infra/staging.env.example`, `infra/terraform/platform/{api,variables}.tf`, `.github/workflows/ci.yml`, `package.json`. Docs: `docs/architecture/client-compatibility.md`, `docs/runbooks/client-compatibility.md` (plus short pointers in `incidents.md`, `mobile-release-builds.md`). |
| Commands and results | `docs/evidence/dc051/verification.json`; logs in `docs/evidence/dc051/logs/`. |

## What was built

1. **Version check.** Mobile sends `X-Plan-Pal-Client: platform/version/build` and `X-Plan-Pal-Api-Contract`. The API refuses a build below the per-platform minimum, a blocked build, or a contract below the served minimum with `426 UPGRADE_REQUIRED` (existing error envelope plus `reason`, `platform`, `minimum_version`, `update_url`), before sign-in and before any data access. Missing or malformed header is always served (web, tests, builds made before this ticket). Public `GET /api/v1/client-policy` returns minimums, latest versions, store links, flags and the caller's verdict. Only version strings are logged.
2. **Mobile update screen.** `CompatGate` wraps the app: policy read on launch and on foreground; a 426 on any call reaches the same screen. Nothing below the gate runs on an unsupported build. The store link comes from the server or from `extra.compat`; the default is a marked placeholder on the reserved `.invalid` host, which the screen refuses to open (button disabled, message says the link is not set). Offline never blocks the app.
3. **Flags and server mitigation.** `voice_capture` and `command_assistant` (shipped, default on); new flags must default off. `FEATURE_FLAGS=...=off` answers 503 `PROVIDER_UNAVAILABLE` for that one route after sign-in; `CLIENT_BLOCKED_BUILDS` blocks one build. Both are environment settings plus an API restart; no client release.
4. **Expand/contract.** Frozen previous-build contract, read profile and migration list (`tests/compat/previous-build`). `npm run compat:check` and `npm run test:compat` fail on a removed or retyped field the build reads, a newly required request field, a removed operation, an edited shipped migration, a contracting migration, and a new column on a whole-row-serialized table. `npm run test:compat:db` replays 23 requests of the old build on real PostgreSQL (see below).
5. **OTA boundaries.** Documented; `apps/mobile/scripts/ota-guard.mjs` fails an OTA declaration for native, build-config or policy-relevant paths (and unknown paths), and compares DC-042 manifest runtime versions. Run on this very change it correctly says the change needs a store build (`logs/ota-guard-this-change.log`).
6. **Documents.** Compatibility matrix and policy: `docs/architecture/client-compatibility.md`. Corrective-release playbook and runbook: `docs/runbooks/client-compatibility.md`.

## Review round (migration lint, update screen, policy setting)

- **Migration lint.** `lintMigration` now parses each `ALTER TABLE` into its actions. These four, which the old lint passed, are refused: `ALTER TABLE tasks ADD probe text;`, `ALTER TABLE "tasks" ADD COLUMN probe text;`, `ALTER TABLE tasks DROP notes;`, `ALTER TABLE consents ADD probe text NOT NULL;`. Valid forms still pass: `ADD CONSTRAINT`, `ADD PRIMARY KEY`, `ADD FOREIGN KEY`, `ADD UNIQUE`, `ADD COLUMN` on a table that is not whole-row serialized, `NOT NULL` with a `DEFAULT`, and migrations 001 to 008.
- **Update screen clears in the same session.** When a policy check answers "supported", the gate clears the unsupported state (`clearUpgradeRequired`). An unreachable or erroring policy never clears it. This covers a minimum set by mistake and then lowered.
- **`CLIENT_LATEST_VERSION_*` below `CLIENT_MIN_VERSION_*`** is now a startup error naming the setting only. It used to be raised silently to the minimum.
- **Merge repair.** The merge of `main` left `apps/api/src/server.ts` with a stray duplicate `const app = createApp({ database, clientPolicy,` line (parse error, lint failed). Removed the duplicate, kept `clientPolicy` in the one real call; DC-048's `usage` is unchanged.

## Review round with main merge

- **Main merged.** `main` (now with DC-039, PR #62) is merged into this branch. The only text conflict, `apps/mobile/src/features/identity/identity.ts`, keeps both the `nativeCompat` and the offline imports.
- **Renamed request schema.** DC-039 added an optional `idempotency_key` to `POST /tasks`, so the request schema became `TaskCreateRequest` and `compat:check` failed with "request changed from TaskCreate to TaskCreateRequest". `diffContracts` now compares a changed request or response schema name by content, with the same expand/contract rules as for an unchanged name. A rename alone passes. A new required field, a field that becomes required, a removed field and a retyped field still fail. A schema that appears or disappears is still reported. New tests in `tests/compat/compat.test.mjs` cover each case (9 added, 27 in file).
- **Policy reaches the server.** New `tests/foundation/client-policy-boot.test.ts` boots the built server with `CLIENT_MIN_VERSION_IOS`, `CLIENT_LATEST_VERSION_IOS` and `FEATURE_FLAGS` set and reads them back from `GET /api/v1/client-policy`. It fails if `server.ts` stops passing `clientPolicy` to `createApp`.
- **Proof.** With the old `scripts/compat/lib.mjs` 10 tests in `tests/compat` fail (8 of the new rename tests, plus the two existing whole-contract tests, because the old code reports the real rename); with `clientPolicy` removed from `createApp({ database, clientPolicy, ...})` the boot test fails with `expected '0.1.0' to be '7.8.9'`. Both files were restored and compared by hash.

## Acceptance criterion → actual evidence

| Criterion | State | Evidence |
|---|---|---|
| Old supported build still works after migration | **Met for the one baseline that exists.** The DB replay of mobile 0.1.0's calls (me, task create/patch/priority/list/get/delete, availability, plan propose and idempotent apply, manual block, schedule read, consent read/grant, command interpret/edit/idempotent confirm) returns the same statuses and the fields the build reads, after all migrations 001 to 007 and after an extra expand migration, with and without the new headers. The same replay fails after a contract migration. No migration was added by this ticket, so "after migration" means the existing seven plus the synthetic expand and contract probes. | `logs/compat-db.log` (7 of 7), `logs/compat-unit.log` (16 of 16) |
| Unsupported version sees an actionable update screen | **Met in jest on the iOS and Android presets; not on a device.** | `logs/mobile-jest-compat.log` (54 of 54): screen text, store button, disabled placeholder, gate on launch, gate on a 426 from any call, offline never blocks |
| Server mitigation tested | **Met.** Block one build, switch one feature off, raise a minimum; each proves other builds, other features and manual work still run, and that the provider is not reached. | `logs/api-unit.log` (19 of 19), `logs/compat-db.log` tests 04 and 05 |
| Rollback does not assume native downgrade | **Met in the plan.** Recovery is: contain on the server, pause rollout (owner), ship a higher build, raise the minimum. The runbook says what it does not do. Rolling the API back is safe only after expand-only migrations; the one case found where it is not is recorded below. | `docs/runbooks/client-compatibility.md` sections 2 and 4 |

## Finding the owner and reviewer A should look at

Adding a nullable column to `tasks` or `classifications` makes every read of them fail with `500` on the deployed API, because
those queries return whole rows (`to_jsonb(row)`, `SELECT t.*`) and the result is validated against a closed schema.
The same happens to a rolled-back API image after such a migration. Proved by `tests/compat-db` test 06 (not fixed; it is
outside this ticket and touches DC-008 and DC-011 code). The migration lint refuses an unmarked column add on
`tasks`, `classifications`, `task_lists`, `profile_goals`, `profile_responsibilities`, written as `ADD COLUMN x`, `ADD x` (COLUMN is optional in PostgreSQL), with a quoted or schema-qualified table name (`"tasks"`, `public.tasks`, `"public"."tasks"`), with `IF EXISTS`, `ONLY` or `IF NOT EXISTS`, and as any one of several comma-separated actions in one `ALTER TABLE`. The replay does not read `task_lists`, `profile_goals` or `profile_responsibilities` rows (no goals or lists are created), so those three are on the lint list because of the code, not because a run failed. Recommended follow-up: project explicit columns.

## Limits and what stays owner-blocked

- **What the migration lint still does not cover.** It reads `ALTER TABLE` statements and a few global keywords as text; it does not run SQL. Not covered: `ADD CONSTRAINT` / `ADD UNIQUE` / `ADD CHECK` / `ADD FOREIGN KEY` (they can reject writes an older build still sends, and they pass the lint on purpose), `CREATE UNIQUE INDEX`, new triggers, `ALTER COLUMN ... SET DEFAULT`, `UPDATE` / `DELETE` of existing rows, `CREATE OR REPLACE` of views or functions, enum changes (`ALTER TYPE`), and SQL built inside `DO $` blocks or `EXECUTE` strings. A new column on a table that is not in the whole-row list is not flagged unless it is `NOT NULL` without a `DEFAULT`. Review by a person still decides those.
- **Cold launch waits for the policy request.** Every cold launch shows "Checking for updates…" until the policy answers or times out (up to 5 s on a weak network) before the app renders. The gate could render the app at once and check in the background; left as a possible follow-up, not changed here.
- **`voice_capture=off` answers 503 only after the audio body is parsed** (`preValidation`), so a phone still uploads the whole recording before it is told the feature is off.
- **No store build, no real device, no real store review, no real OTA.** The update screen was not seen on a phone. No EAS call was made. `expo-updates` is not installed; the OTA rules are documented and the guard is a path check, not an `@expo/fingerprint` run. The guard is not in CI (nothing in CI declares an OTA release).
- **"Previous supported build" is the 0.1.0 source baseline**, not a store binary. One frozen baseline exists; keeping current and prior builds at once needs one frozen directory per supported build (`scripts/compat/freeze.mjs`).
- **Builds without the header cannot be blocked by version** (web, tests, builds made before this ticket). The web companion deploys with the API.
- **Flags are server-side and read at start.** Changing them needs an API restart (production: a Terraform variable change and apply). No screen reads flags yet.
- **Terraform not validated here.** New variables `client_*` and `feature_flags` (default empty) were added to `infra/terraform/platform`; a `terraform init` inside a container could not fetch the providers in this environment, so `terraform validate` and `terraform test` were not run (CI `infra-check.yml` does).
- **Playwright e2e not run:** no web code changed. The API change that can reach web is the extra CORS allow-list headers and the unchanged behaviour for requests without the header, covered by `tests/foundation/client-compat.test.ts` and the DB replay without headers.
- `docs/evidence/dc002/database.json` is rewritten by `npm run test:contracts:db`; it was restored to its committed state and is not part of this change.
- Owner actions: set `PLAN_PAL_STORE_URL_IOS` / `_ANDROID` (EAS) and `CLIENT_STORE_URL_IOS` / `_ANDROID` (API); decide the first real minimum version; test the screen on both phones; review and apply the Terraform variables; run store-console steps. Public publication stays an owner action.
