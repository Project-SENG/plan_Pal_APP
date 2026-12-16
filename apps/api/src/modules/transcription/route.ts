/**
 * DC-020: POST /api/v1/transcriptions (DC-002 operation `transcribe`).
 *
 * Order of checks, so that nothing is sent to the provider unless every rule passes:
 *   1. identity (DC-003 onRequest hook, before the body is read)
 *   2. the feature is enabled on this server           -> else 503 PROVIDER_UNAVAILABLE
 *   3. the owner is funded for transcription           -> else 429 QUOTA_EXHAUSTED (Free has no AI/voice, Section 21)
 *   4. one recording, a valid 16 kHz mono PCM WAV, <= 30 s  -> else 422 VALIDATION_ERROR
 *   5. one transcription in flight per owner, and at most N a minute / a day (DC-029) -> else 429 RATE_LIMITED + Retry-After
 *   6. provider call, 20 s timeout, ONE attempt (the page promises the recording is sent once) -> failure 503 PROVIDER_UNAVAILABLE
 * The text is returned once and never stored. The request buffer is overwritten afterwards.
 * Nothing about the request is logged (the API runs with logging off).
 */
import type { FastifyInstance } from 'fastify';
import { Ajv2020 } from 'ajv/dist/2020.js';
import formats from 'ajv-formats';
// @ts-expect-error DC-002 publishes its validator as an untyped ES module.
import { createValidator } from '@plan-pal/contracts/validation';
import { DomainError } from '../domain/http.js';
import { requireIdentity } from '../identity/boundary.js';
import { AudioForm, parseAudioForm } from './multipart.js';
import type { TranscriptionProvider } from './provider.js';
import { checkWav, MAX_UPLOAD_BYTES, WAV_MESSAGES } from './wav.js';
import { LIMITS, OwnerThrottle, withBoundedRetry, type OwnerLimits } from '../../security/limits.js';

export const PROVIDER_TIMEOUT_MS = 20_000; // Section 12: 20-second server timeout
const MAX_TEXT = 2000; // DC-002 Transcription.text

export interface TranscriptionOptions {
  provider: TranscriptionProvider;
  model: string;
  allowedOwners: ReadonlySet<string>;
  timeoutMs?: number;
  /** DC-029 per-owner limits; defaults to LIMITS.transcriptionsPerMinute / PerDay. */
  limits?: OwnerLimits;
  now?: () => number;
}

const validator = createValidator(Ajv2020, formats) as { response(operation: string, status: number, output: unknown): { valid: boolean } };
const unavailable = (message: string) => new DomainError(503, 'PROVIDER_UNAVAILABLE', message);

export function registerTranscription(app: FastifyInstance, options: TranscriptionOptions | undefined) {
  const inFlight = new Set<string>();
  const throttle = new OwnerThrottle(options?.limits ?? { perMinute: LIMITS.transcriptionsPerMinute, perDay: LIMITS.transcriptionsPerDay });
  void app.register(async (scope) => {
    // Multipart is accepted on this route only. The limit is checked while the body streams in.
    scope.addContentTypeParser('multipart/form-data', { parseAs: 'buffer', bodyLimit: MAX_UPLOAD_BYTES + 16_384 }, (request, body, done) => {
      try { done(null, parseAudioForm(body as Buffer, request.headers['content-type'])); }
      catch (error) { (body as Buffer).fill(0); done(error as Error, undefined); }
    });
    // Any other body type on this route (e.g. a bare `audio/wav` upload) is a client error, not a 500.
    // Bounded like the real parser; it runs after the eligibility check, so Free/off never get here.
    scope.addContentTypeParser('*', { parseAs: 'buffer', bodyLimit: MAX_UPLOAD_BYTES + 16_384 }, (_request, body, done) => {
      (body as Buffer).fill(0);
      done(new DomainError(422, 'VALIDATION_ERROR', 'Send the recording as multipart/form-data with one "audio" file.'), undefined);
    });

    const eligibleOwner = (ownerId: string) => {
      const owner = ownerId.toLowerCase();
      if (!options) throw unavailable('Voice transcription is not available right now. You can add tasks by typing.');
      if (!options.allowedOwners.has(owner)) throw new DomainError(429, 'QUOTA_EXHAUSTED', 'Voice capture is part of paid plans. You can add tasks by typing for free.');
      return owner;
    };

    scope.post('/api/v1/transcriptions', {
      // Runs after the DC-003 identity check and BEFORE the body is read: when voice is off
      // or the owner is not funded, the upload is refused without buffering any audio.
      preParsing: async (request) => { eligibleOwner(requireIdentity(request).ownerId); },
    }, async (request, reply) => {
      const form = request.body instanceof AudioForm ? request.body : null;
      try {
        const owner = eligibleOwner(requireIdentity(request).ownerId);
        if (!options) throw unavailable('Voice transcription is not available right now.');
        if (!form?.audio) throw new DomainError(422, 'VALIDATION_ERROR', 'Attach one recording in the "audio" field.');
        const check = checkWav(form.audio.bytes());
        if (!check.ok) throw new DomainError(422, 'VALIDATION_ERROR', WAV_MESSAGES[check.reason]);
        if (inFlight.has(owner)) throw new DomainError(429, 'RATE_LIMITED', 'A recording is already being transcribed. Wait for it to finish.');
        const admitted = throttle.take(owner, options.now?.() ?? Date.now());
        if (!admitted.ok) {
          void reply.header('Retry-After', String(admitted.retryAfterSeconds));
          throw new DomainError(429, 'RATE_LIMITED', admitted.window === 'minute'
            ? 'Too many recordings in the last minute. Wait a moment and try again, or type the task.'
            : 'You have reached the daily limit for voice capture. You can still add tasks by typing.');
        }
        inFlight.add(owner);
        try {
          const audio = form.audio;
          const outcome = await withBoundedRetry((timeoutMs) => options.provider.transcribe({ audio: audio.bytes(), model: options.model, timeoutMs }),
            { timeoutMs: options.timeoutMs ?? PROVIDER_TIMEOUT_MS, maxAttempts: LIMITS.transcriptionMaxAttempts });
          if (outcome.kind === 'timeout') throw unavailable('Transcription took too long. Nothing was saved. Try again or type the task.');
          if (outcome.kind === 'error') throw unavailable('Transcription is unavailable right now. Nothing was saved. Try again or type the task.');
          const text = outcome.text.trim();
          if (text.length > MAX_TEXT) throw unavailable('The transcription could not be used. Try a shorter recording.');
          const payload = { text };
          if (!validator.response('transcribe', 200, payload).valid) throw new Error('Invalid transcription response.');
          return reply.code(200).send(payload);
        } finally {
          inFlight.delete(owner);
        }
      } finally {
        form?.wipe();
      }
    });
  });
}
