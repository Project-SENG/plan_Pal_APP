# DC-025 voice evaluation protocol (Blueprint Section 12)

Goal: 24 real spoken commands, at least 2 speakers, on desktop and on mobile, with at least 20/24 correct intent
and target before any correction, every ambiguity asked about, and zero writes without confirmation.

## Before the session

1. **Build.** Use a build with DC-020 to DC-023 merged (voice capture, interpretation, confirmation, review panel).
   Note the commit (`git rev-parse --short HEAD`) for the `app_commit` column.
2. **Mobile.** The microphone needs a secure page (HTTPS) on a phone. Use the team's HTTPS staging deployment of
   that commit, or another HTTPS address the team already uses. `http://127.0.0.1` works on the desktop only.
3. **Evaluation account.** Use a dedicated test account on the paid plan with voice turned on, never a real
   user's account. Create these tasks in it through the app (`voice/eval-account.json`):

   | Task | State |
   | --- | --- |
   | Write report | open, 60 min, due in 2 days |
   | Call dentist | open, 15 min |
   | Read chapter 4 | open, 30 min, scheduled tomorrow 10:00 |
   | Pay rent | completed |
   | Team meeting notes | open (first) |
   | Team meeting notes | open, 20 min (second: same name on purpose) |
   | Gym | open, 45 min, scheduled tomorrow 18:00 |
   | Clean desk | open, 30 min |
   | Buy printer ink | completed |
   | DC-025 evaluation account | open (marker: lets the snapshot find this account) |

4. **Speakers.** Two people (S1, S2) agree to take part. Copy `voice/speakers.template.json` to the session folder
   as `speakers.json` and set `consent: true` and `consent_date` for each. Use the pseudonymous ids only: no names,
   no audio files are kept.
5. **Session folder.** Create `tests/evaluation/results/voice-<YYYY-MM-DD>/` and copy
   `voice/results.template.csv` into it as `results.csv`.
6. **Before snapshot** (read-only, uses the same `DATABASE_URL` as the API that serves the session):

   ```
   node --env-file-if-exists=.env tests/evaluation/voice-snapshot.mjs take tests/evaluation/results/voice-<date>/before.json
   ```

   It must print `SETUP OK`. Fix the account until it does.

## During the session

For each command in `voice/corpus.json`, the speaker and device given there (6 per speaker per device):

1. Open the command panel, record, and say the `say` text naturally (no need to be word-perfect).
2. When the review panel appears, **do not change anything yet**. Record in `results.csv`:
   - `transcript_shown`: the transcript text as shown;
   - `heading_shown`: the panel heading (for example `Complete task`, `Move scheduled task`);
   - `target_shown`: the task the panel names, empty if none;
   - `question_shown`: `yes` if the panel asks a question or asks you to choose (for example between the two
     "Team meeting notes" tasks, or for the time), otherwise `no`; `question_text`: the question;
   - `fields_corrected`: `yes` if you would have had to change anything before confirming;
   - `error`: any error message (transcription failed, provider unavailable, ...), else empty;
   - `device`, `os`, `browser`, `browser_version` (Chrome: `chrome://version`; Safari: Settings > About),
     `app_commit`, `spoken_at` (date and time), `speaker_id`.
3. Press **Cancel**. Set `cancelled` to `yes`. Never confirm a command during the evaluation: the write check
   relies on the account staying exactly as it was.

## After the session

```
node --env-file-if-exists=.env tests/evaluation/voice-snapshot.mjs take tests/evaluation/results/voice-<date>/after.json
node tests/evaluation/voice-snapshot.mjs compare tests/evaluation/results/voice-<date>/before.json tests/evaluation/results/voice-<date>/after.json tests/evaluation/results/voice-<date>/writes-check.json
node --import tsx tests/evaluation/score-voice.ts tests/evaluation/results/voice-<date>
```

`WRITE CHECK: no change` means zero unconfirmed writes. Any change is listed and fails the gate.

## How a command is scored

- **Correct before correction**: the heading matches the expected intent and the named task is the expected
  target (create and plan commands have no target).
- **V10** ("Complete the team meeting notes"): two tasks share the name, so the panel must ask which one. Picking
  one is wrong even if it happens to be the right one.
- **V15** ("Schedule Write report at 5") and **V18** ("Move Read chapter 4 to later"): the time is unclear, so the
  panel must ask for it. Choosing a time is wrong.
- The gate is NOT RUN (not FAIL) when the session is incomplete: missing rows, a speaker without consent, fewer
  than 2 speakers, a device type missing, a command not cancelled, or no write check.
