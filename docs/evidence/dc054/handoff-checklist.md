# DC-054 handoff checklist

Checked on 18 December 2026 against `main` at `008d831`. States: **READY** (exists and checked), **PARTIAL**, **MISSING**, **OWNER** (only the owner can supply it).
This list is for a release candidate that does not exist yet. Nothing here means "ready to submit".

## A. The matched package

| # | Item | State | Evidence or what is missing |
|---|---|---|---|
| A1 | Release commit and tag on `main` | **MISSING** | No tag. Candidate commit not chosen. |
| A2 | Signed iOS build (IPA) and Android build (AAB) from that commit | **MISSING** | No EAS project or store account (DC-042 handoff). |
| A3 | Release manifest and `SHA256SUMS` | **PARTIAL** | Tooling tested (`release-config` tests 20 passed). Dry run passes with rehearsal values and refuses without the owner's identifiers. No real build to describe. |
| A4 | Backend version, API contract and model ID in the manifest | **PARTIAL** | Contract has 35 operations; `compat:check` passes. Model ID is supplied at build time. |
| A5 | Production backend that the build can reach | **PARTIAL** | Terraform and workflows are in `main`; the AWS rehearsal has not been run (DC-044, DC-052). |
| A6 | Device test of both builds | **MISSING** | DC-053 is not in `main` (branch `ahmet-dc-053`). No phone run. |

## B. Dependencies of DC-054

| Ticket | In `main`? | What it gives the owner | Gap |
|---|---|---|---|
| DC-033 | Yes | Evidence index, Jira snapshot, link checker | Link check passes (263 links). |
| DC-043 | Yes | Listing text, reviewer notes, claims checklist, icon sources | No screenshots, no live links, no review account. Nothing VERIFIED. |
| DC-049 | **No** (PR #72 open) | Capacity workload | Not available to hand over until merged. |
| DC-050 | Yes | Restore and DR drills, runbook | Local database only. No AWS rehearsal. |
| DC-051 | Yes | Client compatibility, update screen, blocked-build control | Store URLs are placeholders until the owner sets them. |
| DC-052 | **No** (PR #59 open) | Production security review and handoff | Marked partial. Not available until merged. |
| DC-053 | **No** (branch `ahmet-dc-053`) | Release-candidate test flows and device matrix | Device runs not done. |

## C. Access the owner must be able to show

| # | Access | State |
|---|---|---|
| C1 | Apple Developer and App Store Connect (owner, roles for engineers) | **OWNER**, not confirmed |
| C2 | Google Play Console (owner, Play App Signing) | **OWNER**, not confirmed |
| C3 | Expo / EAS project with signing credentials | **OWNER**, not created |
| C4 | GitHub `production` environment with the product owner as required reviewer | **OWNER**, not confirmed |
| C5 | AWS and Supabase production accounts | **OWNER**, not confirmed |
| C6 | Public domain: privacy policy, support, account-deletion pages | **OWNER**, not live |
| C7 | Mail relay for deletion email; funded AI key with a budget | **OWNER**, not set |
| C8 | Incident contacts filled in (`incidents.md`) | **OWNER**, not filled |

## D. Store assets and declarations

| # | Item | State | Note |
|---|---|---|---|
| D1 | Listing text with limits checked | READY (draft) | `check-listing.mjs` PASS. Owner rechecks in the consoles. |
| D2 | Claims checklist | PARTIAL | No row VERIFIED. Rows BLOCKED: data export, larger text. |
| D3 | App icon (PNG), splash, screenshots | **MISSING** | Sources only (SVG). Screenshots need a device build. |
| D4 | Review account and notes | **OWNER** | Template only. Voice and AI steps need a funded key and a device run. |
| D5 | App Privacy and Data safety answers | PARTIAL | Drafted in `sdk-privacy-inventory.md` §5. They describe the current build (no ads, no purchases). The Play deletion answer needs the live deletion page. Xcode privacy report not run. |
| D6 | Privacy policy naming Supabase and OpenAI | **OWNER** | Not written or hosted. |
| D7 | Ads, subscription and referral declarations | **MISSING** | DC-055 is a proposal only. Adding any of them changes D5 and the review notes. |
| D8 | Age rating, export compliance, content rights | **OWNER** | Not covered by any repository file. |

## E. Responsibilities

| Area | Owner | Engineers |
|---|---|---|
| Store accounts, roles, signing credentials | yes | no access |
| Declarations, submission, release | yes | prepare the answers only |
| Defects in the code and builds | accepts or rejects the risk | fix and produce a new candidate |
| Backend incidents and rollbacks | decides to switch features or block builds | run the steps in `incidents.md` |
| Public publication | **owner action** | never |
