# DC-050 handoff: restore and disaster recovery

Owner B, reviewer A (SCRUM-84). Base: `main` at 55d017e (DC-040, DC-045, DC-046, DC-047 are merged there).
Public publication remains an owner action.

**This ticket is not complete.** The runbook, the restore verifier and two drills exist and pass on a local
PostgreSQL with synthetic data. Nothing was restored on AWS, because DC-044 created no infrastructure. The
acceptance rows below say exactly what is shown and what is not.

## What changed

| File | Purpose |
| --- | --- |
| `docs/runbooks/disaster-recovery.md` | The DR runbook the owner follows: objectives, what is protected, the erasure log, point-in-time restore on RDS, zone and region loss, verification, gaps |
| `scripts/ops/dr-verify.mjs` (`npm run dr:verify -- --log <file>`) | Read-only check of a restored database; the erasure log is mandatory and `--min-profiles` catches an empty target: no erased account has rows, guard trigger present, relations intact, no newer migration, every erasure-log entry present |
| `scripts/ops/dr-drill.mjs` (`npm run dr:drill:logical`, `dr:drill:pitr`) | The two drills. They write a JSON report with timings, RPO, RTO and every invariant |
| `tests/foundation/dr-drill.test.ts` | DB-free tests: arguments, verifier decisions, runbook against the repository, recorded evidence |
| `docs/evidence/dc050/` | Four drill reports (two drills, two data sizes) and the commands log |
| `docs/runbooks/staging.md`, `docs/architecture/account-erasure.md`, `docs/handoff/requirement-test-matrix.md` | Pointers updated now that DC-040 exists |

No application code, migration or API contract changed.

## Acceptance

| Acceptance | State |
| --- | --- |
| Target RPO ≤ 15 min and RTO ≤ 60 min demonstrated or marked missed | **Demonstrated on a local throwaway PostgreSQL 16 with synthetic data only:** point-in-time drill RPO 7.6 to 7.7 s with a 15 s WAL archive timeout, worst RTO 0.5 s (about 1,000 tasks) and 1.6 s (about 98,000 tasks and 24,500 schedule blocks). **The 7.6 to 7.7 s RPO comes from the drill's own 15 s `archive_timeout`, so it is not evidence for RDS (which uploads logs about every five minutes). The RTO counts from the start of the restore: it does not include detection, decision and cutover.** **Not demonstrated on AWS or on real data volume.** The logical drill reports RPO `NOT_DEMONSTRATED` on purpose: a logical backup's RPO is its schedule. |
| Task and block relations intact | Passed in every scenario: no orphan task or schedule block, and the data of accounts that were never erased matches the backup (or the state just before the bad change) row for row, per table. |
| Deleted user data not restored into service | Passed in every scenario, including a restore of an old base backup that still held an account erased later: the replay removes it, a second replay changes nothing, and inserting that account again is refused (PE410). |
| Owner can follow the runbook | Written for AWS. **Not rehearsed on AWS.** |

## Checks run

PostgreSQL 16.13 server binaries (the `embedded-postgres` npm package) and the PostgreSQL 16 client tools on Linux,
run as an unprivileged user. CI uses PostgreSQL 18; the drills do not depend on version-specific behaviour, and
the DB tests in the repository also ran on 16 in earlier tickets, but this drill was **not** run on 18.

| Command | Result |
| --- | --- |
| `node scripts/ops/dr-drill.mjs logical` (6 owners, 200 tasks each) | PASS, RTO 0.5 s |
| `node scripts/ops/dr-drill.mjs logical --owners 50 --tasks 2000` | PASS, RTO 2.7 s |
| `node scripts/ops/dr-drill.mjs pitr` | PASS, 3 restores, RPO 7.7 s (MET), worst RTO 0.5 s (MET) |
| `node scripts/ops/dr-drill.mjs pitr --owners 50 --tasks 2000` | PASS, 3 restores, RPO 7.6 s (MET), worst RTO 1.6 s (MET) |
| pitr drill repeated 8 times | 8 of 8 PASS, RPO 6.9 to 8.1 s (this found and fixed a stale socket lock file between restores) |
| Mutation check: erasure replay switched off in a copy of the logical drill | drill FAILED as it must (253 rows of erased accounts remained) |
| `dr:verify` on a database with an erased account still present | exit 1, `RESTORE NOT VERIFIED`; after the replay, exit 1 became 0 |
| Final checks of the commit | see "Repository checks" below |

## Repository checks

Run on the final tree (Node 22 locally; CI uses Node 24): `npm run build`, `npm run typecheck`, `npm run lint`,
`npm run contracts:check` all clean. `npm test`: 49 files passed, 1 skipped; 856 tests passed, 3 skipped (including the 36
tests of `tests/foundation/dr-drill.test.ts`). `npm run test:deletion:db` (19 tests) passed on PostgreSQL 16 earlier in this work.

## What the drills do

`logical`: seed, erase one account, `backup.sh` (one snapshot), write more rows, erase a second account, export the
erasure log, drop the database, `pg_restore` into a new isolated database, replay the log, verify.

`pitr`: own cluster with WAL archiving, seed, erase one account, base backup, write more rows, erase a second
account, export the log, bulk-delete one owner's tasks (the "bad change"), force a WAL switch, keep writing for 22 s,
`kill -9` the server and delete its data directory. Then three restores from the same base backup and archive:
(1) replay all archived WAL: the writes in the last unarchived segment are lost, and that gap is the measured RPO;
(2) point-in-time restore to just before the bad change: all deleted rows are back and the data equals the state
recorded just before it; (3) base backup only, recovery target `immediate`: the second account is still there until the
erasure log is replayed.

## Not done, and why

| Item | Reason |
| --- | --- |
| Restore on AWS (RDS `restore-db-instance-to-point-in-time`), real `LatestRestorableTime`, real restore duration | No AWS infrastructure exists (DC-044 is documentation and Terraform only). Needs the owner's AWS account and approval of cost. |
| Zone and region failure drills | **Tabletop only** (runbook sections 5 and 8). The Multi-AZ failover was not triggered. **Region loss is not recoverable today:** backups stay in one region and nothing copies them. Owner decision recorded in the runbook. |
| Supabase Auth restore and the re-deletion of erased accounts | Needs the provider project and its admin key. Documented, not run. |
| Real data volume, concurrent load during the restore | Not available. The 98,000-row run is small. No claim about production timing is made. |
| CI for the drills | Not added. `pg_dump` and `pg_basebackup` must match the server version (CI runs PostgreSQL 18 in a service container with older client tools), and the PITR drill needs a non-root PostgreSQL server. A CI job could not be tested here. The DB-free test runs in `npm test`. |
| Measured end-to-end RTO including detection and decision time | Drills measure from the start of the restore. The runbook's 60 minutes must also cover noticing, deciding and cutting over. |

## Owner decisions

Cross-region backup copy (cost), the schedule and retention of the erasure-log export, who holds the Supabase admin
key during an incident, and approval to rehearse on AWS.
