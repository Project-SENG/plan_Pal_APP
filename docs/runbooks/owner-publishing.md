# Owner publishing runbook (DC-054)

This is the owner's guide to taking one engineering release candidate to the App Store and Google Play. **Engineers never submit, publish or press the final "release" button.** Every step below that touches a store is an owner action. Store console names and role names change; check the current ones in each console before you rely on them.

Status of this runbook: written from the repository and rehearsed as a desk walkthrough on 18 December 2026 (see [the rehearsal report](../evidence/dc054/rehearsal-report.md)). **No store account, signed build or device was available, so no store step has been run.** Steps that depend on the consoles are marked *unverified*.

## 0. Before you start

You need all of these. The checklist in [handoff-checklist.md](../evidence/dc054/handoff-checklist.md) shows which exist today.

1. A release candidate: one commit on `main`, a tag, and signed iOS and Android builds from it (DC-042). **None exists yet.**
2. The release manifest and `SHA256SUMS` for that commit ([mobile-release-builds.md](mobile-release-builds.md) §5).
3. Store assets and the privacy answers ([release/store-assets](../../release/store-assets/README.md), [sdk-privacy-inventory.md](../architecture/sdk-privacy-inventory.md)).
4. A working production backend that the build can reach ([production.md](production.md)), with the incident runbook contacts filled in ([incidents.md](incidents.md)).

If any item is missing, stop. Do not submit a partial package.

## 1. Account roles (once)

The owner holds the accounts. Give engineers the least access that lets them do their part, and never share a personal password.

| Where | Owner does | Engineer needs |
|---|---|---|
| Apple Developer Program and App Store Connect | Enrol the organization. Create the app record with the permanent bundle ID. Invite engineers. | A role that can upload builds and use TestFlight. Not Account Holder or Admin. |
| Google Play Console | Create the developer account and the app with the permanent package name. Turn on Play App Signing. | A role that can upload to testing tracks. Not release to production. |
| Expo / EAS | Create the project in the owner's account or organization. Hold the Apple and Android signing credentials. | A role that can start builds. |
| GitHub | Required reviewer on the `production` environment is the product owner ([production.md](production.md) §2). | Write access. |
| AWS, Supabase | Production accounts and keys are the owner's. | Least-privilege access. Keys never go into Git. |

Check before moving on: the owner can sign in to all four consoles and can name who holds each role.

## 2. Choose the build

1. Open the release record the engineers hand over. It names one commit, one tag and the two EAS build IDs.
2. On a clean checkout, confirm the commit: `git rev-parse <tag>` equals the `commit` in `manifest.json`.
3. Verify the files: `sha256sum -c SHA256SUMS` (Linux or macOS), or `Get-FileHash <file> -Algorithm SHA256` and compare (PowerShell).
4. Confirm that the backend accepts this build: `GET /api/v1/client-policy` with the build's `X-Plan-Pal-Client` header must say `supported` ([client-compatibility.md](client-compatibility.md)).
5. Confirm that the database restore objective was demonstrated for this release, or accept the gap in writing: the DC-050 drills ran on a local database only ([disaster-recovery.md](disaster-recovery.md)).

Stop if the commit, checksums or compatibility answer do not match. The engineers must fix it and produce a new candidate.

## 3. Upload (without releasing)

*Unverified: not run for lack of accounts.*

- **iOS:** upload the `.ipa` to App Store Connect (Transporter or EAS submit run by the owner). The build appears under TestFlight. Add internal testers. An upload is not a release.
- **Android:** upload the `.aab` to a Play Console **internal testing** track. An `.aab` cannot be installed directly.
- Install each build on a real device and run the flows in the DC-053 device checklist. Record device, OS, build number and result.

## 4. Listing, metadata and declarations

Copy from `release/store-assets/metadata/en-US.md`. Then, for each row of [claims-checklist.md](../../release/store-assets/claims-checklist.md), delete or soften every sentence that is not VERIFIED on the candidate.

| Console field | Source | Owner checks |
|---|---|---|
| Name, subtitle, description, keywords, what's new | `metadata/en-US.md` | Limits in the console (`check-listing.mjs` checks the repo copy). No unimplemented claim. |
| App Privacy (Apple) | `sdk-privacy-inventory.md` §5 | Matches the submitted build. Run the Xcode privacy report on the archive. |
| Data safety (Google) | `sdk-privacy-inventory.md` §5 | Deletion answer needs the public deletion page. |
| Privacy policy URL | owner domain | Names Supabase and OpenAI. Opens without a login. |
| Support URL, account-deletion URL | owner domain | Open without a login. |
| Advertising, subscription, referral declarations | none yet | **Currently "no ads, no purchases, no tracking".** Any paid tier, ad or referral changes these answers and the review notes (DC-055 is proposal only). |
| Screenshots, icon (PNG), feature recording | real build on a device | Not captured yet. |
| Review account and notes | `review-instructions.md` | Create a dedicated account. Enter the password in the console only. |
| Age rating, export compliance, content rights, target audience | owner | Not covered by any repository file. Answer in the console. |

## 5. Production approval

1. The product owner reads the release record, the checklist and the open-defects list. Any open release-blocking item must be accepted in writing or fixed.
2. Production backend: `production` / `plan`, then `deploy`, with the product owner's GitHub approval ([production.md](production.md) §5). Provisioning does not make it public.
3. Turn on public access only when the owner decides: `public_access = true` by pull request, then deploy with approval.
4. Submit for review in each console. **This is the owner's action.** Choose manual release after approval, so approval does not publish by itself.
5. After approval, the owner presses release when the backend is ready and the on-call person is named.

## 6. If something goes wrong

| Situation | Action |
|---|---|
| Store rejects the build | Read the message. The engineers fix code or the owner fixes listing or declarations. A new build needs a new candidate record. Do not reuse a build number. |
| A published build harms people | Contain on the server first: `FEATURE_FLAGS` off, or `CLIENT_BLOCKED_BUILDS` for that build ([incidents.md](incidents.md), [client-compatibility.md](client-compatibility.md)). A native build cannot be rolled back; engineers ship a corrective build and the owner submits it. |
| Backend incident | Follow [incidents.md](incidents.md). Data loss: [disaster-recovery.md](disaster-recovery.md) (verify with `npm run dr:verify -- --log erasure-log.json`; the erasure log is mandatory). |
| Secret exposed | Rotate it first ([privacy-and-provider-limits.md](privacy-and-provider-limits.md)), then tell the engineers. |
| Store account problem | Only the owner can fix it. Engineers have no access. |

Engineers keep responsibility for fixing defects in the code and the build. The owner keeps responsibility for accounts, declarations, submission and release.
