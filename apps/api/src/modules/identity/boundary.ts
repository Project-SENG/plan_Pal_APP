import type { FastifyInstance, FastifyRequest } from 'fastify';
import cors from '@fastify/cors';
import { IdentityError, type Identity, type IdentityVerifier } from './auth.js';
import type { DatabaseDependency } from '../../database.js';
import { ownedReferences, type OwnedResource } from './ownership.js';

declare module 'fastify' { interface FastifyRequest { identity: Identity | null } }

function containsOwnership(value: unknown): boolean {
  if (!value || typeof value !== 'object') return false;
  return Object.entries(value).some(([key, nested]) =>
    ['ownerid', 'userid', 'accountid'].includes(key.replace(/[^a-z]/gi, '').toLowerCase()) || containsOwnership(nested));
}

/** DC-029: deeper than any contract body. Checked without recursion, before the recursive scans below. */
export const MAX_INPUT_DEPTH = 32;
function deeperThan(value: unknown, limit: number): boolean {
  const stack: Array<[unknown, number]> = [[value, 1]];
  while (stack.length) {
    const [item, depth] = stack.pop()!;
    if (!item || typeof item !== 'object') continue;
    if (depth > limit) return true;
    for (const nested of Object.values(item)) stack.push([nested, depth + 1]);
  }
  return false;
}

export function requireIdentity(request: FastifyRequest): Identity {
  if (!request.identity) throw new IdentityError();
  return request.identity;
}

export function registerIdentity(app: FastifyInstance, verifier: IdentityVerifier | undefined, allowedOrigins: readonly string[], database: DatabaseDependency) {
  const sendError = (request: FastifyRequest, status: number, code: string, message: string) =>
    ({ status, payload: { error: { code, message, requestId: request.id } } });
  app.decorateRequest('identity', null);
  void app.register(cors, {
    origin: [...allowedOrigins], credentials: false,
    methods: ['GET', 'POST', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Authorization', 'Content-Type', 'Idempotency-Key', 'X-Request-Id', 'X-Plan-Pal-Client', 'X-Plan-Pal-Api-Contract'], // DC-047 tracing, DC-051 client version
    exposedHeaders: ['X-Request-Id'],
    strictPreflight: true,
  });
  // Root hook covers future domain handlers as well as unknown private routes.
  app.addHook('onRequest', async (request, reply) => {
    let path: string;
    try { path = decodeURIComponent(request.url.split('?')[0] ?? ''); }
    catch { return reply.code(422).send({ error: { code: 'VALIDATION_ERROR', message: 'Invalid request path.', requestId: request.id } }); }
    // Fastify decodes percent-encoded static path segments when routing. Gate
    // the decoded URL AND resolved route so encoded /api/v1 cannot bypass auth.
    const route = request.routeOptions.url;
    if (path !== '/api/v1' && !path.startsWith('/api/v1/') && route !== '/api/v1' && !route?.startsWith('/api/v1/')) return;
    reply.header('Cache-Control', 'no-store');
    reply.header('Vary', 'Origin');
    const origin = request.headers.origin;
    if (origin && !allowedOrigins.includes(origin)) {
      const err = sendError(request, 403, 'UNAUTHENTICATED', 'Origin is not allowed.');
      return reply.code(err.status).send(err.payload);
    }
    if (request.method === 'OPTIONS') return;
    // DC-002 explicitly defines public deletion email/token flows. Their
    // own proof/rate-limit handlers belong to the deletion task, not DC-003.
    const publicDeletion = request.method === 'POST' &&
      (path === '/api/v1/account/deletion-requests' || path === '/api/v1/account/deletion-requests/verify');
    const receipt = request.method === 'GET' && /^\/api\/v1\/account\/deletion-requests\/[0-9a-f-]{36}$/i.test(path ?? '');
    // DC-051: the app reads the version policy before it can sign in.
    const clientPolicy = request.method === 'GET' && path === '/api/v1/client-policy';
    if (publicDeletion || receipt || clientPolicy) return;
    const header = request.headers.authorization;
    if (!header || !/^Bearer [^\s,]+$/i.test(header) || header.length > 16384) {
      const err = sendError(request, 401, 'UNAUTHENTICATED', 'Sign in to continue.');
      return reply.code(err.status).send(err.payload);
    }
    if (!verifier) {
      const err = sendError(request, 503, 'PROVIDER_UNAVAILABLE', 'Sign-in service is unavailable.');
      return reply.code(err.status).send(err.payload);
    }
    try { request.identity = await verifier.verify(header.slice(7)); }
    catch (error) {
      const unavailable = error instanceof IdentityError && error.unavailable;
      const err = sendError(request, unavailable ? 503 : 401, unavailable ? 'PROVIDER_UNAVAILABLE' : 'UNAUTHENTICATED', unavailable ? 'Sign-in service is unavailable.' : 'Your session is invalid or expired.');
      return reply.code(err.status).send(err.payload);
    }
    // DC-040: a confirmed deletion ends access at once, even while the provider
    // account still exists. Only the deletion request itself may be retried; it
    // demands a fresh re-authentication.
    if (!database.deletionPending || (request.method === 'POST' && route === '/api/v1/account/deletion')) return;
    let pending: boolean;
    try { pending = await database.deletionPending(request.identity.ownerId); }
    catch {
      const err = sendError(request, 503, 'PROVIDER_UNAVAILABLE', 'Data service is unavailable.');
      return reply.code(err.status).send(err.payload);
    }
    if (pending) {
      const err = sendError(request, 401, 'UNAUTHENTICATED', 'Your session is invalid or expired.');
      return reply.code(err.status).send(err.payload);
    }
  });
  app.addHook('preValidation', async (request, reply) => {
    // DC-029: a small but deeply nested body made the recursive scans overflow the stack (500).
    if (deeperThan(request.body, MAX_INPUT_DEPTH) || deeperThan(request.query, MAX_INPUT_DEPTH)) {
      return reply.code(422).send({ error: { code: 'VALIDATION_ERROR', message: 'Invalid request.', requestId: request.id } });
    }
    if (containsOwnership(request.body) || containsOwnership(request.query)) {
      return reply.code(422).send({ error: { code: 'VALIDATION_ERROR', message: 'Ownership is assigned by the server.', requestId: request.id } });
    }
  });
  app.addHook('preHandler', async (request, reply) => {
    if (!request.identity) return;
    let pathname: string;
    try { pathname = decodeURIComponent(request.url.split('?')[0] ?? ''); }
    catch { return reply.code(422).send({ error: { code: 'VALIDATION_ERROR', message: 'Invalid resource path.', requestId: request.id } }); }
    const match = /^\/api\/v1\/(tasks|lists|availability|schedule|plans|commands|jobs)\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:\/|$)/i.exec(pathname);
    let references;
    try { references = [...ownedReferences(request.body), ...ownedReferences(request.query)]; }
    catch { return reply.code(422).send({ error: { code: 'VALIDATION_ERROR', message: 'Invalid resource reference.', requestId: request.id } }); }
    // Confirmation consumes the draft. Its transaction checks the owner's execution
    // record first and requires an owned draft for every new execution.
    const confirming = request.method === 'POST' && request.routeOptions.url === '/api/v1/commands/:id/confirm';
    if (match && !confirming) references.push({ kind: match[1]?.toLowerCase() as OwnedResource, id: match[2] as string });
    if (!references.length) return;
    if (!database.ownsResource) return reply.code(503).send({ error: { code: 'PROVIDER_UNAVAILABLE', message: 'Data service is unavailable.', requestId: request.id } });
    for (const {kind,id} of references) {
      if (!await database.ownsResource(request.identity, kind, id)) return reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'Resource not found.', requestId: request.id } });
    }
  });
  app.get('/api/v1/identity/session', { schema: { response: { 200: {
    type: 'object', additionalProperties: false, required: ['owner_id', 'session_id'],
    properties: { owner_id: { type: 'string', format: 'uuid' }, session_id: { type: 'string', format: 'uuid' } },
  } } } }, async (request) => {
    const identity = requireIdentity(request);
    return { owner_id: identity.ownerId, session_id: identity.sessionId };
  });
}
