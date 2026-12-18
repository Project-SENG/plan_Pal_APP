# Account erasure and public request flow (DC-040)

A person can delete their account in the app (web and native) or, without signing in, through the public web page. Both paths end in the same server-side lifecycle. The lifecycle is recorded per receipt in an audit trail that holds no personal data.

## Lifecycle

```
requested -> sessions revoked -> processing -> sign-in account deleted -> owned data erased -> completed
```

| Step | In-app request | Public request |
|---|---|---|
| Proof of identity | Signed-in session plus a fresh password sign-in of the same account, at most 5 minutes old (`amr` claim, `REAUTHENTICATION_MAX_AGE_SECONDS`). | Single-use link emailed to the account address. It is valid for 30 minutes and bound to its purpose. Only its SHA-256 hash is stored. |
| Session revocation | `revokeAllSessions` (Supabase global sign-out, DC-036). Both request tokens must then fail verification. If any token still verifies, or the provider cannot be reached, the receipt stays `requested`, a `stopped` audit event is written and nothing is erased (`503`). | The provider account is deleted, which removes every session and refresh token. `accountExists` must then answer "no" before any data is erased. |
| Provider account | `DELETE /auth/v1/admin/users/{id}`, then the API checks that the account is gone. If this fails, the receipt stays `processing`. `npm run jobs:account:erasure` finishes it later. | Same. |
| Data erasure | One transaction. It locks the profile row, counts owned rows, writes the tombstone, deletes `user_profiles` (cascades) and then every table that has an `owner_id` column, read from the live schema. It checks that zero owned rows remain; otherwise it rolls back. | Same. |
| Queued work | `jobs` rows are owned rows. Queued and running jobs are deleted in the same transaction. Their count is recorded as `queued_jobs_cancelled`. A worker that later writes for the owner fails: the tombstone trigger rejects a new `user_profiles` row (`PE410`, mapped to `401`). | Same. |
| Receipt | `202 DeletionReceipt`. If mail is configured, a receipt-status link is emailed (valid 30 days). | The verification email also contains the receipt-status link. |

The flow never erases data while the account can still sign in or still has a live session.

A public request sends its email after the response, so response time does not show whether an account exists. If the process stops in between, the person asks again.

## Endpoints (DC-002 contract, unchanged)

| Method | Path | Auth | Notes |
|---|---|---|---|
| POST | `/api/v1/account/deletion` | Account JWT + `reauthentication_token` | Idempotent per owner and `idempotency_key`. |
| POST | `/api/v1/account/deletion-requests` | Public | Always `202` with the fixed acknowledgment. Limited per IP (5 per 15 minutes) and per email digest (3 per hour). |
| POST | `/api/v1/account/deletion-requests/verify` | Public, emailed token | The same token with the same key replays the receipt. The same token with another key answers `409`. |
| GET | `/api/v1/account/deletion-requests/{receipt_id}` | Receipt-scoped bearer token | Every mismatch answers the same `404`. |

Web pages: `/delete-account`, `/delete-account/confirm#token=…`, `/delete-account/receipt?id=…#token=…`, `/account-deleted`, and the "Delete account" section on `/account`. Tokens travel in the URL fragment, so they never reach servers or logs. The page removes the fragment from the address bar after reading it. Native: the "Delete account" section in Settings.

## Migration `004_dc040_account_erasure.sql`

- `account_deletion_receipts`: `channel`, `idempotency_key`, `updated_at`; unique `(owner_id, idempotency_key)`.
- `deletion_verification_tokens`: `idempotency_key` of the redemption.
- `account_erasure_tombstones(owner_digest, receipt_id, erased_at)`: the erasure log. `owner_digest` is the SHA-256 of the owner UUID.
- `account_erasure_audit(receipt_id, event, detail)`: lifecycle evidence with row counts only.
- Trigger `block_erased_owner` on `user_profiles` and the function `dc040_replay_erasures()`.

## Retention map

| Store | What happens at erasure | Kept afterwards | Personal data kept |
|---|---|---|---|
| `user_profiles`, `profile_goals`, `profile_responsibilities`, `task_lists`, `tasks`, `classifications`, `classification_history`, `classification_inputs`, `availability`, `schedule_blocks`, `plan_proposals`, `command_drafts`, `execution_records`, `consents`, `jobs`, and any later table with `owner_id` | Deleted in the erasure transaction. | Nothing. | None. |
| Supabase Auth user, sessions and refresh tokens | Deleted through the admin API before data erasure. | Whatever the provider keeps under its own terms (owner to confirm). | Provider-side only. |
| `account_deletion_receipts` | `owner_id` set to `NULL`, `state='completed'`. | Receipt ID, channel, dates. Retained as compliance evidence; the owner sets the period. | None. |
| `account_erasure_audit` | New events appended. | Event names, steps and row counts. | None. |
| `account_erasure_tombstones` | One row written. | Kept for the longest backup retention plus 30 days (owner sets the backup retention; until then nothing deletes a tombstone). No job removes tombstones. | Pseudonymous, not anonymous: an unsalted SHA-256 of the owner UUID. It matches a UUID that is already known, for example in a backup, and cannot be reversed to an email. It is kept on purpose, to stop a restore from bringing the account back. |
| `deletion_verification_tokens` | Unused confirmation links deleted. | Hashes until expiry; then the job removes them. | None (hashes only). |
| Unverified public requests | Not erased: nothing was confirmed. | Removed by the job after 7 days. | Owner UUID until removed. |
| Database backups | Not edited. | Until they expire under the owner's backup schedule (owner-blocked). | Yes, until expiry. A restore replays the erasure log (below). |
| Device storage (web `sessionStorage`/`localStorage`, native secure store) | Cleared by the client after a successful request. | Nothing. | None. |
| App-store subscriptions | Not cancelled. Both the UI and the emails say so. | Store-side. | Store-side. |

### Restore rehearsal

1. Before and after each backup, run `npm run db:erasure:export -- <file>`. Keep the latest export with every backup, and keep it longer than the backup.
2. After a restore, run `npm run db:erasure:replay -- <file>`. It loads every tombstone and calls `dc040_replay_erasures()`. That deletes each restored account the log names and closes its receipts. It can run more than once.
3. The trigger then stops any request still in flight from recreating an erased owner.

`tests/deletion-db` rehearses this. It copies the database before any erasure (`CREATE DATABASE … TEMPLATE`, standing in for a backup) and erases three accounts. It exports the log, replays it into the copy, and checks that zero owned rows remain. A second replay must change nothing, and an unrelated owner must be untouched. The DC-050 drills (`npm run dr:drill:logical`, `dr:drill:pitr`) repeat this with a real backup, a lost server and a point-in-time restore on a local PostgreSQL, and `npm run dr:verify` checks a restored database. A restore on the real provider (AWS) is still to do; see `docs/runbooks/disaster-recovery.md`.

## Configuration (server only, owner-supplied)

| Variable | Purpose |
|---|---|
| `SUPABASE_SECRET_KEY` | The project's secret (service-role) key. The API uses it only for the admin user API and the lookup function. It is never sent to a browser, and it is never used for request authentication (DC-003 keeps the publishable key). |
| `DELETION_MAIL_URL`, `DELETION_MAIL_TOKEN`, `DELETION_MAIL_FROM` | An HTTPS mail relay that accepts `POST {from,to,subject,text}` with a bearer token. |
| `PUBLIC_WEB_ORIGIN` | The origin used in emailed links. It must use HTTPS, except on loopback. |
| `TRUSTED_PROXIES` | Reverse proxies in front of the API: IPs, CIDR ranges, `loopback` or `uniquelocal`. Unset trusts nothing, so rate limits use the connecting address. Behind a proxy that is not listed, every visitor shares one limit. A hop count or `/0` range is refused at startup. |

Every group is optional. A group that is only partly set fails startup and names the variables, never their values. If the admin key is missing, in-app deletion answers `503`. If admin, mail or origin is missing, the public paths answer `503`. Nothing is faked.

The project administrator must apply `infra/supabase/dc040-account-lookup.sql` to the Supabase project, not to the application database. Only `service_role` can execute it.

## Shared decisions (to confirm with reviewer A)

1. **Re-authentication is a fresh password sign-in proven by the `amr` claim** (at most 5 minutes old) and sent as `reauthentication_token`. Clients use a second, memory-only auth client, so the stored session is never replaced.
2. **In-app deletion is synchronous where possible.** The `202` receipt is `completed` on success, or `processing` after a provider failure. The `jobs:account:erasure` command finishes `processing` receipts. Scheduling it is a deployment task (DC-030/DC-044).
3. **Owner tables are discovered from the live schema** (every base table with `owner_id`, except receipts). A future owner table is therefore erased without a code change, and the zero-rows check proves it.
4. **Tombstones use SHA-256 of the owner UUID** and have no foreign key, so they still apply to a restore that predates the receipt.
5. **Public requests give one answer for every email.** The account lookup runs through a service-role-only SQL function in Supabase. Mail delivery failures are audited, not reported to the requester.
6. **Rate limits are per API instance and held in memory** (same as DC-020). A shared limiter is owner infrastructure and stays an owner-blocked limit. One part does not depend on it: at most 3 verification mails an hour per request, counted in the database (`MAX_VERIFICATION_MAILS_PER_HOUR`), so a victim's inbox is bounded however many instances run.
7. **The mail provider is a generic HTTPS relay.** The owner chooses the provider; the API holds no provider SDK.
8. **The web footer of the sign-in page links to `/delete-account`.** This is the public path that store listings can point to.

## Review round 1 decisions

- **Sign-in methods.** The web and native clients offer email and password only (`apps/web/src/features/identity/AuthScreen.tsx`, `client.ts`; `apps/mobile/src/features/identity/identity.ts`, `runtime.ts`; `apps/mobile/app/sign-in.tsx`). Password re-authentication therefore covers every account. `tests/identity/sign-in-methods.test.mjs` fails if a client calls any other Supabase Auth method, and checks that the server refuses OAuth, SSO and anonymous sessions as re-authentication. Owner-blocked: in the Supabase project, keep other providers and anonymous sign-ins disabled.
- **Workers and late writes.** No application code inserts `jobs` yet. A worker may only write through `owner_id`, and every owner table reaches `user_profiles` by foreign key. Erasure deletes queued and running jobs and all other rows in one transaction, after locking the profile row. A worker write in flight finishes first, and the purge then removes it. A worker write after the purge finds no job row (0 rows updated) and any insert fails (`PE410` for the profile, `23503` for children). A worker must treat 0 rows or `23503` as "cancelled" and stop. `tests/deletion-db` covers a running job, a write held open during erasure, and late inserts into each kind of owner table.
- **Stored files.** The app stores none. DC-020 keeps recordings in memory only (`voice-transcription.md`, "No raw audio in storage"; `apps/api/src/modules/transcription/route.ts`). `tests/identity/no-file-storage.test.mjs` fails if code starts using object storage or writing files, so a file deletion step must be added first.
- **Every table classified.** `tests/deletion-db/schema-classification.test.mjs` reads the migrated schema. It fails for an unclassified table, for a person-linked column (`owner_id`, `user_id`, `created_by`, member, token and email style names, or a foreign key to users) that is not declared, for an erase table not keyed by `owner_id` or not reaching `user_profiles`, and for a new column on a retained table.
- **Shared plans.** The schema has no sharing, membership or contribution tables. A person's data is only theirs, so erasure removes everything. The same test fails if such a table appears. Rule for when sharing is built: the person's own items are erased; where they contributed to another person's item, the author link is cleared and the content stays only if it holds no personal data; the new table gets its own test.
- **Confirmation links.** Single-use, stored only as SHA-256 hashes of 32 random bytes, and bound to a purpose. The confirm link expires after 30 minutes (`VERIFY_TOKEN_MINUTES`). The read-only receipt link works for 30 days (`RECEIPT_TOKEN_DAYS`) and can be read more than once. Unverified requests are removed after 7 days. Tokens travel in the URL fragment.
- **Purge fails after the provider account is deleted.** The purge transaction rolls back, so nothing is half erased. The API still answers `202` with state `processing`, and the audit trail records `stopped` with step `data_erase`. The person cannot retry (their account and sessions are gone), so `npm run jobs:account:erasure` repeats the purge. Scheduling it is owner-blocked; run it at least every 15 minutes.
- **A session survived revocation.** The flow stops before any erasure or provider deletion. The API answers `503`, the receipt stays `requested`, and the web section shows "Account deletion is unavailable right now. Nothing was deleted. Try again later." Retrying with the same idempotency key resumes. The job does not pick up `requested` receipts.
- **Completion time.** In-app and verified public requests complete inside the request when the provider is reachable (seconds). After a provider outage, completion waits for the job (target: within 15 minutes of the provider recovering, with the schedule above). Backups expire under the owner's schedule. The legal outer limit is one month.
- **Supabase Auth restore gap.** Not automated. The replay would need to list every `auth.users` id through the admin API, hash each, match the tombstones and delete matches. That needs the live admin key and a verified list endpoint, so it stays in the owner's restore runbook. `npm run db:erasure:export` provides the digests to match.
- **Flaky e2e.** `voice.spec.ts:122` (fake microphone: "The recording could not be used") passes on rerun and has no DC-040 code on its path. It is a DC-020 follow-up; no issue has been created.

## Scheduling `jobs:account:erasure`

Nothing in the repository runs the job; the deployment must.

- Command, from the repository root with the API environment loaded: `npm run jobs:account:erasure`. It builds `@plan-pal/domain` first, then runs the job.
- Needs: `DATABASE_URL`, `SUPABASE_URL` and `SUPABASE_SECRET_KEY`. Without the admin key it exits with code 1 and names the missing variables. It needs no mail settings.
- Interval: every 15 minutes. It is safe to run more than once and at any time, and it prints counts only. A failed run (exit code 1) must alert the owner, because accounts stay `processing` until a run succeeds.
- Does: finishes `processing` receipts (provider delete, then purge) and removes public requests never verified within the retention window.
- Only one copy needs to run. A second concurrent copy is harmless: each purge locks the profile row.
- Example crontab entry (placeholder path): `*/15 * * * * cd /srv/plan-pal && npm run jobs:account:erasure`.
- The repository has no staging compose file yet (`compose.yaml` is local PostgreSQL only). When DC-030/DC-044 add one, add this job as a scheduled service there and set `TRUSTED_PROXIES=uniquelocal` on the API service if the reverse proxy runs in the same Docker network.

## Owner-blocked

- Supabase: only the email provider enabled; other sign-in providers and anonymous sign-ins disabled.
- A shared rate limiter for the public routes (the per-instance limits stay).
- Release checklist: no device or native build was tested for DC-040.
- The real Supabase project: `SUPABASE_SECRET_KEY` and the lookup function. The admin calls have been verified only against a loopback stand-in. Supabase's handling of the new `sb_secret_` keys in the `Authorization` header needs a live check.
- A real mail provider and sender domain (`DELETION_MAIL_*`).
- The public domain (`PUBLIC_WEB_ORIGIN`) and publication of the public page in the store listings.
- The backup schedule and retention period, and the receipt retention period.
- A schedule for `npm run jobs:account:erasure` (see "Scheduling" above) and the matching alert.
- `TRUSTED_PROXIES` for the real proxy (`uniquelocal` for a proxy in the same Docker network), set in the staging and production compose files.

## Limitations

- After a provider outage, a receipt stays `processing` until the job runs. The API answers 401 for that account meanwhile, on every route except the in-app deletion retry. The public path has no user session to revoke, so the provider itself still accepts a sign-in until the job deletes the account. Residual risk: someone who holds that person's password can obtain a provider session in that window, but the API refuses it, so no data is readable or writable. The window ends when the job runs (15 minutes). Mitigation: if the job is down, the owner disables or deletes the provider user in the Supabase dashboard. No automatic disable step is built: it needs a verified admin call against the live project, which cannot be tested locally.
- Data is erased only after the provider account is confirmed deleted. A tombstoned owner with a live provider account can therefore only appear if the Supabase Auth project itself is restored from a backup. The API then answers that account with `401`, and a public request for it is acknowledged without action. The owner's restore runbook must delete such accounts again. The erasure log gives the digests to match.
