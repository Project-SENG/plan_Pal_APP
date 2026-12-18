# DC-053 · Native release-candidate acceptance

| Field | Value |
| --- | --- |
| Ticket | DC-053 (SCRUM-87). Owner A, Reviewer C, estimate 20 h. |
| Single final outcome | Both signed candidates pass real-device product and accessibility testing. **Not reached.** No signed candidate exists, so no device run has happened. This PR adds the device matrix, the test flows and the automated checks that can run without a phone. |
| Base | `main` c70be50 (with DC-039, DC-040, DC-041, DC-042, DC-051). |
| Dependencies | DC-037, DC-038, DC-039, DC-040, DC-041, DC-042 and DC-051 are merged. |

## Why the device run has not happened

1. **No signed release candidate.** DC-042 added the build configuration, release guard and manifest tooling. `eas build` has never run, because the owner's EAS project, the Apple Developer and Google Play accounts, and the store identifiers do not exist yet (DC-042 handoff, "Owner actions"). DC-053 must test the signed candidates, not a development build.
2. **No test devices in engineering.** This work was done on a Windows PC without the Android SDK or Xcode. The device run needs the owner's phones, or phones the owner assigns: one newest-OS and one oldest-supported phone per platform.
3. **AI and voice need a funded provider key** on the staging API. The team has no such key yet.

None of this can be finished in code. The owner steps are below.

## What this PR adds

| File | Purpose |
| --- | --- |
| [test-flows.md](test-flows.md) | 19 device flows with steps and expected results: fresh install, manual, matrix, planning, AI, voice, low and slow network, backgrounding, upgrade, keyboard, largest text, VoiceOver, TalkBack, large list, account switch, store-review account, update screen, crash check. It also defines what counts as release-blocking. |
| [device-matrix.md](device-matrix.md) | Four device slots and a result for each flow on each device, plus tables for defects and crashes. Every cell is `NOT RUN` today. |
| `apps/mobile/src/__tests__/release-candidate.test.tsx` | The checks that need no phone, run with the iOS and the Android preset (36 tests). |
| `apps/mobile/src/features/api/pages.ts`, `app/(tabs)/tasks.tsx`, `app/(tabs)/matrix.tsx` | Fix for the 50-task limit found here (see below). `saved.ts` loses its unused `taskRows` helper. |
| `logs/` | Mobile jest and web e2e runs of this commit. |

### Automated checks (no phone needed)

| Acceptance item | Check | Covers flow |
| --- | --- | --- |
| Upgrade preserves data | The secure-storage key (`planpal.auth`) and keychain class (`AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY`) are the ones 0.1.0 shipped (main 55d017e). A device with only 0.1.0's data (a session and no DC-039 offline data) opens signed in and loads the tasks. Changing either value would sign every person out on update. | F10 (in part) |
| VoiceOver and TalkBack | On Today, Tasks, Matrix, Plan, Add task, Settings, Command and Sign-in, every pressable control has an accessibility role and a spoken name, and every text field has a label. | F13, F14 (in part) |
| Text scaling | No rendered word opts out of the system text size. In the source, no screen turns scaling off, caps it, cuts text to a number of lines, or gives text a fixed height. Icon glyphs in the tab bar and header keep their size by design. | F12 (in part) |
| Large lists | With 120 open tasks, Tasks shows 50 and then 100 and 120 with "Show more tasks". Task 120 opens. The list stays on screen while the next page loads. Offline, the list says that more tasks exist instead of offering to load them. A Matrix quadrant with 60 tasks is shown whole, and "Needs a priority" holds only the unprioritised tasks. Rows are named buttons with the whole 120-character title. | F15 (in part) |
| Web companion regression | Full Playwright run against the built API and PostgreSQL. | Web |

Nine deliberate errors were each caught:
- a button without a role (8 tests fail);
- a text field without a label (3);
- body text that ignores the system size (8);
- a renamed storage key (1);
- a task row without its label (1);
- Tasks reading one page only (1);
- Matrix reading one page only (1);
- the cursor not followed (4);
- "Show more tasks" offered offline (1).

Counts are from the iOS preset.

These checks are not device evidence. Real screen-reader order, focus, real font scaling, keyboard overlap, gestures, crashes and the store build can only be seen on a phone.

## Defect found and fixed: 50-task limit

**Before:** Tasks and Matrix read one page (`limit: 50`) per list. Tasks then said "More open tasks are not listed here", and task 51 could not be opened from the phone. In Matrix, a quadrant with more than 50 tasks was cut. Its tasks 51 and later appeared nowhere, because "Needs a priority" is computed as all tasks minus the placed ones from the first page only. Group C (reviewer) agreed to fix it before release.

**Now:**
- **Tasks** loads one page and shows a "Show more tasks" button that loads the next one. Each press reads the pages again from the start, so the list is current. The list stays on screen while it loads. Offline, the button is replaced by "More open tasks are not listed here. Connect to see them." The saved offline copy still keeps the first 30 rows (DC-039).
- **Matrix** reads every page of each list (shared helper `listTaskPages`), up to 20 pages (1,000 open tasks) per list. Above that it says so and hides "Needs a priority", which would be wrong on a cut list.

Flow F15 still has to be checked on a phone for scrolling speed with hundreds of rows. The rows are in a `ScrollView`, not a virtualized list.

## Results of this commit

| Command | Result |
| --- | --- |
| `npm run typecheck:mobile` | pass |
| `npm run test:mobile` (iOS and Android presets) | 457 passed, 3 skipped, 56 suites ([log](logs/mobile-jest.log)) |
| `npx eslint` on the changed files | clean |
| `npm run security:scan` | 0 findings |
| `npm run build` + `npm run test:e2e` (web regression, PostgreSQL 18) | 108 passed, 2 skipped ([log](logs/web-e2e.log)). Run before the list fix, which changed only mobile files. |

## Owner steps to finish DC-053

1. Create the EAS project, the Apple and Google accounts and the identifiers (DC-042 runbook §2).
2. Build both signed candidates from one commit (DC-042 runbook §3) and install them through TestFlight and Play internal testing.
3. Set up the staging API with a funded provider key, the store-review account (DC-043) and a test account with 200+ tasks.
4. Run [test-flows.md](test-flows.md) on the four devices. Fill in [device-matrix.md](device-matrix.md) and add screenshots to `screenshots/`.
5. Fix every release-blocking defect, then rebuild and re-run the affected flows.
6. Public publication remains an owner action (DC-054).

## Limits

- No device, simulator or emulator was used. No signed build exists.
- VoiceOver and TalkBack were not used. The jest checks read accessibility properties, not what a screen reader announces.
- Crash reporting was not checked: there is no build and no store console.
- The upgrade check covers the session. 0.1.0 kept no other data on the device: tasks live on the server, and DC-039's offline data is new in this release.
