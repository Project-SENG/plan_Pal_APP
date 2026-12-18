# DC-053 · Device matrix and results

Fill this in during the device run. Use one column per device. Flows are in [test-flows.md](test-flows.md).

**State on 2026-12-18: no device run has happened.** No signed release candidate exists yet. DC-042 has the build tooling, but the owner's EAS project and the Apple and Google accounts have not been created, so `eas build` has never run. Every cell below is `NOT RUN`.

## Devices

Two physical phones per platform: one on the newest OS, one on the oldest OS the app supports. Simulators and emulators may add coverage but do not replace a phone.

| Slot | Platform | Device | OS version | Build (version / build number / commit) | Tester | Date |
| --- | --- | --- | --- | --- | --- | --- |
| D1 | iOS, newest | | | | | |
| D2 | iOS, oldest supported | | | | | |
| D3 | Android, newest | | | | | |
| D4 | Android, oldest supported | | | | | |

The lowest supported versions come from Expo SDK 58. Check `minSdkVersion` in `npx expo config --type prebuild` and the iOS deployment target in the generated Xcode project.

## Results

| Flow | D1 | D2 | D3 | D4 |
| --- | --- | --- | --- | --- |
| F01 Fresh install and sign-in | NOT RUN | NOT RUN | NOT RUN | NOT RUN |
| F02 Manual task | NOT RUN | NOT RUN | NOT RUN | NOT RUN |
| F03 Matrix | NOT RUN | NOT RUN | NOT RUN | NOT RUN |
| F04 Planning | NOT RUN | NOT RUN | NOT RUN | NOT RUN |
| F05 AI classification | NOT RUN | NOT RUN | NOT RUN | NOT RUN |
| F06 Voice entry | NOT RUN | NOT RUN | NOT RUN | NOT RUN |
| F07 Low network | NOT RUN | NOT RUN | NOT RUN | NOT RUN |
| F08 Slow network | NOT RUN | NOT RUN | NOT RUN | NOT RUN |
| F09 Backgrounding | NOT RUN | NOT RUN | NOT RUN | NOT RUN |
| F10 Upgrade | NOT RUN | NOT RUN | NOT RUN | NOT RUN |
| F11 Keyboard | NOT RUN | NOT RUN | NOT RUN | NOT RUN |
| F12 Largest text size | NOT RUN | NOT RUN | NOT RUN | NOT RUN |
| F13 VoiceOver | NOT RUN | NOT RUN | n/a | n/a |
| F14 TalkBack | n/a | n/a | NOT RUN | NOT RUN |
| F15 Large list | NOT RUN | NOT RUN | NOT RUN | NOT RUN |
| F16 Account switch | NOT RUN | NOT RUN | NOT RUN | NOT RUN |
| F17 Store-review account | NOT RUN | NOT RUN | NOT RUN | NOT RUN |
| F18 Update required | NOT RUN | NOT RUN | NOT RUN | NOT RUN |
| F19 Crash check | NOT RUN | NOT RUN | NOT RUN | NOT RUN |

## Defects

| ID | Flow / device | What happened | Steps | Screenshot | Release-blocking? | Fixed in |
| --- | --- | --- | --- | --- | --- | --- |
| | | | | | | |

## Crashes

| Device | Window | Crash or ANR count | Details |
| --- | --- | --- | --- |
| | | | |
