/**
 * DC-051: HTTP side of the client compatibility policy.
 *
 *   onRequest     unsupported or blocked client      -> 426 UPGRADE_REQUIRED (before sign-in is checked)
 *   preValidation feature switch off for this route  -> 503 PROVIDER_UNAVAILABLE (after sign-in)
 *   GET /api/v1/client-policy                        -> public; what the app reads on launch
 *
 * Errors keep the documented envelope {error:{code,message,requestId}}. UPGRADE_REQUIRED adds
 * machine-readable fields next to it. Only version strings are ever logged, never headers as sent.
 */
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { noteError } from '../../security/access-log.js';
import {
  CLIENT_HEADER, CONTRACT_HEADER, FLAG_ROUTES, PLATFORMS, evaluateClient, parseClientHeaders,
  type ClientInfo, type ClientPolicy, type FlagName,
} from './policy.js';

declare module 'fastify' { interface FastifyRequest { clientInfo: ClientInfo | null } }

export const POLICY_PATH = '/api/v1/client-policy';

const pathOf = (request: FastifyRequest) => {
  const raw = request.url.split('?')[0] ?? '';
  try { return decodeURIComponent(raw); } catch { return raw; }
};

export function registerClientCompatibility(app: FastifyInstance, policy: ClientPolicy) {
  app.decorateRequest('clientInfo', null);

  app.addHook('onRequest', async (request, reply) => {
    request.clientInfo = parseClientHeaders(request.headers[CLIENT_HEADER], request.headers[CONTRACT_HEADER]);
    const path = pathOf(request);
    if (request.method === 'OPTIONS' || path === POLICY_PATH || !(path === '/api/v1' || path.startsWith('/api/v1/'))) return;
    const verdict = evaluateClient(policy, request.clientInfo);
    if (verdict.supported) return;
    noteError(request, 'UPGRADE_REQUIRED');
    reply.header('Cache-Control', 'no-store');
    return reply.code(426).send({ error: {
      code: 'UPGRADE_REQUIRED',
      message: 'This version of Plan Pal is no longer supported. Update the app to continue.',
      requestId: request.id,
      reason: verdict.reason,
      platform: verdict.platform,
      minimum_version: verdict.minimumVersion,
      update_url: verdict.updateUrl,
    } });
  });

  // After authentication, so an anonymous caller still gets 401 and learns nothing about switches.
  app.addHook('preValidation', async (request, reply) => {
    const path = pathOf(request);
    for (const name of Object.keys(FLAG_ROUTES) as FlagName[]) {
      const guarded = FLAG_ROUTES[name];
      if (policy.flags[name] || request.method !== guarded.method || path !== guarded.path) continue;
      noteError(request, 'PROVIDER_UNAVAILABLE');
      return reply.code(503).send({ error: { code: 'PROVIDER_UNAVAILABLE', message: 'This feature is switched off right now. You can keep working by hand.', requestId: request.id } });
    }
  });

  const platformSchema = {
    type: 'object', additionalProperties: false, required: ['minimum_version', 'latest_version', 'update_url'],
    properties: { minimum_version: { type: 'string' }, latest_version: { type: 'string' }, update_url: { type: ['string', 'null'] } },
  } as const;
  app.get(POLICY_PATH, {
    schema: { response: { 200: {
      type: 'object', additionalProperties: false, required: ['contract', 'platforms', 'flags', 'client'],
      properties: {
        contract: { type: 'object', additionalProperties: false, required: ['current', 'minimum'], properties: { current: { type: 'integer' }, minimum: { type: 'integer' } } },
        platforms: { type: 'object', additionalProperties: false, required: [...PLATFORMS], properties: { ios: platformSchema, android: platformSchema } },
        flags: { type: 'object', additionalProperties: { type: 'boolean' } },
        client: { type: 'object', additionalProperties: false, required: ['status'], properties: { status: { enum: ['supported', 'update_required', 'unknown'] } } },
      },
    } } },
  }, async (request) => {
    const verdict = evaluateClient(policy, request.clientInfo);
    const platform = (name: (typeof PLATFORMS)[number]) => ({
      minimum_version: policy.platforms[name].minimumVersion,
      latest_version: policy.platforms[name].latestVersion,
      update_url: policy.platforms[name].updateUrl,
    });
    return {
      contract: { current: policy.contractVersion, minimum: policy.minimumContract },
      platforms: { ios: platform('ios'), android: platform('android') },
      flags: { ...policy.flags },
      client: { status: !request.clientInfo ? 'unknown' as const : verdict.supported ? 'supported' as const : 'update_required' as const },
    };
  });
}
