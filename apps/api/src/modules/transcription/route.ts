/**
 * DC-020: POST /api/v1/transcriptions (DC-002 operation `transcribe`).
 *
 * Order of checks, so that nothing is sent to the provider unless every rule passes:
 *   1. identity (DC-003 onRequest hook, before the body is read)
 *   2. the feature is enabled on this server           -> else 503 PROVIDER_UNAVAILABLE
 *   3. the owner is funded for transcription           -> else 429 QUOTA_EXHAUSTED (Free has no AI/voice, Section 21)
 *   3b. DC-041: the owner allows AI sharing (current notice) -> else 422 CONSENT_REQUIRED, still before the body is read
 *   4. one recording, a valid 16 kHz mono PCM WAV, <= 30 s  -> else 422 VALIDATION_ERROR
 *   5. one transcription in flight per owner, and at most N a minute / a day (DC-029) -> else 429 RATE_LIMITED + Retry-After
 *   5b. DC-041: consent is read again just before the provider call (a revoke that landed meanwhile stops it)
 *   6. provider call, 20 s timeout, ONE attempt (the page promises the recording is sent once) -> failure 503 PROVIDER_UNAVAILABLE
 *   7. DC-041: consent revoked while the call ran -> the text is discarded, 422 CONSENT_REQUIRED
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
import { admit, type UsageGovernor } from '../usage/governor.js';
import { mayUsePaidFeature } from '../entitlements/gate.js';
import { FUNDING_HEADER, fundingOrganization } from '../usage/funding.js';
import type { EntitlementGate } from '../entitlements/service.js';
import { requireAiConsent, REVOKED_DURING_REQUEST, type ConsentGate } from '../consent/consent.js';

export const PROVIDER_TIMEOUT_MS = 20_000; // Section 12: 20-second server timeout
const MAX_TEXT = 2000; // DC-002 Transcription.text

export interface TranscriptionOptions {
  provider: TranscriptionProvider;
  model: string;
  allowedOwners: ReadonlySet<string>;
  /** DC-056: verified subscriptions that also unlock voice (the allow-list still applies). */
  entitlements?: EntitlementGate;
  timeoutMs?: number;
  /** DC-029 per-owner limits; defaults to LIMITS.transcriptionsPerMinute / PerDay. */
  limits?: OwnerLimits;
  now?: () => number;
  /** DC-048: shared (database) quotas, metering and provider protection. Absent: only the in-memory limits apply. */
  usage?: UsageGovernor;
}

const validator = createValidator(Ajv2020, formats) as { response(operation: string, status: number, output: unknown): { valid: boolean } };
const unavailable = (message: string) => new DomainError(503, 'PROVIDER_UNAVAILABLE', message);
export const VOICE_CONSENT_MESSAGE = 'Voice capture sends your recording to our AI provider. Turn on AI processing to use it, or add tasks by typing.';

export function registerTranscription(app: FastifyInstance, options: TranscriptionOptions | undefined, consent: ConsentGate) {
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

    const eligibleOwner = async (ownerId: string, funding?: string) => {
      const owner = ownerId.toLowerCase();
      if (!options) throw unavailable('Voice transcription is not available right now. You can add tasks by typing.');
      if (funding === undefined && !await mayUsePaidFeature(options.allowedOwners, options.entitlements, owner, 'voice', options.usage?.plan)) throw new DomainError(429, 'QUOTA_EXHAUSTED', 'Voice capture is part of paid plans. You can add tasks by typing for free.');
      return owner;
    };

    scope.post('/api/v1/transcriptions', {
      // Runs after the DC-003 identity check and BEFORE the body is read: when voice is off
      // or the owner is not funded, the upload is refused without buffering any audio.
      // DC-041: without AI-sharing consent nothing is read, so no recording ever reaches the provider.
      preParsing: async (request) => {
        const owner = await eligibleOwner(requireIdentity(request).ownerId, fundingOrganization(request.headers[FUNDING_HEADER])); // DC-071: an organization-funded upload skips the personal-plan gate only
        await requireAiConsent(consent, owner, VOICE_CONSENT_MESSAGE);
      },
    }, async (request, reply) => {
      const form = request.body instanceof AudioForm ? request.body : null;
      try {
        const funding = fundingOrganization(request.headers[FUNDING_HEADER]);
        const owner = await eligibleOwner(requireIdentity(request).ownerId, funding);
        if (!options) throw unavailable('Voice transcription is not available right now.');
        if (!form?.audio) throw new DomainError(422, 'VALIDATION_ERROR', 'Attach one recording in the "audio" field.');
        const check = checkWav(form.audio.bytes());
        if (!check.ok) throw new DomainError(422, 'VALIDATION_ERROR', WAV_MESSAGES[check.reason]);
        await requireAiConsent(consent, owner, VOICE_CONSENT_MESSAGE); // revoked since the upload began -> nothing is sent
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
          // DC-048: shared reservation (audio seconds measured from the bytes), made right before the only provider request.
          const ticket = await admit(options.usage, reply, { owner, feature: 'voice', model: options.model, audioSeconds: check.seconds, funded: options.allowedOwners.has(owner), ...(funding !== undefined ? { organizationId: funding } : {}) }, 'voice capture');
          // One attempt only (LIMITS.transcriptionMaxAttempts = 1), so the check above is the one just before the only provider request.
          let outcome: Awaited<ReturnType<typeof options.provider.transcribe>> | undefined;
          try {
            outcome = await withBoundedRetry((timeoutMs) => options.provider.transcribe({ audio: audio.bytes(), model: options.model, timeoutMs }),
              { timeoutMs: options.timeoutMs ?? PROVIDER_TIMEOUT_MS, maxAttempts: LIMITS.transcriptionMaxAttempts });
          } finally {
            // Settled once, also when the provider call throws. DC-058: a failed call gives the voice seconds back.
            const delivered: boolean | 'unknown' = outcome?.kind === 'timeout' ? 'unknown' : outcome !== undefined && outcome.kind !== 'error';
            if (ticket) await options.usage?.settle(ticket, null, delivered);
          }
          if (outcome.kind === 'timeout') throw unavailable('Transcription took too long. Nothing was saved. Try again or type the task.');
          if (outcome.kind === 'error') throw unavailable('Transcription is unavailable right now. Nothing was saved. Try again or type the task.');
          await requireAiConsent(consent, owner, REVOKED_DURING_REQUEST); // revoked during the call -> discard the text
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
