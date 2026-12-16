/**
 * DC-020 browser-side helpers (pure functions) and the security guards:
 * the provider key never reaches the frontend, and nothing in the voice
 * path logs or stores audio.
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { captureProblem, captureSupport, downsample, encodeWav, formatSeconds, joinChunks, TARGET_RATE } from '../../apps/web/src/features/voice/audio.js';
import { checkWav } from '../../apps/api/src/modules/transcription/wav.js';

const root = path.resolve(import.meta.dirname, '../..');
function files(dir: string, pattern: RegExp): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).flatMap((name) => {
    const full = path.join(dir, name);
    return statSync(full).isDirectory() ? files(full, pattern) : pattern.test(name) ? [full] : [];
  });
}

describe('WAV encoding in the browser matches what the server accepts', () => {
  it('encodes 16-bit mono 16 kHz PCM with an exact header', () => {
    const wav = encodeWav(new Float32Array(TARGET_RATE)); // 1 second
    expect(wav.length).toBe(44 + 32_000);
    expect(new TextDecoder().decode(wav.subarray(0, 4))).toBe('RIFF');
    expect(checkWav(wav)).toEqual({ ok: true, seconds: 1 });
  });
  it('clamps and scales samples to 16-bit', () => {
    const wav = encodeWav(new Float32Array([1, -1, 0.5, 2, -2, 0]));
    const view = new DataView(wav.buffer);
    expect([0, 1, 2, 3, 4, 5].map((i) => view.getInt16(44 + i * 2, true))).toEqual([32767, -32768, 16383, 32767, -32768, 0]);
  });
  it('a full 30-second recording passes the server check; one sample more does not', () => {
    expect(checkWav(encodeWav(new Float32Array(30 * TARGET_RATE)))).toEqual({ ok: true, seconds: 30 });
    expect(checkWav(encodeWav(new Float32Array(30 * TARGET_RATE + 1)))).toMatchObject({ ok: false, reason: 'too_long' });
  });
});

describe('downsampling and joining', () => {
  it('converts 48 kHz and 44.1 kHz input to 16 kHz with the right length', () => {
    expect(downsample(new Float32Array(48_000), 48_000).length).toBe(16_000);
    expect(downsample(new Float32Array(44_100), 44_100).length).toBe(16_000);
    expect(downsample(new Float32Array(16_000), 16_000).length).toBe(16_000);
    expect(() => downsample(new Float32Array(8), 8_000)).toThrow(/too low/);
  });
  it('averages each window (keeps a steady level, removes alternating noise)', () => {
    expect([...downsample(new Float32Array(9).fill(0.5), 48_000)]).toEqual([0.5, 0.5, 0.5]);
    expect([...downsample(new Float32Array([1, -1, 0, 1, -1, 0]), 48_000)]).toEqual([0, 0]);
  });
  it('never keeps more than the 30-second cap', () => {
    const joined = joinChunks([new Float32Array([1, 2, 3]), new Float32Array([4, 5, 6])], 4);
    expect([...joined]).toEqual([1, 2, 3, 4]);
    expect(joinChunks([], 10).length).toBe(0);
  });
});

describe('capture problems are explicit', () => {
  it('maps browser errors', () => {
    const named = (name: string) => Object.assign(new Error(name), { name });
    expect(captureProblem(named('NotAllowedError'))).toBe('denied');
    expect(captureProblem(named('SecurityError'))).toBe('denied');
    expect(captureProblem(named('NotFoundError'))).toBe('no_device');
    expect(captureProblem(named('NotReadableError'))).toBe('busy');
    expect(captureProblem(new Error('other'))).toBe('failed');
    expect(captureProblem(null)).toBe('failed');
  });
  it('checks the browser before asking for the microphone', () => {
    expect(captureSupport({ isSecureContext: false, hasGetUserMedia: true, hasAudioContext: true })).toBe('insecure');
    expect(captureSupport({ isSecureContext: true, hasGetUserMedia: false, hasAudioContext: true })).toBe('unsupported');
    expect(captureSupport({ isSecureContext: true, hasGetUserMedia: true, hasAudioContext: false })).toBe('unsupported');
    expect(captureSupport({ isSecureContext: true, hasGetUserMedia: true, hasAudioContext: true })).toBeNull();
  });
});

describe('the voice page stops at the editable transcript (Section 6 pipeline)', () => {
  it('never writes a task itself: no /api/v1/tasks call in the voice code (actions go interpret -> preview -> confirm)', () => {
    const dir = path.join(root, 'apps/web/src/features/voice');
    const code = readdirSync(dir).filter((name) => /\.(ts|tsx)$/.test(name)).map((name) => readFileSync(path.join(dir, name), 'utf8')).join('\n');
    expect(code).not.toContain('/api/v1/tasks');
    expect(code).not.toMatch(/Add as task/);
  });
});

describe('timer', () => {
  it('formats the timer', () => {
    expect(formatSeconds(0)).toBe('0:00');
    expect(formatSeconds(9.9)).toBe('0:09');
    expect(formatSeconds(30)).toBe('0:30');
  });
});

describe('security guards', () => {
  it('the provider key, model settings and provider host never appear in frontend code', () => {
    const sources = [...files(path.join(root, 'apps/web/src'), /\.(ts|tsx|js|jsx|css|html)$/), ...files(path.join(root, 'apps/web/dist'), /\.(js|html)$/)];
    expect(sources.length).toBeGreaterThan(0);
    for (const file of sources) {
      const text = readFileSync(file, 'utf8');
      expect(text, file).not.toMatch(/OPENAI|api\.openai\.com|TRANSCRIPTION_ALLOWED|(?<![A-Za-z0-9])sk-(?:proj-)?[A-Za-z0-9_-]{20,}/);
    }
    const example = readFileSync(path.join(root, '.env.example'), 'utf8');
    expect(example).not.toMatch(/^VITE_[A-Z_]*(OPENAI|TRANSCRI)/m); // only VITE_* reaches the browser
  });
  it('the voice path neither logs nor stores audio', () => {
    const voice = [...files(path.join(root, 'apps/api/src/modules/transcription'), /\.ts$/), ...files(path.join(root, 'apps/web/src/features/voice'), /\.(ts|tsx)$/)];
    expect(voice.length).toBeGreaterThanOrEqual(8);
    for (const file of voice) {
      const text = readFileSync(file, 'utf8');
      expect(text, file).not.toMatch(/console\.|\.log\.(info|debug|warn|error|trace)|localStorage|sessionStorage|indexedDB|caches\.|writeFile|createWriteStream|INSERT INTO/);
    }
    expect(readFileSync(path.join(root, 'apps/api/src/app.ts'), 'utf8')).toMatch(/Fastify\(\{ logger: false \}\)/);
  });
});
