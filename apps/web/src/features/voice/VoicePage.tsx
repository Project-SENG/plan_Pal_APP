import { CommandPanel } from '../command/CommandPanel';
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { Banner, EmptyState, LoadingRows } from '../../components/Parts';
import { useShell } from '../../shell/ShellContext';
import { useIdentity } from '../identity/IdentityContext';
import { CAPTURE_MESSAGES, formatSeconds, MAX_SECONDS, type CaptureProblem } from './audio';
import { checkAvailability, transcribe, uploadFailure, type Availability, type UploadFailure } from './api';
import { browserCaptureProblem, CaptureCancelled, CaptureError, VoiceRecorder } from './recorder';
import './voice.css';

type Step =
  | { kind: 'idle' }
  | { kind: 'starting' }
  | { kind: 'recording'; startedAt: number }
  | { kind: 'uploading' }
  | { kind: 'failed'; failure: UploadFailure }
  | { kind: 'capture_problem'; problem: CaptureProblem }
  | { kind: 'text' };

/** Same page frame as the other shell pages: the shell moves focus to this h1 on navigation. */
function Page({ children }: { children: ReactNode }) {
  return (
    <div className="sh-page vc-page">
      <div className="sh-page-head"><h1 tabIndex={-1}>Type or speak a command</h1></div>
      {children}
    </div>
  );
}

export function VoicePage() {
  const { session } = useIdentity();
  if (!session) {
    return <Page><EmptyState title="Sign in to use voice capture" text="Recordings are linked to your private account."><Link className="pp-btn pp-btn--primary" to="/sign-in">Sign in</Link></EmptyState></Page>;
  }
  // Remount on account change: no recording or transcript carries over to another account.
  return <VoiceCapture key={session.user.id} />;
}

function VoiceCapture() {
  const { account } = useIdentity();
  const { openAddTask, notify } = useShell();
  const [availability, setAvailability] = useState<Availability | 'checking'>('checking');
  const [step, setStep] = useState<Step>({ kind: 'idle' });
  const [elapsed, setElapsed] = useState(0);
  const [text, setText] = useState('');
  const [limitReached, setLimitReached] = useState(false);
  const recording = useRef<Blob | null>(null); // kept in memory only, for one retry after a failure
  const upload = useRef(0); // ignore late answers after cancel / unmount
  const recorder = useRef<VoiceRecorder | null>(null);
  const inFlight = useRef<AbortController | null>(null); // the upload in progress, so Cancel can abort it

  const probe = useCallback(() => {
    setAvailability('checking');
    void checkAvailability(account).then(setAvailability);
  }, [account]);
  useEffect(() => { probe(); }, [probe]);

  const abortUpload = () => { inFlight.current?.abort(); inFlight.current = null; };

  const send = useCallback(async (blob: Blob) => {
    recording.current = blob;
    const id = ++upload.current;
    inFlight.current?.abort();
    const controller = new AbortController();
    inFlight.current = controller;
    setStep({ kind: 'uploading' });
    try {
      const result = await transcribe(account, blob, controller.signal);
      if (id !== upload.current) return;
      recording.current = null; // the audio is no longer needed
      setText(result);
      setStep({ kind: 'text' });
    } catch (error) {
      if (id !== upload.current) return;
      const failure = uploadFailure(error);
      if (!failure.retry) recording.current = null;
      if (failure.kind === 'paid') setAvailability('paid');
      setStep({ kind: 'failed', failure });
    } finally {
      if (inFlight.current === controller) inFlight.current = null;
    }
  }, [account]);

  useEffect(() => {
    const current = new VoiceRecorder({
      onLimit: (blob) => { setLimitReached(true); void send(blob); },
      onLost: (problem) => setStep({ kind: 'capture_problem', problem }),
    });
    recorder.current = current;
    const leave = () => { void current.cancel(); };
    // Switching apps, locking the phone or hiding the tab ends the recording; nothing is sent.
    const hidden = () => {
      if (document.visibilityState !== 'hidden' || !current.busy) return;
      void current.cancel().then(() => setStep({ kind: 'capture_problem', problem: 'interrupted' }));
    };
    window.addEventListener('pagehide', leave);
    document.addEventListener('visibilitychange', hidden);
    return () => {
      window.removeEventListener('pagehide', leave);
      document.removeEventListener('visibilitychange', hidden);
      upload.current++;
      recording.current = null;
      inFlight.current?.abort(); // leaving the page also abandons an upload in progress
      void current.cancel(); // leaving the page always releases the microphone, even mid-permission-prompt
    };
  }, [send]);

  useEffect(() => {
    if (step.kind !== 'recording') return;
    const tick = () => setElapsed(Math.min(MAX_SECONDS, (Date.now() - step.startedAt) / 1000));
    tick();
    const timer = setInterval(tick, 250);
    return () => clearInterval(timer);
  }, [step]);

  const start = async () => {
    recording.current = null;
    setLimitReached(false);
    setElapsed(0);
    setStep({ kind: 'starting' });
    try {
      await recorder.current!.start();
      setStep({ kind: 'recording', startedAt: Date.now() });
    } catch (error) {
      if (error instanceof CaptureCancelled) return; // Cancel or leaving the page already set the state
      setStep({ kind: 'capture_problem', problem: error instanceof CaptureError ? error.problem : 'failed' });
    }
  };
  const stop = async () => {
    const attempt = upload.current;
    let blob: Blob | null;
    try { blob = await recorder.current!.stop(); } catch { setStep({ kind: 'capture_problem', problem: 'failed' }); return; }
    if (blob && attempt === upload.current) await send(blob); // null: the 30-second limit already stopped and sent it
  };
  const cancel = async () => {
    upload.current++;
    recording.current = null;
    abortUpload();
    await recorder.current!.cancel();
    setStep({ kind: 'idle' });
    requestAnimationFrame(() => document.getElementById('cmd-text')?.focus());
  };
  const retry = () => { if (recording.current) void send(recording.current); };
  const discard = () => { recording.current = null; setStep({ kind: 'idle' }); };

  const controls = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (step.kind === 'starting' || step.kind === 'uploading' || step.kind === 'recording' || step.kind === 'failed') {
      controls.current?.querySelector('button')?.focus();
    }
  }, [step]);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      notify('Text copied.');
    } catch {
      // No clipboard access (older browser or blocked): select the text so the person can copy it.
      document.querySelector<HTMLTextAreaElement>('#cmd-text')?.select();
      notify('Press Ctrl+C (or Copy) to copy the selected text.');
    }
  };

  const typing = <button type="button" className="pp-btn" onClick={openAddTask}>Add task by typing</button>;

  const panel = (recorder: ReactNode) => <Page>
    <CommandPanel text={text} setText={setText} spoken={step.kind === 'text'}
      focusInput={step.kind === 'capture_problem'} reset={() => { setLimitReached(false); setStep({ kind: 'idle' }); }}
      recorder={recorder} extras={step.kind === 'text' && <>
        <button type="button" className="pp-btn" disabled={!text.trim()} onClick={() => void copy()}>Copy text</button>
        {typing}
        <button type="button" className="pp-btn" onClick={() => { setText(''); setStep({ kind: 'idle' }); }}>Record again</button>
      </>} />
    {limitReached && step.kind === 'text' && <p role="status">Recording stopped at the {MAX_SECONDS}-second limit.</p>}
  </Page>;

  if (availability === 'checking') return panel(<><LoadingRows /></>);
  if (availability === 'paid') {
    return panel(
      <>
        <EmptyState title="Voice capture is a paid feature" text="Type tasks for free, or upgrade to speak them.">
          <Link className="pp-btn pp-btn--primary" to="/plans">See plans</Link>{typing}
        </EmptyState>
      </>
    );
  }
  if (availability === 'off') {
    return panel(<><EmptyState title="Voice capture is not available right now" text="Nothing was recorded. You can add tasks by typing.">{typing}</EmptyState></>);
  }
  if (availability === 'offline' || availability === 'error') {
    return panel(
      <>
        <Banner kind="err" action={<button type="button" className="pp-btn" onClick={probe}>Try again</button>}>
          {availability === 'offline' ? 'You appear to be offline. Voice capture needs a connection.' : 'Voice capture could not be checked.'}
        </Banner>
      </>
    );
  }

  const browserProblem = browserCaptureProblem();
  const recordingNow = step.kind === 'recording';
  const capture = (
      <section className="vc" aria-label="Recorder">
        <p className="vc-hint">Speak one task, up to {MAX_SECONDS} seconds.</p>
        <p className="vc-hint" data-testid="voice-disclosure">
          Your recording is sent once to OpenAI, our speech-to-text provider, only to turn it into text.
          Plan Pal does not save the audio. OpenAI's published API data policy says audio sent for transcription is not used for training and is not kept.
        </p>

        {browserProblem && <Banner kind="warn" action={typing}>{CAPTURE_MESSAGES[browserProblem]}</Banner>}
        {step.kind === 'capture_problem' && <Banner kind="err" action={typing}>{CAPTURE_MESSAGES[step.problem]}</Banner>}
        {step.kind === 'failed' && (
          <Banner kind="err" action={step.failure.retry && recording.current
            ? <><button type="button" className="pp-btn" onClick={retry}>Retry</button><button type="button" className="pp-btn" onClick={discard}>Discard recording</button></>
            : typing}>
            {step.failure.message}
          </Banner>
        )}
        {limitReached && step.kind !== 'recording' && step.kind !== 'text' && <Banner kind="info">Recording stopped at the {MAX_SECONDS}-second limit.</Banner>}

        {recordingNow ? (
          <div className="vc-live" role="status" aria-live="polite">
            <span className="vc-dot" aria-hidden="true" />
            <span>Recording</span>
            <span className="vc-time" data-testid="voice-timer">{formatSeconds(elapsed)} / {formatSeconds(MAX_SECONDS)}</span>
          </div>
        ) : null}

        <div ref={controls} className="sh-actions" onKeyDown={event => { if (event.key === 'Escape') void cancel(); }}>
          {recordingNow ? (
            <>
              <button type="button" className="pp-btn pp-btn--primary" onClick={() => void stop()}>Stop and transcribe</button>
              <button type="button" className="pp-btn" onClick={() => void cancel()}>Cancel</button>
            </>
          ) : step.kind === 'uploading' ? (
            <>
              <span role="status">Transcribing…</span>
              <button type="button" className="pp-btn" onClick={() => void cancel()}>Cancel</button>
            </>
          ) : step.kind === 'starting' ? (
            <>
              <span role="status">Waiting for the microphone… Allow access if your browser asks.</span>
              <button type="button" className="pp-btn" onClick={() => void cancel()}>Cancel</button>
            </>
          ) : step.kind !== 'text' && !(step.kind === 'failed' && step.failure.retry && recording.current) ? (
            <button type="button" className="pp-btn pp-btn--primary" disabled={!!browserProblem} onClick={() => void start()}>Start recording</button>
          ) : null}
        </div>

      </section>
  );
  if (recordingNow || step.kind === 'starting' || step.kind === 'uploading' || (step.kind === 'failed' && recording.current)) {
    return <Page>{capture}</Page>;
  }
  return panel(capture);
}
