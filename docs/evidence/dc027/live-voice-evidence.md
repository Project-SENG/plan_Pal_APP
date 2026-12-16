# DC-027 live voice evidence (separate from the automated tests)

The automated voice spec uses a fake microphone and a local transcription stand-in. It is **not** live evidence. This file is for a real run with the real provider, recorded by hand.

Do not fill this in from a mock. Leave a field empty if it did not happen.

| Field | Value |
|---|---|
| Date and time (Europe/Istanbul) | |
| Person who ran it | |
| Branch and commit | |
| Browser and version | |
| Real microphone used | yes / no |
| Provider and model ID (from the server settings, not from the page) | |
| Phrase spoken | |
| Transcript shown (before edit) | |
| Task saved (title) | |
| Database check (`SELECT title FROM tasks`) | |
| Audio kept or logged? (must be no) | |
| Screenshot / recording link | |
| Cost recorded (if any) | |
| Result | pass / fail |
| Notes and limitations | |

`npm run verify:models` needs funded access and explicit approval. Do not run it without that approval.
