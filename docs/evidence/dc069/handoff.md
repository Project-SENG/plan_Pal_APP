# DC-069 handoff: organization identity and seat permissions

Owner B (built by C on B's behalf), reviewer C. Base: `main` at 11b35f9. Dependencies DC-007 (identity) and DC-056 (entitlements, not coupled: seats are membership counts).

**Scope: complete in code.** Organizations, memberships, invitations and seat limits, the four-role matrix, tenant-bound endpoints and database-level seat and last-owner guards, with real-PostgreSQL tests. Nothing is simulated or missing for this ticket. Not included (listed in the runbook): email delivery, client UI, rename/delete, organization-paid access.

## Acceptance evidence

| Acceptance | Test (`npm run test:organizations:db`, 24 tests, two API-replica pools) | Result |
| --- | --- | --- |
| Cross-tenant ID substitutions fail | every organization route with a foreign organization id; foreign member/invitation/transfer target paired with the caller's own organization; foreign id answers identically to a made-up id | 404, nothing changed |
| Expired invitations fail | expiry in the past equals an unknown token (same status and body) | pass |
| Replayed invitations fail | second use by another person, by the same person, from the other replica; revoked token | 404 |
| Concurrent last-seat acceptance activates at most one member | 8 simultaneous acceptances over 2 replicas for 1 free seat, 5 rounds; also 4 simultaneous uses of one token | at most 1 success; losers 409 `SEAT_LIMIT_REACHED` and stay pending |
| Last owner cannot leave without transfer | leave, remove, demote refused (409 `LAST_OWNER_REQUIRED`); two owners leaving at once leave one; transfer then leave works; erasure promotes a successor | pass |
| Administration cannot reach task content | owner, admin and billing cannot read, list or delete a member's task; foundation test scans the module for task tables | pass |
| Matrix | each role by action over HTTP; unit table pinned in `tests/foundation/organizations.test.ts` (7 tests) | pass |

Also: contracts regenerated (96 schemas, 50 operations, `docs/architecture/api.yaml`), `deletion-db` classification extended (organization tables follow erasure through foreign keys, no task link), `compat:check` unaffected (migration only adds objects).

## Files

`db/migrations/013_dc069_organizations.sql`, `apps/api/src/modules/organizations/{permissions,service,route}.ts`, `apps/api/src/app.ts`, contract files (`definitions.mjs`, `validation.mjs`, fixtures, tests, generated schema and docs), `tests/organizations-db/*`, `tests/foundation/organizations.test.ts`, `vitest.organizations-db.config.ts`, CI step, `docs/runbooks/organizations.md`.

Notes for the reviewer: the ownership-transfer body field is `new_owner_id` because the API rejects any body field named `user_id` ("ownership is assigned by the server"). Migration 013 deliberately skips 012 (DC-060).
