# Mobile and backend version compatibility (DC-051)

Blueprint 16.5: native binaries are versioned independently from backend deployments, people update asynchronously,
and a signed binary cannot be rolled back remotely. This document is the rule set and the compatibility matrix.
Operating steps are in `docs/runbooks/client-compatibility.md`.

## 1. What a client sends

Every mobile API call, and the launch read of the policy, carries two headers.

| Header | Value | Example |
|---|---|---|
| `X-Plan-Pal-Client` | `platform/version[/build]`; platform `ios` or `android`; version `d.d.d`; build digits | `ios/0.1.0/12` |
| `X-Plan-Pal-Api-Contract` | the API contract number the build was made against (`API_CONTRACT` in `apps/mobile/src/features/compat/version.ts`) | `1` |

Version strings only. No account, device or token value is ever in these headers or in the log line made from them
(`client` field of the access log, written only when the header matches the strict pattern).

**No header, or a header that does not match the pattern, means "unknown client" and is always served.** Decision:
the web companion, the test suites, `curl` and every mobile build made before this ticket send no header, and an
older build cannot be told apart from them. Consequence (limit): a build that predates DC-051 can never be blocked
by version; only a build that sends the header can. The web companion deploys with the API, so it needs no policy.
CORS allows both headers (`apps/api/src/modules/identity/boundary.ts`).

## 2. Minimum-version policy

Configuration only, read at API start (`apps/api/src/modules/compat/policy.ts`). A change needs an API restart, not a
client release. Invalid values stop the start and name the variable, never the value.

| Variable | Meaning | Default |
|---|---|---|
| `CLIENT_MIN_VERSION_IOS`, `CLIENT_MIN_VERSION_ANDROID` | lowest version still served, per platform | `0.1.0` (the first native build) |
| `CLIENT_LATEST_VERSION_IOS`, `CLIENT_LATEST_VERSION_ANDROID` | newest published version, advisory; below the minimum is a startup error | the minimum |
| `CLIENT_STORE_URL_IOS`, `CLIENT_STORE_URL_ANDROID` | https store page shown on the update screen | unset |
| `CLIENT_MIN_API_CONTRACT` | lowest contract number still served (1 to the current number) | `1` |
| `CLIENT_BLOCKED_BUILDS` | `ios/0.1.0/7,android/0.1.5`: one build, or every build of one version | empty |
| `FEATURE_FLAGS` | `voice_capture=off,command_assistant=on` | see section 3 |

Answer for an unsupported client, on every `/api/v1` path except the policy read and CORS preflight, before sign-in
is checked and before any data is touched:

```
426 Upgrade Required   Cache-Control: no-store
{ "error": { "code": "UPGRADE_REQUIRED", "message": "...", "requestId": "...",
             "reason": "below_minimum | blocked_build | contract_too_old",
             "platform": "ios", "minimum_version": "0.2.0", "update_url": "https://... | null" } }
```

This keeps the documented envelope `{error:{code,message,requestId}}` and adds fields next to it. It is **not** one of
the 35 DC-002 operations: `UPGRADE_REQUIRED` and `GET /api/v1/client-policy` sit beside the contract as cross-cutting
behaviour (like `/health/*`), so `docs/architecture/api.yaml` is unchanged and the frozen contract diff stays clean.
A client built for a contract number above the one the server serves is served (the backend is deployed first, so that
state is brief).

`GET /api/v1/client-policy` is public, GET only, never cached:

```
{ "contract": {"current": 1, "minimum": 1},
  "platforms": { "ios": {"minimum_version","latest_version","update_url"}, "android": {...} },
  "flags": { "voice_capture": true, "command_assistant": true },
  "client": { "status": "supported | update_required | unknown" } }
```

`client.status` is the server's verdict for the build that asked (it knows the block list); `unknown` when no valid header.

Mobile (`apps/mobile/src/features/compat`):

- `CompatGate` wraps the whole app. On launch and when the app returns to the foreground it reads the policy. An
  unsupported build sees `UpdateRequiredScreen` and **nothing below the gate runs** (no session restore, no API call).
- A `426 UPGRADE_REQUIRED` answer to any later call reaches the same screen through `AccountSession`.
- The screen says what happened, which version is needed, that nothing was lost, and opens the store page. The link
  comes from the server answer, then from `extra.compat` in `app.config.ts`. The default there is
  `https://store-link-not-set.invalid/plan-pal`, a reserved `.invalid` host that the screen treats as "not set": the
  button is disabled and the screen says so. The owner sets `PLAN_PAL_STORE_URL_IOS` and `PLAN_PAL_STORE_URL_ANDROID`
  in the EAS environment (https only; anything else stops the config).
- A policy read that fails (offline, timeout, odd answer) never blocks the app. The first API call is still refused
  with 426 if the build is unsupported. The app does not cache the policy.

## 3. Feature flags

Server-side only, in `FLAG_DEFAULTS`:

| Flag | Guards | Default |
|---|---|---|
| `voice_capture` | `POST /api/v1/transcriptions` | on (shipped) |
| `command_assistant` | `POST /api/v1/commands/interpret` | on (shipped) |

Rules: a flag for something **new** defaults to **off**; a flag for something already shipped defaults to **on**, so a
deploy never removes a feature by accident. An unknown name in `FEATURE_FLAGS` stops the API start (typo protection).
A flag name a client does not know is ignored by the client (`parsePolicy` keeps booleans only), and a client never
sends flags. A switch only disables, and the API answers `503 PROVIDER_UNAVAILABLE`, the code every shipped build
already shows as "you can still work by hand". It is checked after sign-in, so an anonymous caller learns nothing.
Confirming or editing a draft that already exists is never blocked, so no user work is lost.

**Server mitigation** (tested): set `FEATURE_FLAGS=command_assistant=off` to stop one risky feature, or
`CLIENT_BLOCKED_BUILDS=ios/0.1.0/7` to stop one bad build, then restart the API. No client release, no store review.
Limit: in production the variables are Terraform inputs (`client_*`, `feature_flags` in `infra/terraform/platform`),
so the change is a reviewed apply plus a service restart, not a console toggle. `terraform validate` was not run for this
ticket (no provider download possible in the verification environment); CI runs it in `infra-check.yml`.

## 4. Expand / contract rule

While a build is supported, the API and database only expand.

1. **Deploy order**: migrate (expand) first, API second, new client last. Never ship a client that needs an API that is not live.
2. **API responses** may gain fields. They never lose, rename or retype a field an older build reads, never turn a
   required field optional, and an enum only grows (clients ignore unknown values).
3. **API requests** may gain optional fields only; no new required field; every accepted value stays accepted.
4. **Migrations** add: new nullable columns, columns with a default, new tables, new indexes. A removal (drop, rename,
   type change, `SET NOT NULL`, new `NOT NULL` column without default) is a *contract* step. It ships in a later release,
   after the minimum version has been raised above every build that reads the thing, and carries
   `-- contract-approved: <ticket>`.
5. **Rollback of the backend** is safe only if the previous API image runs on the new schema. That holds after an
   expand-only migration and fails after a contract step, which is why contract steps are separate releases.
6. Shipped migrations are never edited (the runner already refuses a changed checksum; the frozen list in
   `tests/compat/previous-build/migrations.frozen.json` adds a test).

**Hazard found while testing (recorded, not fixed here):** the API returns `tasks`, `classifications`, `task_lists`,
`profile_goals` and `profile_responsibilities` rows with `to_jsonb(row)` / `SELECT t.*`, and checks the result against a
closed schema (`additionalProperties: false`). A new column on one of these tables therefore turns every read of it
into `500 INTERNAL_ERROR` on the **currently deployed** API, and also on a rolled-back API. The test
`tests/compat-db/previous-build.test.mjs` (06) proves it. Until those queries project explicit columns, add new data
in a side table, or ship the column together with the serializer change and mark the migration
`-- response-projection: <ticket>`. `lintMigration` (`scripts/compat/lib.mjs`) refuses an unmarked `ADD COLUMN` on
those tables. Tables with no whole-row serializer accepted a nullable column in the replay.

## 5. OTA (over-the-air) boundaries

No OTA channel exists: `expo-updates` is not installed and `eas.json` has no update channel. These rules apply when the
owner adds one, and `apps/mobile/scripts/ota-guard.mjs` already enforces what can be checked without EAS.

- **May go over the air:** JavaScript and bundled assets under `apps/mobile/app` and `apps/mobile/src`, with the same
  runtime version as the build in the field, and not policy-relevant.
- **Needs a new store build:** any change to `package.json` or its lock file, `app.config.ts` (permissions, privacy
  manifest, plugins, runtime policy), `eas.json`, `metro.config.js`, any native folder or plugin, any file this
  guard does not recognise (it fails closed).
- **Needs store review even though it is JavaScript:** consent text and flow, sign-in, account deletion, voice and
  microphone use (`POLICY_PATHS` in the guard). OTA never replaces the review of what users agreed to or what the
  store listing declares.
- **Runtime version:** `runtimeVersion: { policy: 'fingerprint' }` (DC-042). It changes whenever native code or native
  configuration changes, so an update built for another runtime is never delivered to a build in the field. The guard
  also compares the `runtimeVersion` of two DC-042 release manifests per platform and fails when they differ.
- Run the guard before any `eas update`:
  `node apps/mobile/scripts/ota-guard.mjs --base <ref of the build in the field> [--runtime-before <manifest> --runtime-after <manifest>]`.

Limits: the guard works from git paths, not from a real fingerprint calculation (that needs `@expo/fingerprint` and an
EAS project, both owner-side). It is not wired into CI because CI has no "this is an OTA release" declaration to check.
An OTA update is not a rollback tool for a native problem; see the runbook.

## 6. Compatibility matrix

"Tested" means an automated test in this repository, run in CI. Nothing here was tried on a physical device or a store build.

**Clients**

| Client | Sends | Served by default policy | Update screen on 426 | Tested | Not tested |
|---|---|---|---|---|---|
| Web companion | no header | yes, always | no (deploys with the API) | API suites, e2e (existing) | n/a |
| Mobile build made before DC-051 (no header) | no header | yes, cannot be blocked by version | no (the build has no screen) | replay without header (test 02) | a real old binary: none exists in a store |
| Mobile 0.1.0 with DC-051 (`ios/0.1.0/N`, `android/0.1.0/N`, contract 1) | both headers | yes (minimum 0.1.0) | yes | replay with headers; jest on both platform presets; policy and 426 unit tests | physical iPhone and Android phone; store builds |
| Mobile below a raised minimum | both headers | no, 426 `below_minimum` | yes | API test, DB test 04, jest gate test | device |
| One blocked build | both headers | no, 426 `blocked_build`; other builds served | yes | API test, DB test 05 | device |
| Build made for a newer contract than the API | both headers | yes | no | unit test (`client.contract` above current) | n/a |
| Build made for a contract below `CLIENT_MIN_API_CONTRACT` | both headers | no, 426 `contract_too_old` | yes | API test | n/a |

**Backend change types against the previous supported build (mobile 0.1.0, contract 1)**

| Backend change | Old build | Check |
|---|---|---|
| All repository migrations 001 to 007 | works | DB replay 01 (35-operation contract, 16 read profiles, 23 requests per replay) |
| Expand migration: new table, nullable column on a table with no whole-row serializer | works | DB replay 03 |
| New nullable column on `tasks` or `classifications` | **breaks reads (500)** | DB test 06 (recorded hazard); lint refuses it |
| Contract migration (drop a column the build uses) | breaks | DB test 07 fails the replay; lint refuses it |
| Response field removed or retyped, request field newly required, operation removed | breaks | `npm run compat:check`, `npm run test:compat` (negative cases prove it fails) |
| Minimum version raised | old build sees the update screen; no data touched | DB test 04, jest |
| Feature switch off | feature answers 503; other calls work | API test, DB test 05 |

**Flags × client**: the two flags are server-side; a build that does not know a flag ignores it; both default on.
Not tested: flag state read by a future screen (no screen reads flags yet; `parsePolicy` already exposes them).

**What "previous supported build" means today.** No store build exists yet, so the frozen baseline is the mobile source
at `main` 55d017e (version 0.1.0, contract 1): `tests/compat/previous-build/` holds its contract
(`contract.frozen.json`), what it reads (`client-reads.json`, taken from `apps/mobile/src/features/api`) and the
migrations that existed (`migrations.frozen.json`). When the next backend change ships while a build from that baseline
is supported, keep the frozen files; when a new build becomes the oldest supported one, run
`node scripts/compat/freeze.mjs --label "<build>"` and commit the result. Current and prior supported builds are both
covered once two baselines exist (one frozen directory per supported build; today there is one).
