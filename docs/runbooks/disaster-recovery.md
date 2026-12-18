# Disaster recovery runbook (DC-050)

For the owner or on-call engineer. Targets: **RPO ≤ 15 minutes** (most data you may lose) and **RTO ≤ 60 minutes**
(time from the decision to restore until the service is safe to reopen). Nothing here has been run on AWS yet:
DC-044 created no infrastructure. The procedures in sections 4 and 5 are written against the Terraform in
`infra/terraform` and must be rehearsed once the rehearsal environment exists (section 9).

## 1. The one rule: an erased account never comes back

Every restore, from any source, is followed by the same two steps before the service reopens:

1. Replay the erasure log (section 3) so accounts erased after the backup are erased again.
2. Run `npm run dr:verify -- --log erasure-log.json` (section 6). The log is mandatory: without it an old backup that still holds an account erased later could pass. If it prints `RESTORE NOT VERIFIED`, do not reopen.

## 2. What is protected, and how

| Data | Protection in the design | Restore tool |
| --- | --- | --- |
| Tasks, lists, schedule blocks, profiles, consents, jobs (RDS PostgreSQL) | RDS automated backups: 14 days in production, 1 day in rehearsal (`backup_retention_period`). Point-in-time recovery inside that window. Production is Multi-AZ. | `aws rds restore-db-instance-to-point-in-time`, or the logical `backup.sh` / `restore-verify.sh` tools |
| Erasure log (`account_erasure_tombstones`) | Lives in the same database, so a restore brings back only the tombstones that existed then. **Keep an export outside the database** (section 3). | `npm run db:erasure:export` / `db:erasure:replay` |
| Sign-in accounts (Supabase Auth) | The identity provider's own backups, outside AWS and outside this repository. | Provider console. See section 7. |
| Secrets, images, infrastructure | Terraform and the image repository rebuild them. Secret values are set by hand (`infra/environments.md`). | `terraform apply`, deploy workflow |
| Job queue (SQS) | Not a store of record. After a restore, inspect the dead-letter queue. Messages created after the restore point describe writes that no longer exist. | AWS console |

AWS says that RDS uploads transaction logs to S3 every five minutes, so a point-in-time restore can lose roughly the
last five minutes ([AWS: restoring a DB instance to a point in time](https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/USER_PIT.html)).
Read the real figure with `LatestRestorableTime` (section 4) and record it in every drill.

## 3. The erasure log

`account_erasure_tombstones` stores the SHA-256 of each erased owner ID, never an email or content
(`docs/architecture/account-erasure.md`).

- **Export after every erasure batch and before every backup:** `npm run db:erasure:export -- erasure-log.json`.
  Store the file next to the backups in encrypted storage and **keep it longer than any backup it covers**.
- **After every restore:** `npm run db:erasure:replay -- erasure-log.json`. It loads the entries and calls
  `dc040_replay_erasures()`. Running it twice changes nothing.
- A restore from a point after the last export is fine for erasures the restored database already contains. The
  export is what covers erasures that happened *after* the restore point.

If the newest export is older than the newest erasure, the gap cannot be recovered from the database: take the
erasure receipts from support records and re-request those deletions. Record the gap in the incident notes.

## 4. Procedure A: bad change or data damage (point-in-time restore)

Use when a migration, a bug or a person damaged data but the database server is fine. The restore creates a **new**
instance and leaves the damaged one alone.

1. Stop writes: scale the API and worker services to zero (`aws ecs update-service --cluster planpal-<env> --service <service> --desired-count 0`).
2. Pick the restore time: the last moment known to be good, in UTC. Check it is inside the window:
   `aws rds describe-db-instances --db-instance-identifier planpal-<env> --query "DBInstances[0].[LatestRestorableTime]"`.
3. Restore to a new instance:

       aws rds restore-db-instance-to-point-in-time \
         --source-db-instance-identifier planpal-<env> \
         --target-db-instance-identifier planpal-<env>-restore \
         --restore-time 2026-12-18T09:00:00Z \
         --db-subnet-group-name <subnet group of planpal-<env>> \
         --vpc-security-group-ids <database security group> \
         --no-publicly-accessible

   Use `--use-latest-restorable-time` instead of `--restore-time` for server loss. Wait for status `available`
   (`aws rds wait db-instance-available`).
4. Replay the erasure log and verify, from a host that can reach the instance (a one-off task in the app subnets;
   never open the database to the internet):

       DATABASE_URL=<restored instance> npm run db:migrate
       DATABASE_URL=<restored instance> npm run db:erasure:replay -- erasure-log.json
       DATABASE_URL=<restored instance> npm run dr:verify -- --log erasure-log.json

5. Cut over (emergency path): put the restored instance's address into the `planpal-<env>/database-url` secret
   (Secrets Manager) and redeploy the API, worker and migrate task definitions. RDS Proxy points at the original
   instance, so the restored one is reached directly until Terraform is reconciled (step 7).
6. Smoke test (`infra/scripts/smoke.sh`), scale the services back up, watch the dashboard (`docs/runbooks/incidents.md`).
7. Afterwards: bring Terraform back in line (import the new instance and retire the old one in a reviewed change).
   Keep the damaged instance until the incident review is done, then delete it with the owner's approval.

## 5. Procedure B: server or zone lost

- **One zone lost, production (Multi-AZ):** RDS promotes the standby by itself. Watch the `db-connections` alarm in
  `docs/runbooks/incidents.md`; the API reconnects through the proxy. Measure the real failover time in the rehearsal.
- **One zone lost, rehearsal (single zone):** the database is unavailable until the zone returns. To recover sooner,
  run Procedure A with `--use-latest-restorable-time` and a subnet group in the other zone.
- **Instance lost or corrupt:** Procedure A with `--use-latest-restorable-time`.
- **Region lost:** **not recoverable today.** Automated backups and snapshots stay in the same region, and nothing
  copies them elsewhere (`infra/terraform/platform/data.tf` has no cross-region replication). See section 8.

## 6. Verifying a restore

`npm run dr:verify -- --log erasure-log.json` reads the restored database and checks (the command refuses to run without `--log`; add `--min-profiles <n>` with the profile count you expect, to catch a wrong or empty restore target):

1. the erasure schema exists (an older backup needs `npm run db:migrate` first);
2. no erased account has a row in any table with an `owner_id`;
3. the trigger that refuses an erased account is present;
4. every task has its list and every schedule block has its task;
5. the database has no migration the code does not know;
6. every entry of the exported erasure log is in the database;
7. with `--min-profiles <n>`: the database holds at least that many user profiles.

It prints one line per check and `RESTORE VERIFIED` or `RESTORE NOT VERIFIED`. Exit code 1 means do not reopen.
After it passes: create one new task in the restored service and confirm it saves (new IDs must not collide).

## 7. Sign-in accounts (Supabase Auth)

The provider's backup is separate. If the **Auth project itself** is restored, accounts that were erased since may
exist again there. Their data is gone (the database replay saw to that), and the API answers them with `401`, but
they must be deleted again through the admin API. The digests to match are in the erasure log
(`docs/architecture/account-erasure.md`, "Supabase Auth restore gap"). This step is manual and has not been rehearsed.

## 8. Known gaps and owner decisions

| Gap | Effect | Decision for the owner |
| --- | --- | --- |
| No cross-region copy of backups | Region loss means total data loss | Enable cross-region replication of automated backups, or copy an encrypted logical backup to a second region on a schedule. Costs money; needs a reviewed Terraform change. |
| Rehearsal keeps 1 day of backups, single zone | Rehearsal can lose a zone's data until restored | Acceptable for rehearsal; do not store real data there. |
| Backup and erasure-export schedule not set | RPO and the erasure gap are not guaranteed | Fix the export schedule and retention (also in `account-erasure.md`). |
| Auth provider restore not automated | Section 7 is manual | Decide who holds the admin key during an incident. |
| No restore has been run on AWS | RTO on real data sizes is unknown | Run section 9 once the rehearsal environment exists. |

## 9. Drills

Both drills need Linux (bash, `sha256sum`, `pkill`; on Windows use WSL). They use synthetic data on a throwaway local PostgreSQL server. They prove the mechanism and the
invariants. They do **not** measure AWS timing or production data volume.

    # Logical backup, loss of the database, restore, erasure replay (needs a disposable server you can create databases on)
    DR_ADMIN_URL=<admin url of a disposable server on this machine> npm run dr:drill:logical -- --out report.json

    # WAL archiving, base backup, bad change, server loss, three restores (needs the PostgreSQL server binaries and a non-root user)
    PG_BIN=<folder with initdb, pg_ctl, postgres, pg_basebackup> npm run dr:drill:pitr -- --out report.json

The point-in-time drill runs three restores from one base backup and one WAL archive:

1. **Server lost:** replay everything that was archived. Writes in the last, unarchived WAL segment are lost. That
   loss is the measured RPO.
2. **Bad change:** restore to the moment before a deliberate bulk delete. Every row is back and the data matches the
   state recorded just before the delete.
3. **Old base backup only:** the erasure that happened after the backup is still in the data. Replaying the log removes it.

A drill fails (exit code 1) when an invariant fails. A missed RPO or RTO is written into the report as `MISSED`.
`logical` reports the RPO as `NOT_DEMONSTRATED`, because a logical backup's RPO is its schedule.

**Before launch, run these on AWS and add the results to the evidence:** Procedure A against the rehearsal
instance (real `LatestRestorableTime`, real restore duration, then `dr:verify`), the Multi-AZ failover in production
mode, and the Auth-restore deletion step. Results from `docs/evidence/dc050/` are the local baseline to compare with.

## 10. Who decides

The product owner approves a restore that discards data, a cutover to a restored instance, and any public statement.
Contacts are in `docs/runbooks/incidents.md`. Publication of the app or service stays an owner action.
