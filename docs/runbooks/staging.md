# Staging deployment and recovery (DC-030)

Status: NOT DEPLOYED. No staging URL exists yet. Production promotion is done by the owner only.

## 1. Prerequisites
- A Linux server with Docker and Compose, ports 80 and 443 open.
- A domain whose DNS record points to the server (Caddy gets the HTTPS certificate itself).
- A staging Supabase project (not production).

## 2. One-time setup
1. In the Supabase SQL editor, run `infra/supabase/dc003-session-check.sql`. Without it sign-in fails.
2. In Supabase Auth URL settings, set the site and redirect URL to `https://<domain>`.
3. On the server:

       git clone https://github.com/Project-SENG/plan_Pal_APP.git && cd plan_Pal_APP
       cp infra/staging.env.example .env.staging && chmod 600 .env.staging

   Fill in `.env.staging`. Never commit it.

## 3. Deploy
    git fetch --tags && git checkout <tag>
    sed -i '/^IMAGE_TAG=/d' .env.staging
    printf '\nIMAGE_TAG=%s\n' "$(git rev-parse --short HEAD)" >> .env.staging
    dc() { docker compose -f compose.staging.yaml --env-file .env.staging "$@"; }
    dc build
    dc up -d
    dc ps
    infra/scripts/smoke.sh https://<domain>

The tag is saved in `.env.staging`, so a new terminal starts the same version. Define `dc` again there.
`up` applies migrations before the API starts. If it fails: `dc logs migrate api web`.
Tag candidates first: `git tag -a staging-YYYYMMDD-N -m "staging candidate" && git push origin <tag>`.
Back up before every upgrade (section 5).

Then by hand: sign in, create a task, `dc restart api`, confirm the task is still there.

Microphone: set `TRANSCRIPTION_ENABLED=true`, the OpenAI key and the test account UUIDs
(this costs money), run `dc up -d`, then record a voice command over HTTPS.

## 4. Daily maintenance job
Add to the server's crontab:

    0 3 * * * cd /path/to/plan_Pal_APP && docker compose -f compose.staging.yaml --env-file .env.staging exec -T api node apps/api/dist/jobs/classification-refresh.js

## 5. Backup
Run the tools as your own user, so the backup files belong to you:

    mkdir -p -m 700 backups
    ops() { dc run --rm --user "$(id -u):$(id -g)" ops "$@"; }
    ops /scripts/backup.sh /backups/$(date +%Y%m%d-%H%M%S)

Backups land in `./backups` (ignored by git). They contain user data: copy them off the server
to encrypted, restricted storage.
Not covered: Supabase Auth users (provider backup) and database roles.

## 6. Restore rehearsal
    ops /scripts/restore-verify.sh /backups/<folder>
    dc --profile ops stop restore-db
Restores into a throwaway in-memory server, compares row counts and contents per table in `public`.
It does not compare other schemas, sequence values, roles or permissions. After a real recovery,
create a test record to confirm new IDs do not collide.

## 7. Rollback
Application fault, same database schema: check out the previous tag and repeat section 3.

Bad migration or data damage (writes after the backup are lost; record the window):
1. `dc stop web api`
2. Back up the damaged database (section 5).
3. Restore into a new database:

       ops -c 'psql "$DATABASE_URL" -c "CREATE DATABASE planpal_restored TEMPLATE template0" &&
         pg_restore --exit-on-error --no-owner -d "${DATABASE_URL%/*}/planpal_restored" /backups/<folder>/db.dump'

4. Set `POSTGRES_DB=planpal_restored` in `.env.staging`, check out the matching tag, deploy, smoke test.
Account deletion exists (DC-040): before reopening, replay the erasure log and verify the database as described in `docs/runbooks/disaster-recovery.md` (sections 3 and 6).

## 8. Evidence to record in docs/evidence/dc030
- [ ] Real staging URL, tag and commit
- [ ] Smoke output
- [ ] Clean setup from a fresh clone
- [ ] Restore rehearsal output
- [ ] Microphone test on the deployed origin (device, browser)
- [ ] Rollback rehearsal: date, steps, result
