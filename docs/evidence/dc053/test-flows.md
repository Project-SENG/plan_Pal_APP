# DC-053 · Native release-candidate test flows

Run every flow on each device in [device-matrix.md](device-matrix.md), on the **signed release candidate** built by the DC-042 runbook (`docs/runbooks/mobile-release-builds.md`). Do not use a development build or Expo Go for the final run: it is not the binary that ships.

Record each result in the device matrix as `PASS`, `FAIL (defect id)` or `BLOCKED (reason)`. For each FAIL, add a row to "Defects" there, with a screenshot and the steps. Name screenshots `screenshots/<flow>-<device>.png`, for example `screenshots/F03-pixel7.png`.

**Release-blocking** means one of these:
- data loss;
- a crash or freeze;
- a flow that cannot be finished;
- a screen-reader user who cannot reach or understand a control;
- text that is cut off at the largest text size;
- another account's data shown.

Anything else is recorded and does not block.

## Before you start

- [ ] A test account in the staging Supabase project. Use no real personal data.
- [ ] The store-review account from DC-043 (`docs/handoff/store-dossier.md`). Its login is in the owner's password manager, never in this file.
- [ ] AI and voice: a funded provider key on the staging API, and the account's AI consent granted. Without them, run F05 and F06 only to the "AI is off" message and record them as `BLOCKED (no provider key)`.
- [ ] The previous build (0.1.0) installed on one phone per platform, for F10.
- [ ] Crash reporting: note the date and time of each run, so crashes can be matched in Play Console (Android vitals) and Xcode Organizer or TestFlight (iOS).

## Flows

| ID | Flow | Steps | Expected |
| --- | --- | --- | --- |
| F01 | Fresh install and sign-in | Install the RC on a phone without Plan Pal. Open it. Sign in. | The version check passes, sign-in works, and Today opens. No crash, no blank screen. |
| F02 | Manual task | Tasks → Add task. Enter a title, duration and due date. Save. Open the task. Edit the title. Delete it. | Each change shows at once and survives closing and reopening the app. |
| F03 | Matrix | Open Matrix. Open a task without a priority. Set "Important" and "Urgent". Go back. | The task moves to Q1 "Do first". The change survives a reopen. |
| F04 | Planning | Add an availability window (web or API), then Plan → Propose a plan. Apply it. | A proposal is shown, and the applied blocks appear on Plan and Today. A second apply does not add blocks twice. |
| F05 | AI classification | Grant AI consent in Settings. Add a task with an obvious deadline. Wait. | The task gets a priority with a reason. With consent off, nothing is sent and the app says so. |
| F06 | Voice entry | Command → hold to record: "Add a task to call the bank tomorrow". Review the draft. Confirm. | Mic permission is asked once. The draft shows the task, and confirming adds it once. Cancel discards it. |
| F07 | Low network | Turn on airplane mode. Open Tasks. Write a task draft. Turn airplane mode off. Review and add the draft. | Offline banner. Saved list marked as saved. The draft is not sent by itself and is added once after review (DC-039). |
| F08 | Slow network | Android: Developer options → network speed, or a phone hotspot with a weak signal. Add a task and open Plan. | Loading text, then the result. A timeout shows a message with "Try again". The task is never added twice. |
| F09 | Backgrounding | Start writing a task. Switch to another app for 1 minute, then for more than 1 hour. Come back. During a voice recording, lock the phone. | The text is still there. After 1 hour the session refreshes without a sign-out. The recording stops safely, with no upload of half a recording. |
| F10 | Upgrade | On a phone with 0.1.0 signed in and with tasks, install the RC over it. Do not uninstall first. Open the app. | Still signed in. The same tasks, priorities and plan as before. No sign-in screen, no lost data. |
| F11 | Keyboard | In Add task and Sign-in, move between fields with the keyboard's next/return key. Rotate the phone if it supports landscape. | Fields are not hidden by the keyboard. The Save button can be reached. Nothing is cut off in landscape. |
| F12 | Largest text size | iOS: Settings → Accessibility → Display & Text Size → Larger Text, maximum. Android: Font size and Display size, maximum. Open every tab, Add task and Settings. | All text wraps, nothing is cut off or overlaps, and every button can still be pressed. |
| F13 | VoiceOver (iOS) | Turn on VoiceOver. Swipe through Today, Tasks, a task, Matrix, Plan, Add task and Settings. Add a task with VoiceOver only. | Every control is read with a name and a role ("Add task, button"). Errors are read when they appear. The flow can be finished. |
| F14 | TalkBack (Android) | Same as F13 with TalkBack. | Same as F13. |
| F15 | Large list | Use an account with 200+ open tasks (create them with the seed script or the API). Open Tasks, press "Show more tasks" until it disappears, and open the last task. Open Matrix. Scroll. | Every open task can be reached and opened. Scrolling stays smooth with no crash or freeze. Matrix shows every task once. |
| F16 | Account switch and sign-out | Sign out. Sign in as another account. | None of the first account's tasks or drafts are shown. |
| F17 | Store-review account | Sign in with the review account on a fresh install. Do F02, F04, F05 and F06 as written in the reviewer instructions. | Every step in the reviewer instructions works as written. |
| F18 | Update required | On the staging API, set `CLIENT_MIN_VERSION_<IOS|ANDROID>` above the RC version and restart the API. Open the app. Set it back. | The update screen appears with a working store button, or says the link is not set. After setting it back and reopening, the app works again (DC-051). |
| F19 | Crash check | After all flows, open Play Console (Android vitals) and Xcode Organizer or TestFlight crashes for the test window. | No crash or ANR from the RC build. Record "0 crashes" or each crash with its stack. |

## Web companion regression

The web companion ships with the same API, so it must still pass after the native changes:

```sh
npm run build
npm run test:e2e
```

Record the result in `logs/web-e2e.log`.
