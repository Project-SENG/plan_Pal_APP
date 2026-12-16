# DC-040 — Account erasure and public request flow

Branch `arda-dc-040`, based on `arda-dc-036` (`cc10925`). First tested commit `b69d4f18b8b13f86944dbae9bb7c9e15e615e463`; review round 1 tested commit `68de8612aba53e1fb7e5fb96609daeced8ac584b`. Owner B, reviewer A.

The design, retention map and restore procedure are in [docs/architecture/account-erasure.md](../../architecture/account-erasure.md).

## Behavior

- **In-app deletion, web:** the "Delete account" section is on `/account`. It explains what is deleted and what is kept. It asks for the password and for a confirmation checkbox. A separate, memory-only auth client signs in again to get the proof, so the stored session is never replaced. After a `202`, this browser signs out and clears its storage, then opens `/account-deleted`.
- **In-app deletion, native:** the "Delete account" section is in Settings. `NativeIdentity.deleteAccount` does the same steps. On success, the secure store and the account cache are cleared and the sign-in screen shows the outcome.
- **Public web path:** `/delete-account` gives the same acknowledgment for every email. The emailed `/delete-account/confirm#token=…` link deletes the account after one button press. Retrying with the same token replays the same idempotency key. `/delete-account/receipt?id=…#token=…` shows the status. Tokens stay in the URL fragment and are removed from the address bar. The sign-in page footer links to `/delete-account`.
- **Server:** the lifecycle is `requested -> sessions revoked -> processing -> provider account deleted -> data erased -> completed`. Every session is revoked first through `revokeAllSessions`. If any request token still verifies, the flow stops with `503` and erases nothing. Data is erased in one transaction across every table that has `owner_id`, including queued and running `jobs`. A zero-rows check runs before commit. A tombstone blocks the owner from coming back. The audit trail holds events and row counts, with no personal data.
- **Access:** once a deletion is confirmed (`processing`), the API refuses the account with 401, even if the provider account still exists. Only the in-app deletion request can be retried.
- **Deployment:** set `TRUSTED_PROXIES` wherever a reverse proxy fronts the API (`uniquelocal` for the Caddy staging setup), or all visitors share one rate limit.
- **Recovery:** `npm run jobs:account:erasure` finishes receipts left in `processing` after a provider outage. It also removes public requests not verified within 7 days, and expired links. `npm run db:erasure:export` and `npm run db:erasure:replay` reapply the erasure log after a restore.

## Endpoints and migration

- The DC-002 contract operations are now implemented. The contract is unchanged; `contracts:check` reports 77 schemas and 35 operations.
  - `POST /api/v1/account/deletion` (`requestAccountDeletion`)
  - `POST /api/v1/account/deletion-requests` (`requestPublicDeletion`)
  - `POST /api/v1/account/deletion-requests/verify` (`verifyPublicDeletion`)
  - `GET /api/v1/account/deletion-requests/{receipt_id}` (`getDeletionReceipt`)
- `db/migrations/004_dc040_account_erasure.sql` adds:
  - receipt channel, idempotency key and `updated_at`;
  - the token redemption key;
  - `account_erasure_tombstones` and `account_erasure_audit`;
  - the `block_erased_owner` trigger and `dc040_replay_erasures()`.
- `scripts/contracts/test-db.mjs` now expects four migrations.
- `infra/supabase/dc040-account-lookup.sql` is owner-applied, and only to the Supabase project. It is not an application migration.
- CI runs `npm run test:deletion:db`.

## Verification

| Check | Result |
| --- | --- |
| Root `lint`, `typecheck`, `test`, `build` | Pass. Test files 31 passed, 1 skipped (32). Tests 554 passed, 3 skipped (557). |
| `contracts:check`, `test:contracts` | Pass. 77 schemas, 35 operations; 50 tests. |
| `test:contracts:db` | 39 checks passed. Migrations 001–004 applied and replayed. |
| `test:integration` | 12 files, 265 tests passed. |
| `test:identity` | 7 files, 79 tests passed, including the new `account-erasure.test.mjs`. |
| `test:identity:db`, `profile`, `tasks`, `availability`, `planner`, `apply`, `schedule`, `classification` DB suites | 35, 10, 8, 6, 7, 21, 7 and 23 tests passed. |
| `test:deletion:db` (new) | 8 tests passed against local PostgreSQL, with loopback Supabase Auth, admin and mail stand-ins. |
| `test:e2e` | First run: 46 passed, 1 failed, 3 skipped. All 6 new `account-deletion.spec.ts` tests passed. The failure was `voice.spec.ts:122` (DC-020): the fake microphone gave "The recording could not be used". DC-040 has no code on that path, and the same test failed once during development. Rerun on the same commit: 47 passed, 3 skipped. |
| `typecheck:mobile` | Pass. |
| Mobile Jest, iOS and Android presets | 16 suites. 121 passed, 3 skipped (124). The skips are the existing DC-035 Android back-button cases under the iOS preset. |

Logs are in [logs/](logs/). Paths are scrubbed to `<repo>`. The database URL and password do not appear in them.

## Acceptance mapping

| Acceptance item | Proof |
| --- | --- |
| Both request paths work | `deletion-db`: in-app lifecycle to `completed`, and public request, email, confirm and receipt. `account-deletion.spec.ts`: web pages for both paths. `identity-navigation.test.tsx` and `identity.test.ts`: native Settings flow. |
| Other users cannot request deletion for a target | `deletion-db`: B's session with A's proof answers `401`. Naming `owner_id` answers `422`. Stale (>5 min) or invalid proofs answer `401`. In every case, no receipt is written and both accounts are intact. The public path mails only the account address and answers the same for unknown emails. Receipt reads need the receipt-scoped token, and a wrong token answers `404`. |
| Deleted data absent from active stores | `deletion-db`: zero owned rows in every table with `owner_id`, while the other owner's counts are unchanged. Audit row counts match the counts before erasure, including `queued_jobs_cancelled`. |
| Account cannot sign in | `deletion-db`: the provider user is gone, password sign-in fails, and all three tokens (phone, browser, re-authentication) answer `401`. Inserting the profile again raises `PE410`. A surviving session stops the flow before any erasure. |
| Restore rehearsal reapplies tombstones | `deletion-db`: a pre-erasure copy is restored and the exported log is replayed. 3 accounts are erased, the replay is idempotent, an unrelated owner is untouched, and the export holds no personal data. |
| Retention exceptions disclosed | Retention map in `account-erasure.md`. The same text appears on the public page and in the web and native sections. It covers backups until expiry, the anonymous receipt and audit, and app-store subscriptions. The emails repeat the subscription exception. |

## Owner-blocked and not run

- **Supabase project:** `SUPABASE_SECRET_KEY` and the lookup function. The admin calls are verified only against a loopback stand-in. The handling of `sb_secret_` keys in `Authorization` needs a live check.
- **Mail:** a real mail relay and sender (`DELETION_MAIL_URL`, `DELETION_MAIL_TOKEN`, `DELETION_MAIL_FROM`).
- **Public domain:** the domain (`PUBLIC_WEB_ORIGIN`) and the store-listing link to `/delete-account`.
- **Retention periods:** the backup schedule and retention, and the receipt retention period.
- **Job schedule:** scheduling `jobs:account:erasure` (DC-030/DC-044).
- **Backup drill:** a provider backup and restore drill (DC-030/DC-050).

Without these settings, deletion answers `503`. Nothing is faked in production code.

## Decisions for shared review

These are listed in `account-erasure.md`, "Shared decisions":

1. Re-authentication uses the `amr` claim, at most 5 minutes old, from a memory-only client.
2. The in-app request is synchronous, and a job finishes it after an outage.
3. Owner tables are discovered from the live schema.
4. Tombstones are SHA-256 of the owner UUID, with no foreign key.
5. The public path gives the same answer for every email, using a service-role-only lookup.
6. Rate limits are kept in memory, per instance.
7. Mail goes through a generic HTTPS relay.
8. The sign-in footer links to `/delete-account`.

## Limits

- Rate limits are per API instance.
- A receipt stays `processing` until the job runs after a provider outage. The API refuses the account meanwhile. On the public path the provider still accepts a sign-in until the job runs, and background jobs already queued for the owner are not stopped until erasure.
- If the Supabase Auth project is restored from a backup, deleted provider accounts must be deleted again by the owner's runbook.
- `voice.spec.ts` is flaky under load. It is pre-existing DC-020 behavior and outside this ticket.

## Review round 1

Tested commit `68de8612aba53e1fb7e5fb96609daeced8ac584b`. Full text of the decisions: [account-erasure.md](../../architecture/account-erasure.md), "Review round 1 decisions". The migration `004_dc040_account_erasure.sql` did not change.

### Blocking

1. **Non-password accounts.** Password is the only sign-in method. Web: `apps/web/src/features/identity/AuthScreen.tsx`, `client.ts:22`. Native: `apps/mobile/src/features/identity/identity.ts`, `runtime.ts:46`, `apps/mobile/app/sign-in.tsx`. There is no OAuth, magic link, OTP, SSO or anonymous sign-in call. New guard `tests/identity/sign-in-methods.test.mjs` fails when a client calls any other Supabase Auth method (checked by adding a `signInWithOAuth` call: it failed). It also checks that the server refuses OAuth, SSO, anonymous and recovery sessions as re-authentication. Owner-blocked: keep other providers and anonymous sign-ins disabled in the Supabase project.
2. **Workers and storage.**
   - No application code inserts `jobs` yet. The purge deletes queued and running jobs with everything else in one transaction, after it locks the profile row. A worker write that is in flight finishes first and is then purged. A write after the purge updates 0 rows, and inserts fail (`PE410` for the profile, `23503` for children). The trigger alone covers only `user_profiles`; the foreign keys from every owner table to `user_profiles` block child rows. The schema test checks that every erase table reaches `user_profiles`.
   - Tests in `tests/deletion-db/erasure.test.mjs`: a running and a queued job are both removed (`queued_jobs_cancelled` is 2); late inserts into `user_profiles`, `jobs`, `tasks`, `task_lists`, `plan_proposals`, `command_drafts` and `execution_records` are refused; a worker transaction held open during erasure makes the erasure wait, and its write is then erased.
   - Storage: the app stores no files. DC-020 keeps recordings in memory only (`docs/architecture/voice-transcription.md`, `apps/api/src/modules/transcription/route.ts`). New guard `tests/identity/no-file-storage.test.mjs` fails if code starts using object storage or writing files.
3. **Every table classified.** `tests/deletion-db/schema-classification.test.mjs` reads the migrated schema. Every table and view must appear in one map as erase, retain or exempt, with a reason. Every person-linked column must be declared: `owner_id`, `user_id`, `created_by`, member, token and email style names, and foreign keys to `user_profiles` or `auth`. Retained tables list their full column set. Erase tables must be keyed by `owner_id`. Checked by changing the map: the test failed.
4. **Shared plans.** The schema has no sharing, membership, contribution or push-token table. Decision: a person's data is theirs only, and erasure removes all of it. The same schema test fails if a sharing-style table appears. Rule recorded for when sharing is built: own items are erased; the author link on another person's item is cleared, and the content stays only if it holds no personal data; the new table gets its own test.

### Clarifications

- **Rate limits.** The per-instance, in-memory limits stay and are listed as an owner-blocked limit (a shared limiter). One cheap part is now shared: at most 3 verification mails an hour per request, counted in `account_erasure_audit` (`MAX_VERIFICATION_MAILS_PER_HOUR`, `erasure.ts`). The answer stays the same. Test: 8 requests over two separate instances send 3 mails; mail resumes after the hour.
- **Confirmation links.** Single-use, stored as SHA-256 only, purpose-bound. The confirm link lasts 30 minutes (`VERIFY_TOKEN_MINUTES`). The read-only receipt link lasts 30 days and can be read many times. Unverified requests are removed after 7 days. This was already true; no code change. Tests: "rejects unknown and expired tokens, confirms once, replays the same key and refuses another".
- **Supabase Auth restore gap.** Not automated. It needs the live admin key and a verified list endpoint. Design is in `account-erasure.md`; it stays in the owner's restore runbook. `db:erasure:export` gives the digests.
- **Provider deleted, purge failed.** Changed in `erasure.ts`: the purge failure now rolls back, writes `stopped` with step `data_erase`, and answers `202` with state `processing` (before, it was an unhandled error). `jobs:account:erasure` repeats the purge automatically; scheduling it is owner-blocked (suggested: every 15 minutes). Test: a failing delete trigger, then `resumePending()` completes it.
- **"A session survived".** The flow stops before any erasure. The API answers `503`; the receipt stays `requested`; the web section shows "Account deletion is unavailable right now. Nothing was deleted. Try again later." A retry with the same key resumes. The job does not pick up `requested` receipts.
- **Tombstones.** Pseudonymous, not anonymous. Added to the retention map: kept for the longest backup retention plus 30 days; no job deletes them; the owner sets the backup retention.
- **Public path time target.** Seconds when the provider is reachable. After an outage, within 15 minutes of recovery with the job schedule above. One month is the legal outer limit.
- **Flaky e2e.** `voice.spec.ts:122` is a DC-020 follow-up. No GitHub issue was created.
- **Not tested:** device and native builds. Add it to the release checklist. `test:e2e` and the mobile suites were not rerun: no web or mobile file changed in round 1.

### Round 1 results

| Check | Result |
| --- | --- |
| `lint`, `typecheck` | Pass. |
| `npm test` | Test files 31 passed, 1 skipped (32). Tests 554 passed, 3 skipped (557). |
| `test:identity` | 9 files, 82 tests passed (was 79; +3: sign-in methods 2, file storage 1). |
| `test:deletion:db` | 2 files, 17 tests passed (was 8; +9: 5 schema classification, 3 worker and purge, 1 mail cap). |
| `test:identity:db`, `profile`, `tasks`, `availability`, `planner`, `apply`, `schedule`, `classification` DB suites | 35, 10, 8, 6, 7, 21, 7 and 23 passed. |
| `test:integration` | 12 files, 265 tests passed. |
| `test:contracts:db`, `contracts:check` | 39 checks passed; 77 schemas and 35 operations. |

Logs: [logs/review1-*.log](logs/). Paths are scrubbed to `<repo>`.
