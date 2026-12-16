/**
 * DC-029 loopback stand-ins for the two external services. Nothing here talks
 * to a real provider: the API under test is pointed at 127.0.0.1.
 *   - Supabase Auth: JWKS, GET /auth/v1/user, POST /rest/v1/rpc/planpal_session_active
 *   - OpenAI: POST /v1/audio/transcriptions and POST /v1/responses
 */
import { createServer } from 'node:http';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';

const listen = (server) => new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${server.address().port}`)));
const close = (server) => new Promise((resolve) => server.close(resolve));

export async function fakeSupabase() {
  const key = await generateKeyPair('ES256');
  const jwk = { ...await exportJWK(key.publicKey), kid: 'dc029', alg: 'ES256', use: 'sig' };
  const state = { available: true, revoked: new Set(), calls: 0 };
  const server = createServer((request, response) => {
    response.setHeader('Content-Type', 'application/json');
    if (request.url.endsWith('/jwks.json')) return response.end(JSON.stringify({ keys: [jwk] }));
    state.calls++;
    if (!state.available) { response.statusCode = 503; return response.end('{"message":"auth down"}'); }
    const token = String(request.headers.authorization ?? '').slice(7);
    const claims = JSON.parse(Buffer.from(token.split('.')[1] ?? '', 'base64url').toString('utf8') || '{}');
    if (request.url === '/auth/v1/user') return response.end(JSON.stringify({ id: claims.sub, email_confirmed_at: '2026-01-01T00:00:00Z' }));
    if (request.url === '/rest/v1/rpc/planpal_session_active') return response.end(JSON.stringify(!state.revoked.has(claims.session_id)));
    response.statusCode = 404; response.end('{}');
  });
  const url = await listen(server);
  /** A signed session token. `expiresIn` in seconds; negative = already expired. */
  const token = (owner, session, { expiresIn = 300 } = {}) => {
    const now = Math.floor(Date.now() / 1000);
    return new SignJWT({ role: 'authenticated', session_id: session })
      .setProtectedHeader({ alg: 'ES256', kid: 'dc029' }).setSubject(owner)
      .setIssuer(`${url}/auth/v1`).setAudience('authenticated')
      .setIssuedAt(now - 600).setExpirationTime(now + expiresIn).sign(key.privateKey);
  };
  return { url, state, token, close: () => close(server) };
}

/** `responses` and `transcriptions` are queues of { status, body }; when empty the defaults are used. */
export async function fakeOpenAI({ transcript = 'Buy milk' } = {}) {
  const state = { responses: [], transcriptions: [], seen: [] };
  const server = createServer((request, response) => {
    const chunks = [];
    request.on('data', (chunk) => chunks.push(chunk));
    request.on('end', () => {
      state.seen.push({ path: request.url, bytes: Buffer.concat(chunks).length });
      response.setHeader('Content-Type', 'application/json');
      const queue = request.url === '/v1/responses' ? state.responses : request.url === '/v1/audio/transcriptions' ? state.transcriptions : null;
      if (!queue) { response.statusCode = 404; return response.end('{}'); }
      const next = queue.shift();
      if (next) { response.statusCode = next.status; return response.end(JSON.stringify(next.body)); }
      if (request.url === '/v1/audio/transcriptions') return response.end(JSON.stringify({ text: transcript }));
      // A completed response whose only content is a refusal: the API turns it into a clarification question.
      return response.end(JSON.stringify({ id: 'resp_dc029', object: 'response', status: 'completed', model: 'test-model',
        output: [{ type: 'message', id: 'msg_dc029', role: 'assistant', status: 'completed', content: [{ type: 'refusal', refusal: 'Not understood.' }] }] }));
    });
  });
  const url = await listen(server);
  return { url: `${url}/v1`, state, close: () => close(server) };
}
