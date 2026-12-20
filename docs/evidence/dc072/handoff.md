# DC-072 handoff: curated template catalog and safe import

```text
Ticket: DC-072 / SCRUM-108. Owner A, reviewer C. Estimate 24 h. Depends on DC-012 (tasks) and DC-013 (matrix).
Base: main at eb59f9d (19 December 2026). Branch: ahmet-dc-072.
Migration: db/migrations/018_dc072_template_imports.sql (one new table). 015 is DC-069 (merged); 016 and 017 are left for the open PRs #88 (DC-070) and #90 (DC-065).
```

## What was built

* **Declarative, validated manifests.** A template pack is a JSON file (`config/templates/<slug>/v<N>.json`, format `planpal-template/1`). The schema is closed at every level (Ajv 2020, `additionalProperties: false`). A manifest can therefore only describe tasks: it cannot carry scripts, hooks, URLs or expressions. Each pack has:
  * 1–30 tasks, a title, notes, an optional duration of 15–480 minutes, and an optional due date (a day offset 0–90 from the chosen start date plus a local `HH:MM`);
  * a category (study, exam or work);
  * access (free or paid);
  * the name of the list it creates.
* **Embedded code is refused** in every text field:
  * markup `<` `>` and backticks;
  * template syntax `{{` `${` `{%`;
  * `javascript:`, `data:`, `vbscript:` and `file:` schemes;
  * control and line/paragraph separator characters (notes may contain line breaks).

  The validator also rejects duplicate task keys, impossible calendar dates and files over 64 KB. Every problem is reported with its file and JSON path.
* **Content version history.** `config/templates/catalog.lock.json` holds the SHA-256 of the canonical JSON of every published version. The rules:
  * A published version can never change; changing it fails `templates:check`, CI and API start-up.
  * Changes ship as a new version with a `changes` note. Earlier versions stay importable by number and are listed in `GET /templates/{id}`.
  * A pack id can't be reused.
  * The lock is append-only: `npm run templates:lock` refuses changed content.
* **Catalog and samples:** three packs, all free (see the decision note below):
  * "Weekly study routine", 7 tasks;
  * "Exam in two weeks", v1 with 10 tasks and v2 with 11 (v2 adds "Ask the tutor" and moves the summary sheet);
  * "Project kickoff in one week", 8 tasks, one of them without a due date.
* **Preview before creation.** `POST /templates/{id}/preview` returns exactly the tasks an import would create, with real due instants for the chosen start date in the profile time zone. It writes nothing.
  * Dates keep the wall time across daylight saving changes.
  * A time that doesn't exist moves forward to the next valid quarter hour.
  * A repeated time uses its first occurrence.
  * The start date must be from today up to 365 days ahead.
* **Entitlement check.** Paid packs show `locked: true` for accounts without a paid plan (DC-058 `currentTier`). Importing one is refused with `429 QUOTA_EXHAUSTED` before anything is written, which is the same paywall answer commands and voice use. This is tested with a paid fixture pack; with a subscriber the same import returns 201.
* **Transactional, idempotent import.** `POST /template-imports` creates the tasks, the list (when none is chosen) and the import record in one transaction. The profile row lock serializes one person's imports.
  * Same key and same request: the same import comes back. Retries, and a 6-way race on one key across two API replicas, create one set.
  * Same key with a different request: `409 IDEMPOTENCY_KEY_REUSED`.
  * A pack that was already imported (and not undone) needs `repeat: true`. Without it the answer is `409 TEMPLATE_ALREADY_IMPORTED` and nothing is created. With it and a new key, a new separate set is created in a new list with a numbered name ("Exam preparation (2)").
* **Imported tasks are ordinary tasks.** You can edit, prioritize, schedule, complete or delete them. They are not sent to AI classification, so an import never spends provider money.
* **Undo (TPL-03).** `POST /template-imports/{id}/undo` removes only the imported tasks nobody has changed: still version 1, open, unscheduled and never classified. Changed tasks are kept and counted. A list the import created is removed only if it ends up empty. A repeated undo returns the stored result.
* **Web `/templates` (screen spec §11):**
  * gallery with category radios and search (TPL-01, TPL-04 "Clear search");
  * preview drawer with start date, target list (a new list or any open list) and the exact task list with due dates and durations (TPL-02);
  * import, then a success banner with "Open list" and Undo for 8 seconds (TPL-03);
  * an "Add another copy" confirmation on a repeat;
  * every refusal ends in "Nothing was added".
* **Erasure and ownership.** `template_imports` cascades with the profile and is registered in the erasure classification and the DC-053 owner-migration table list. A foreign import id is a 404, the same as a missing one (the DC-029 test covers the new routes).

## Decision needed (scope conflict)

The ticket says "locked packs cannot import", but screen spec §11 TPL-01 says "All templates free. No locked cards". I kept both:
* the entitlement mechanism exists and is tested;
* every shipped pack is `free`, so no locked card appears today.

Publishing a paid pack needs a joint product decision. Nothing in this PR changes plan prices or allowances.

## Not included

* TPL-05 "Save as template" (user-made templates) is not in this ticket.
* Mobile (Expo) has no templates screen yet; the API is ready for it.
* Packs are reviewed files in the repo. There is no admin upload; publishing goes through a reviewed PR (runbook).

## Contract (DC-002)

New operations:
* `listTemplates`
* `getTemplate`
* `previewTemplate`
* `listTemplateImports`
* `importTemplate` (201, idempotent)
* `undoTemplateImport`

New schemas: `Template*`, `PlannedTemplateTask`, `LocalDate`. New error code: `TEMPLATE_ALREADY_IMPORTED` (409). The changes are additive, and `compat:check` passes. `api.yaml` and `endpoint-inventory.md` were regenerated (103 schemas, 47 operations).

## Changed files

| File | Change |
|---|---|
| `apps/api/src/modules/templates/manifest.ts` | new: manifest schema and text rules |
| `apps/api/src/modules/templates/catalog.ts` | new: loading, lock check, canonical hash, date math |
| `apps/api/src/modules/templates/route.ts` | new: the six routes |
| `apps/api/src/app.ts` | registers the routes with the shipped catalog (loaded once; invalid catalog stops start-up) |
| `apps/api/src/data/owner-migration.ts` | `template_imports` added to `OWNER_TABLES` (shared file, additive) |
| `config/templates/**` | three packs, four published versions, `catalog.lock.json` |
| `scripts/templates/catalog.mjs`, `package.json` | `templates:check`, `templates:lock`, `test:templates:db` |
| `db/migrations/018_dc072_template_imports.sql` | new table |
| `packages/contracts/**`, `docs/architecture/api.yaml`, `docs/architecture/endpoint-inventory.md` | contract additions and regenerated output |
| `scripts/contracts/test-db.mjs`, `tests/deletion-db/schema-classification.test.mjs` | the new migration and table registered (shared files, additive) |
| `tests/security-db/hardening.test.mjs` | DC-029 id test: fixtures for the two new `{id}` routes; a bodiless POST is sent without a body (shared file, additive) |
| `apps/web/src/features/templates/*` | new: page, model, CSS (existing tokens only) |
| `apps/web/src/features/RoutePage.tsx` | `/templates` uses the new page (shared file, one line) |
| `tests/foundation/templates.test.ts`, `tests/foundation/templates-web.test.ts` | new unit tests |
| `tests/templates-db/templates.test.mjs`, `vitest.templates-db.config.ts` | new PostgreSQL suite (two API replicas) |
| `tests/e2e/templates-live.spec.ts` | new live e2e (built API + PostgreSQL) |
| `.github/workflows/ci.yml` | `templates:check` and `test:templates:db` steps |
| `docs/runbooks/templates.md` | ops notes |

## Evidence

Run locally on Windows 11, Node 24, PostgreSQL 18, at the commit of this PR. Logs are in `logs/`; screenshots of the live e2e are in `screenshots/`.

| Acceptance item | Evidence |
|---|---|
| Malformed manifests and embedded code are rejected | `tests/foundation/templates.test.ts`: broken JSON, oversize, wrong format, missing and unknown fields at every level, 11 code-injection strings in title, notes and summary, bad times and dates, duplicate keys, more than 30 tasks |
| Content version history | the same file: changed, deleted, unpublished and id-reusing versions are refused; formatting is not a content change |
| Locked packs cannot import | `tests/templates-db`: paid fixture pack gives 429 and no rows; the subscriber gets 201 |
| A retry creates one task set | `tests/templates-db`: a retry with the same key, plus a 6-way parallel race on one key, gives one import and one set; key reuse gives 409 |
| A confirmed separate import creates a new set | `tests/templates-db` and `templates-live.spec.ts`: 409 without confirmation and nothing written; with confirmation a second set in "Exam preparation (2)"; 4 parallel unconfirmed first imports on two API replicas give exactly one set |
| Imported tasks remain editable | `tests/templates-db`: edit, prioritize, complete and delete through the normal routes; the live e2e opens the list |
| Preview dates before creation | foundation: Istanbul, New York across both DST changes, year boundary; DB: preview writes nothing and equals the import; e2e: due labels on screen |

| Command | Result |
|---|---|
| `npm run lint`, `npm run typecheck`, `npm run build` | pass |
| `npm test` | 974 passed, 3 skipped |
| `npm run templates:check` | 3 packs, 4 published versions |
| `npm run contracts:check`, `test:contracts`, `compat:check`, `test:identity` | pass (62 contract tests, 94 identity tests) |
| `npm run test:templates:db` | 14 passed |
| all 23 `test:*:db` suites | pass (security 5/5 after the fixture update) |
| `npm run test:e2e` | 109 passed, 2 skipped |

Mutation checks (`logs/mutations.log`); each mutation was caught by the named suite:

| Mutation | Caught by |
|---|---|
| M1 markup allowed in text | 2 foundation tests |
| M2 changed published content accepted | 1 foundation test |
| M3 no idempotent replay | 2 DB tests |
| M4 repeat imports without confirmation | 2 DB tests |
| M5 locked pack imports | 1 DB test |
| M6 undo removes edited tasks | 1 DB test |
| M7 category filter ignored | 1 web test |

## Limits

* Not run: the CI `verify` job on the PR (it runs on push), the staging images, and a real Supabase project (e2e uses the repo's signed-token stand-in).
* The catalog is in memory; changing it needs a deploy.
* Undo is offered for 8 seconds in the UI; the API allows it later as well, and it only ever removes untouched tasks.

## Review fixes (round 1)

Review by Group C on PR #91 (comment 7874132310). The reviewer merged main (DC-069) into the branch as f4b10ee; this round fixes that merge and the migration number.

- Migration renamed `017_dc072_template_imports.sql` → `018_dc072_template_imports.sql` (017 is DC-065, PR #90; 016 is DC-070, PR #88). Header comment updated.
- Merge leftovers fixed, keeping both sides:
  - `apps/api/src/app.ts`: one `createApp(...)` signature carrying `organizations` and `templates`.
  - `packages/contracts/src/definitions.mjs`: one `ErrorEnvelope` and one `statusErrorCodes` 401/403/404/409 set (DC-069 codes + `TEMPLATE_ALREADY_IMPORTED`).
  - `packages/contracts/tests/contracts.test.mjs`: one required-routes line (no repeated routes).
  - `tests/security-db/hardening.test.mjs`: one `ids` map (organization + template ids) and one request `body`.
  - `scripts/contracts/test-db.mjs`: one ordered migration list (…014, 015, 018).
- `api.yaml` and `contracts.schema.json` regenerated with `npm run contracts:build`, not edited by hand.
- Results: `logs/review-round-1.log` (contracts:build/check, templates:check, build, typecheck, lint, npm test 982 passed / 3 skipped, test:contracts 74, contracts DB 39 checks, templates DB 14, security DB 5, organizations DB 40).
- When #88 (016) and #90 (017) merge, the `test-db.mjs` list needs their entries added in order before 018.
