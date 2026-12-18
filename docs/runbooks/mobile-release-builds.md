# Mobile release builds (DC-042)

This runbook takes one commit and produces signed iOS and Android release candidates, each traceable to that commit. It ends with release candidates, a manifest and checksums. **It never submits to a store.** Submission, store review and public release are owner actions, covered by the separate owner publishing runbook ([owner-publishing.md](owner-publishing.md), DC-054).

## 1. What the repository already enforces

| Rule | Where |
|---|---|
| EAS builds only committed source (`cli.requireCommit`) | `apps/mobile/eas.json` |
| Build numbers are kept on EAS and raised on every production build (`appVersionSource: remote`, `autoIncrement`). The `buildNumber` and `versionCode` in `app.config.ts` are then ignored. | `apps/mobile/eas.json` |
| `production`: store distribution, Android App Bundle (`.aab`), iOS Release | `apps/mobile/eas.json` |
| `preview`: internal distribution, Android `.apk`, iOS Release | `apps/mobile/eas.json` |
| Signing credentials come from EAS's credential store under the owner's account (`credentialsSource: remote`). Nothing is signed with files from the repository. | `apps/mobile/eas.json`, `apps/mobile/.gitignore` |
| A preview or production build refuses to start without the owner's bundle ID, package name and EAS project ID. It also refuses the development identifier `app.planpal.dev`. | `apps/mobile/app.config.ts` (`releaseSettings`) |
| The commit EAS built is embedded in the app config (`extra.release.commit`) | `apps/mobile/app.config.ts` |
| No `submit` profile or auto-submit exists, and a test fails if one is added | `src/__tests__/release-config.test.ts` |
| The release manifest is refused if a build is from another commit or profile, uses a development identifier, has the wrong artifact type, or contains a secret | `scripts/release-manifest.mjs` |

## 2. Owner setup (once)

The owner holds every account and credential. Engineers get the least access needed and never personal passwords (Blueprint 16.1).

1. **Expo account and EAS project.** Create the project in the owner's Expo account or organization. Give engineers a role that can start builds and read credentials metadata, not an owner or admin role.
2. **Identifiers.** Choose the iOS bundle ID and the Android package name. They are permanent once a build is uploaded to a store.
3. **EAS environment variables.** Set these in both the `preview` and `production` environments as plain-text variables. None of them is a secret.

   | Variable | Value |
   |---|---|
   | `PLAN_PAL_IOS_BUNDLE_ID` | the bundle ID |
   | `PLAN_PAL_ANDROID_PACKAGE` | the package name |
   | `PLAN_PAL_EAS_PROJECT_ID` | the EAS project ID |
   | `PLAN_PAL_SUPABASE_URL`, `PLAN_PAL_SUPABASE_PUBLISHABLE_KEY`, `PLAN_PAL_API_URL`, `PLAN_PAL_LINK_DOMAIN` | see the DC-036 handoff |

   **Never** put a Supabase secret or service-role key, an AI provider key, or any store API key here. The app does not need them, and the release manifest refuses artifacts that contain them.
4. **iOS signing.** At the first iOS build, EAS asks for an Apple Developer team member's sign-in to create the distribution certificate and provisioning profile. The owner, or someone the owner chooses, signs in. Their Apple role must allow certificates and profiles; check the current role names in App Store Connect. The certificate stays in the owner's Apple team and in EAS's credential store.
5. **Android signing.** At the first Android build, EAS generates the upload keystore. The owner downloads a backup with `npx eas-cli@18 credentials` and keeps it outside the repository. Enroll the app in Play App Signing when it is first uploaded, so Google holds the app signing key.
6. **Store API keys are not needed.** These scripts never upload. If the owner later automates uploads, use a key limited to uploading builds, kept in EAS's secret store.

## 3. Build release candidates

Do this on a clean checkout of the commit to release, in `apps/mobile`, signed in with `npx eas-cli@18 login`. Set the same three identifier variables in your shell; the release guard reads them when EAS resolves the config.

```sh
npm ci
npm test
node scripts/release-build.mjs --profile preview --dry-run
node scripts/release-build.mjs --profile preview --model <server model ID>
node scripts/release-build.mjs --profile production --model <server model ID>
```

`--model` records which AI model the backend uses. It is a model name, not a key.

Each run starts `eas build --platform all --non-interactive --wait --json`, downloads both artifacts into `release/<profile>/` (ignored by git), and writes `manifest.json` and `SHA256SUMS` next to them. If any check fails, it writes nothing and lists the problems.

**Symbols.** Download the iOS dSYM archive and the Android mapping file from each build's EAS page, then rerun the manifest step:

```sh
node scripts/release-manifest.mjs --profile production --builds release/production/builds.json \
  --artifact ios=release/production/plan-pal-production.ipa \
  --artifact android=release/production/plan-pal-production.aab \
  --symbols ios=<dSYM zip> --symbols android=<mapping.txt> --model <server model ID> --out release/production
```

## 4. Install through test distribution

| Build | How testers install it |
|---|---|
| Preview iOS (`.ipa`, internal) | Register test devices first with `npx eas-cli@18 device:create`, then rebuild. Install from the build page link. |
| Preview Android (`.apk`, internal) | Install from the build page link. |
| Production iOS (`.ipa`, store) | Owner uploads to App Store Connect and adds internal TestFlight testers. An upload is not a release. |
| Production Android (`.aab`, store) | Owner uploads to a Play Console internal testing track. An `.aab` cannot be installed directly. |

Record each installation (device, OS version, build number, result) in `docs/evidence/dc042/install-report.md`.

## 5. Publish the record, not the binaries

Commit `manifest.json` and `SHA256SUMS` under `docs/evidence/dc042/candidates/<profile>-<commit>/`. Never commit the binaries. The EAS build links in the manifest are the binary links. Anyone with a downloaded artifact can check it with:

```sh
sha256sum -c SHA256SUMS                      # Linux or macOS
Get-FileHash <file> -Algorithm SHA256        # Windows PowerShell; compare with SHA256SUMS
```

## 6. Compatibility with the backend (DC-051)

Set `PLAN_PAL_STORE_URL_IOS` and `PLAN_PAL_STORE_URL_ANDROID` in the EAS environment for `preview` and `production` so the
update screen can open the store page (https only; the default is a marked placeholder). Before submitting, check the
backend serves the build: `GET /api/v1/client-policy` with the build's `X-Plan-Pal-Client` header must say `supported`.
Rules, matrix and the corrective-release steps are in `docs/architecture/client-compatibility.md` and
`docs/runbooks/client-compatibility.md`. Over-the-air updates: run `apps/mobile/scripts/ota-guard.mjs` first.
