# Client compatibility and corrective release (DC-051)

Rules and the compatibility matrix: `docs/architecture/client-compatibility.md`. This page is what to do.

Facts that shape every step:

- A signed iOS or Android binary cannot be rolled back or downgraded from the server or the store. People keep the
  build they have until they update. **Recovery is forward only: contain on the server, then ship a corrective build.**
- Server settings below are environment variables of the API. Changing one needs a restart of the API service (staging:
  edit `.env.staging`, `docker compose up -d api`; production: set the `client_*` / `feature_flags` Terraform
  variables in the environment's tfvars and apply). No client release and no store review is involved.
- Store consoles, review, staged rollout and real devices are owner actions. Nothing here claims they were done.

## 1. Check what the server enforces now

```
curl -s https://<api-host>/api/v1/client-policy -H 'X-Plan-Pal-Client: ios/0.1.0/7' -H 'X-Plan-Pal-Api-Contract: 1'
```

`client.status` is `supported`, `update_required` (below the minimum, or blocked) or `unknown` (no valid header).
`flags` shows the switches. The call needs no sign-in and stores nothing.

The access log line carries `client` (`ios/0.1.0/7`) and, for refused calls, `error_code: UPGRADE_REQUIRED`. Count those
by `client` to see who is being sent to the update screen.

## 2. A bad build is out (corrective-release playbook)

| Step | Who | Action |
|---|---|---|
| 1. Contain one feature | on call | `FEATURE_FLAGS=command_assistant=off` (or `voice_capture=off`), restart the API. The feature answers 503 and the app says the assistant is unavailable; manual work continues. Prefer this when only one feature is bad. |
| 2. Contain one build | on call | `CLIENT_BLOCKED_BUILDS=ios/0.1.0/7` (one build) or `ios/0.1.0` (every build of that version), restart the API. People on it see the update screen, not the app. Their data is untouched. Use only when the build harms data or cannot be made safe by a flag; users lose the app until they update, and the store may not have the fix yet. |
| 3. Stop new installs | owner | Pause the staged rollout or remove the build from the store track (store consoles). |
| 4. Fix | engineer | Fix on a new commit. A new store build needs a higher version or build number (`autoIncrement` is on for `production`) and the DC-042 flow (`docs/runbooks/mobile-release-builds.md`). Backward-compatible API behavior must still hold (section 4). |
| 5. Ship | owner | Submit the corrective build; ask for expedited review if the store offers it. Store review is outside our control: engineering-ready, submitted, approved and live are separate states. |
| 6. Move people | on call | Once the corrective build is live: set `CLIENT_STORE_URL_*` if not set, and raise `CLIENT_MIN_VERSION_*` above the bad version. Older builds then see the update screen with the store link. Keep the block entry until the minimum is above that version, then remove it. |
| 7. Close | on call | Record times, the build numbers, what was switched and when it was removed. Write no task text or tokens in the record. |

What this does **not** do: it does not remove the bad build from phones, and it does not downgrade anyone. Do not
promise a rollback of the app. Say "we paused it on the server and a corrected version is coming".

JavaScript-only, non-policy fixes may go over the air once an OTA channel exists (architecture section 5), after
`node apps/mobile/scripts/ota-guard.mjs --base <ref of the build in the field>` passes. An OTA update is not a
workaround for a native defect or for anything that needs store review.

## 3. Raise the minimum version

1. The corrective or new build is live in the store and `CLIENT_STORE_URL_*` is set.
2. Wait for adoption (store console numbers; owner). The share of access-log lines with the old `client` value tells you
   who would be stopped.
3. Set `CLIENT_MIN_VERSION_IOS` / `_ANDROID` to the lowest version you still support; set `CLIENT_LATEST_VERSION_*` to the newest (a latest version below the minimum stops the API at start; fix the pair together). A phone that already shows the update screen leaves it at the next foreground check once the policy says its build is supported.
4. Restart the API. Check section 1 with an old and a current header. Old: `update_required`. Current: `supported`.
5. To undo, set the minimum back (or unset it: the default is 0.1.0) and restart.

Builds that predate DC-051 send no header and are never stopped by this; only a block by other means (none exists)
or a contract-breaking release would affect them. Do not plan a breaking change while such builds are installed.

## 4. Backend deploys and rollback

- Order: migrate (expand only) then API, then publish the client. Never the other way round.
- Before merging a migration run `npm run compat:check` and `npm run test:compat:db`. They fail on a removed or retyped field
  the previous supported build reads, a newly required request field, an edited shipped migration, a contracting
  migration, and a new column on a table the API serializes whole (see the hazard in the architecture document).
- **Rolling the API back** (previous image) is safe after an expand-only migration. It is not safe after a new column
  on `tasks`/`classifications` (reads fail on the old image). Never roll the database back by hand; there are no down
  migrations. Fix forward with a new expand migration.
- A **contract step** (drop, rename, retype) is its own release. Do it only after the minimum version is above every build
  that reads the thing, and mark the migration `-- contract-approved: <ticket>`.
- When a new build becomes the oldest supported one, freeze it: `node scripts/compat/freeze.mjs --label "<build>"`,
  commit the files in `tests/compat/previous-build/`, update the matrix.

## 5. Owner checklist (cannot be done from the repository)

- Set `PLAN_PAL_STORE_URL_IOS` and `PLAN_PAL_STORE_URL_ANDROID` in the EAS environment for `preview` and `production`
  (https store pages). Until then the update screen shows its store button disabled.
- Set `CLIENT_STORE_URL_IOS` / `_ANDROID` for the API as well, so the 426 answer carries the link.
- Decide the first real minimum version when the first store build exists. The default (0.1.0) blocks nothing.
- Test the update screen on a physical iPhone and a physical Android phone against staging with a raised minimum.
- Run `terraform validate` and review the plan for the new variables (not run in this ticket's environment).
- Own the store console steps (pause rollout, expedited review) and the user message.
