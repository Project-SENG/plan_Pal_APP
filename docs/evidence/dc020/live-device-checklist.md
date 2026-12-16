# DC-020 live device checklist

Automated tests use Chrome's fake microphone and a fake or stand-in transcriber. This checklist covers the part they cannot: **a real microphone on real devices, transcribed by the real provider.** Fill in every result honestly:
- If a step could not be done (for example, no funded key), write **BLOCKED** and the reason.
- Never write PASS for a step that was not done.

## Safety rules

- Put the key only in your local `.env`. Never commit it, paste it into chat or put it in a screenshot.
- Use one funded **test** account. Its id goes in `TRANSCRIPTION_ALLOWED_OWNERS`.
- When you finish, set `TRANSCRIPTION_ENABLED=false` again (or delete the key from `.env`).

## Setup (desktop)

1. Add these lines to `.env`, replacing the placeholders. The key never leaves `.env`.
   ```
   TRANSCRIPTION_ENABLED=true
   TRANSCRIPTION_ALLOWED_OWNERS=<your test account's user id>
   OPENAI_API_KEY=<your key, typed into .env only>
   OPENAI_TRANSCRIPTION_MODEL_ID=gpt-transcribe
   ```
2. Run `npm run dev`. Sign in at `http://127.0.0.1:5173` with the test account and open **Voice capture** (`/voice`).
3. In DevTools, on the **Network** tab, keep "Preserve log" on during the run.

## Desktop results

Browser and version: ________  OS: ________  Date: ________  Commit: ________

| # | Step | Expected | Result |
|---|---|---|---|
| D1 | Click **Start recording**; the browser asks for the microphone; click Allow | Red "Recording" dot, timer counts up to `/ 0:30` | |
| D2 | Say "Buy milk tomorrow at five", then **Stop and transcribe** | Editable text close to what you said | |
| D3 | Edit the text, then **Copy text** | "Text copied."; pasting elsewhere gives the edited text; no task was created | |
| D4 | Network tab: the request to `/api/v1/transcriptions` | Goes to 127.0.0.1 only. **No request to api.openai.com from the browser.** Request payload is `speech.wav`, `audio/wav` | |
| D5 | Start, then **Cancel** | Recording stops; the browser's mic indicator (tab icon or address bar) turns off within about 1 s | |
| D6 | Start and stay quiet for 30 s | Stops by itself at 0:30, "Recording stopped at the 30-second limit." Mic indicator off | |
| D7 | Site settings: block the microphone, reload, then Start | "Microphone access is blocked…" with "Add task by typing" | |
| D8 | Allow the mic again, record, switch DevTools Network to **Offline**, then Stop | "You appear to be offline…" with Retry and Discard; going back Online and clicking **Retry** gives text | |
| D9 | DevTools, Application tab: Local storage, Session storage, IndexedDB, Cache storage | No audio or recording data stored | |
| D10 | API terminal output during the whole run | No audio bytes, no transcript text, no key printed | |
| D11 | Sign in as a different (not allowed) account and open `/voice` | "Voice capture is a paid feature". **No microphone prompt** | |

## Phone setup (pick one)

Phones only allow the microphone on **https** pages (or on `localhost`).

**Android with Chrome, using USB (no config change):**
1. Turn on Developer options and USB debugging on the phone, and connect the USB cable.
2. On the PC, in Chrome, open `chrome://inspect/#devices`.
3. Under **Port forwarding**, add `5173` → `127.0.0.1:5173` and tick "Enable port forwarding".
4. On the phone, open `http://localhost:5173`. `localhost` counts as secure.

**iPhone with Safari (or Android without a cable), using an https tunnel:**
1. In a second terminal run `ssh -R 80:127.0.0.1:5173 nokey@localhost.run`. Windows has ssh built in. It prints an `https://<name>.lhr.life` address.
2. Add these to `.env` and restart `npm run dev`:
   ```
   DEV_ALLOWED_HOSTS=<name>.lhr.life
   ALLOWED_ORIGINS=http://127.0.0.1:5173,https://<name>.lhr.life
   ```
3. Open the https address on the phone. Remove both lines and stop the tunnel when you finish.
4. The tunnel is public while it runs: anyone with the address could reach your dev server. Keep it short and only sign in with the test account.

## Phone results

Phone model: ________  OS version: ________  Browser and version: ________  Method (USB or tunnel): ________

| # | Step | Expected | Result |
|---|---|---|---|
| M1 | Start, allow the microphone, say a short task, Stop | Editable text close to what you said | |
| M2 | Edit, then **Copy text** | Text copied; no task created | |
| M3 | Start, then **Cancel** | The phone's mic indicator (iOS orange dot, Android green dot) turns off | |
| M4 | Start and wait 30 s | Stops by itself at 0:30 | |
| M5 | Block the mic in the browser's site settings, then Start | "Microphone access is blocked…" | |
| M6 | Record, turn on airplane mode, then Stop | "You appear to be offline…"; turn airplane mode off, then **Retry** gives text | |
| M7 | Start, then lock the phone or switch apps | Recording stops (mic indicator off); nothing is sent | |

## Sign-off

- Desktop live transcription: PASS / FAIL / BLOCKED (reason: ______)
- Mobile live transcription: PASS / FAIL / BLOCKED (reason: ______)
- `TRANSCRIPTION_ENABLED` set back to false and the key removed from `.env`: yes / no
