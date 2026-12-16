/**
 * DC-020 pure audio helpers (no browser APIs, unit-tested in Node).
 *
 * The one supported upload format is WAV, 16-bit PCM, mono, 16 kHz. Browsers
 * disagree on MediaRecorder codecs (Chrome/Firefox: webm/opus, Safari: mp4/aac),
 * so the page records raw samples with Web Audio and encodes them itself.
 */
export const TARGET_RATE = 16_000;
export const MAX_SECONDS = 30;
export const MIN_SECONDS = 0.25;
export const UPLOAD_TYPE = 'audio/wav';

/** Average each output sample over its input window (a simple low-pass, good enough for speech). */
export function downsample(input: Float32Array, fromRate: number, toRate = TARGET_RATE): Float32Array {
  if (!(fromRate > 0) || !(toRate > 0)) throw new Error('Invalid sample rate.');
  if (fromRate === toRate) return input.slice();
  if (fromRate < toRate) throw new Error('Microphone sample rate is too low.');
  const ratio = fromRate / toRate;
  const output = new Float32Array(Math.floor(input.length / ratio));
  for (let i = 0; i < output.length; i++) {
    const start = Math.floor(i * ratio);
    const end = Math.min(input.length, Math.max(start + 1, Math.floor((i + 1) * ratio)));
    let sum = 0;
    for (let j = start; j < end; j++) sum += input[j]!;
    output[i] = sum / (end - start);
  }
  return output;
}

/** Join captured chunks, keeping at most `maxSamples` (the 30-second cap is enforced on the data too). */
export function joinChunks(chunks: readonly Float32Array[], maxSamples: number): Float32Array {
  const total = Math.min(maxSamples, chunks.reduce((sum, chunk) => sum + chunk.length, 0));
  const joined = new Float32Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    if (offset >= total) break;
    const part = chunk.subarray(0, total - offset);
    joined.set(part, offset);
    offset += part.length;
  }
  return joined;
}

/** Encode mono float samples (-1..1) as a 16-bit PCM WAV file. */
export function encodeWav(samples: Float32Array, rate = TARGET_RATE): Uint8Array {
  const dataBytes = samples.length * 2;
  const bytes = new Uint8Array(44 + dataBytes);
  const view = new DataView(bytes.buffer);
  const text = (at: number, value: string) => { for (let i = 0; i < value.length; i++) bytes[at + i] = value.charCodeAt(i); };
  text(0, 'RIFF'); view.setUint32(4, 36 + dataBytes, true); text(8, 'WAVE');
  text(12, 'fmt '); view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true);
  view.setUint32(24, rate, true); view.setUint32(28, rate * 2, true); view.setUint16(32, 2, true); view.setUint16(34, 16, true);
  text(36, 'data'); view.setUint32(40, dataBytes, true);
  for (let i = 0; i < samples.length; i++) {
    const value = Math.max(-1, Math.min(1, samples[i]!));
    view.setInt16(44 + i * 2, value < 0 ? value * 0x8000 : value * 0x7fff, true);
  }
  return bytes;
}

export type CaptureProblem = 'insecure' | 'unsupported' | 'denied' | 'no_device' | 'busy' | 'failed' | 'interrupted';

export const CAPTURE_MESSAGES: Record<CaptureProblem, string> = {
  insecure: 'The microphone only works on a secure (https) page. Open Plan Pal over https, or add the task by typing.',
  unsupported: 'This browser cannot record audio. Try a current version of Chrome, Edge, Safari or Firefox, or add the task by typing.',
  denied: 'Microphone access is blocked. Allow the microphone for this site in your browser settings, then try again. You can also add the task by typing.',
  no_device: 'No microphone was found. Connect one and try again, or add the task by typing.',
  busy: 'The microphone is being used by another app. Close it and try again.',
  failed: 'The microphone stopped working. Try again, or add the task by typing.',
  interrupted: 'Recording stopped because you left the page. Nothing was sent. Start again when you are ready.',
};

/** Map a getUserMedia / Web Audio error to a user-facing problem. */
export function captureProblem(error: unknown): CaptureProblem {
  const name = typeof error === 'object' && error !== null && 'name' in error ? String((error as { name: unknown }).name) : '';
  if (name === 'NotAllowedError' || name === 'PermissionDeniedError' || name === 'SecurityError') return 'denied';
  if (name === 'NotFoundError' || name === 'DevicesNotFoundError' || name === 'OverconstrainedError') return 'no_device';
  if (name === 'NotReadableError' || name === 'TrackStartError' || name === 'AbortError') return 'busy';
  return 'failed';
}

/** What this browser can do, checked before asking for the microphone. */
export function captureSupport(env: { isSecureContext: boolean; hasGetUserMedia: boolean; hasAudioContext: boolean }): CaptureProblem | null {
  if (!env.isSecureContext) return 'insecure';
  if (!env.hasGetUserMedia || !env.hasAudioContext) return 'unsupported';
  return null;
}

export function formatSeconds(value: number): string {
  const whole = Math.max(0, Math.floor(value));
  return `0:${String(whole).padStart(2, '0')}`;
}
