/**
 * DC-020 microphone capture. Raw samples stay in memory only (never in
 * storage, never logged) and are dropped on stop, cancel or error.
 */
import { captureProblem, captureSupport, encodeWav, downsample, joinChunks, MAX_SECONDS, TARGET_RATE, UPLOAD_TYPE, type CaptureProblem } from './audio';

export class CaptureError extends Error {
  constructor(readonly problem: CaptureProblem) { super(problem); }
}

/** start() was abandoned by cancel() (Cancel, leaving or hiding the page). Not an error to show. */
export class CaptureCancelled extends Error {
  constructor() { super('cancelled'); }
}

/** Collect raw input frames on the audio thread and post copies to the page. */
const WORKLET = `class PlanPalCapture extends AudioWorkletProcessor {
  process(inputs) { const channel = inputs[0] && inputs[0][0]; if (channel && channel.length) this.port.postMessage(channel.slice(0)); return true; }
}
registerProcessor('plan-pal-capture', PlanPalCapture);`;

type AudioContextClass = typeof AudioContext;

function audioContextClass(): AudioContextClass | undefined {
  return globalThis.AudioContext ?? (globalThis as unknown as { webkitAudioContext?: AudioContextClass }).webkitAudioContext;
}

export function browserCaptureProblem(): CaptureProblem | null {
  return captureSupport({
    isSecureContext: globalThis.isSecureContext === true,
    hasGetUserMedia: typeof navigator !== 'undefined' && typeof navigator.mediaDevices?.getUserMedia === 'function',
    hasAudioContext: audioContextClass() !== undefined,
  });
}

export interface RecorderEvents {
  /** The 30-second limit was reached; capture has already stopped. */
  onLimit(recording: Blob): void;
  /** The microphone was lost (unplugged, revoked) while recording; capture has stopped and audio is dropped. */
  onLost(problem: CaptureProblem): void;
}

export class VoiceRecorder {
  #stream: MediaStream | null = null;
  #context: AudioContext | null = null;
  #nodes: AudioNode[] = [];
  #chunks: Float32Array[] = [];
  #samples = 0;
  #rate = TARGET_RATE;
  #timer: ReturnType<typeof setTimeout> | null = null;
  #moduleUrl: string | null = null;
  #active = false;
  #starting = false;
  #attempt = 0;

  constructor(private readonly events: RecorderEvents) {}
  get active() { return this.#active; }
  /** Waiting for the microphone (permission prompt) or recording. */
  get busy() { return this.#active || this.#starting; }

  /**
   * Ask for the microphone and start capturing. Every await is followed by a check: if cancel() ran
   * meanwhile (Cancel, leaving or hiding the page), whatever was opened is closed again and start()
   * rejects with CaptureCancelled, so capture can never begin in the background.
   */
  async start(): Promise<void> {
    if (this.#active || this.#starting) return;
    const problem = browserCaptureProblem();
    if (problem) throw new CaptureError(problem);
    const attempt = ++this.#attempt;
    this.#starting = true;
    let stream: MediaStream | null = null;
    let context: AudioContext | null = null;
    let moduleUrl: string | null = null;
    const abandoned = () => attempt !== this.#attempt;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true }, video: false });
      if (abandoned()) throw new CaptureCancelled();
      const Context = audioContextClass()!;
      context = new Context();
      if (context.state === 'suspended') await context.resume();
      if (abandoned()) throw new CaptureCancelled();
      const source = context.createMediaStreamSource(stream);
      const sink = context.createGain();
      sink.gain.value = 0; // keep the graph running without playing the microphone back
      let capture: AudioNode;
      if (context.audioWorklet) {
        moduleUrl = URL.createObjectURL(new Blob([WORKLET], { type: 'text/javascript' }));
        await context.audioWorklet.addModule(moduleUrl);
        if (abandoned()) throw new CaptureCancelled();
        const node = new AudioWorkletNode(context, 'plan-pal-capture', { numberOfInputs: 1, numberOfOutputs: 1, channelCount: 1, channelCountMode: 'explicit' });
        node.port.onmessage = (event: MessageEvent<Float32Array>) => this.#add(event.data);
        capture = node;
      } else {
        // Older Safari: no AudioWorklet. The deprecated processor still delivers the same samples.
        const node = context.createScriptProcessor(4096, 1, 1);
        node.onaudioprocess = (event) => this.#add(event.inputBuffer.getChannelData(0).slice(0));
        capture = node;
      }
      source.connect(capture);
      capture.connect(sink);
      sink.connect(context.destination);
      // Nothing is awaited from here on, so a cancel cannot slip in before the recorder owns everything.
      this.#stream = stream;
      this.#context = context;
      this.#moduleUrl = moduleUrl;
      this.#nodes = [source, capture, sink];
      this.#rate = context.sampleRate;
      for (const track of stream.getAudioTracks()) track.addEventListener('ended', this.#lost);
      this.#chunks = [];
      this.#samples = 0;
      this.#active = true;
      this.#timer = setTimeout(() => this.#limit(), MAX_SECONDS * 1000);
    } catch (error) {
      // Close only what this attempt opened and never handed over (a newer start may own the recorder now).
      if (!(this.#active && this.#stream === stream)) {
        for (const track of stream?.getTracks() ?? []) track.stop();
        if (context && context.state !== 'closed') { try { await context.close(); } catch { /* already closed */ } }
        if (moduleUrl) URL.revokeObjectURL(moduleUrl);
      }
      if (error instanceof CaptureCancelled || abandoned()) throw new CaptureCancelled();
      throw error instanceof CaptureError ? error : new CaptureError(captureProblem(error));
    } finally {
      if (!abandoned()) this.#starting = false;
    }
  }

  /**
   * Stop and return the recording as a WAV blob, or null when nothing is recording (already stopped
   * by the 30-second limit, cancelled or lost), so Stop and the limit can never upload twice.
   * The microphone is released even if encoding fails. Raw samples are dropped.
   */
  async stop(): Promise<Blob | null> {
    if (!this.#active) return null;
    try {
      return this.#encode();
    } finally {
      await this.#release();
    }
  }

  /** Stop every track and drop the audio. Also abandons a start() that is still waiting. */
  async cancel(): Promise<void> {
    this.#attempt++;
    this.#starting = false;
    await this.#release();
  }

  #add(chunk: Float32Array) {
    if (!this.#active) return;
    const max = Math.ceil(MAX_SECONDS * this.#rate);
    if (this.#samples >= max) return;
    this.#chunks.push(chunk);
    this.#samples += chunk.length;
  }

  #encode(): Blob {
    const joined = joinChunks(this.#chunks, Math.floor(MAX_SECONDS * this.#rate));
    const wav = encodeWav(downsample(joined, this.#rate, TARGET_RATE), TARGET_RATE);
    joined.fill(0);
    return new Blob([wav as BlobPart], { type: UPLOAD_TYPE });
  }

  #limit = () => {
    if (!this.#active) return;
    let recording: Blob | null = null;
    try { recording = this.#encode(); } catch { recording = null; }
    // Released whatever happened; a failed encoding is reported like a lost microphone.
    const attempt = this.#attempt;
    void this.#release().then(() => {
      // Cancel may have run while the audio context was closing.
      if (attempt !== this.#attempt) return;
      if (recording) this.events.onLimit(recording);
      else this.events.onLost('failed');
    });
  };

  #lost = () => {
    if (!this.#active) return;
    void this.#release().then(() => this.events.onLost('failed'));
  };

  async #release() {
    this.#active = false;
    if (this.#timer) clearTimeout(this.#timer);
    this.#timer = null;
    for (const track of this.#stream?.getTracks() ?? []) { track.removeEventListener('ended', this.#lost); track.stop(); }
    this.#stream = null;
    for (const node of this.#nodes) { try { node.disconnect(); } catch { /* already disconnected */ } }
    this.#nodes = [];
    const context = this.#context;
    this.#context = null;
    if (context && context.state !== 'closed') { try { await context.close(); } catch { /* already closed */ } }
    if (this.#moduleUrl) URL.revokeObjectURL(this.#moduleUrl);
    this.#moduleUrl = null;
    for (const chunk of this.#chunks) chunk.fill(0);
    this.#chunks = [];
    this.#samples = 0;
  }
}
