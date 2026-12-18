/**
 * DC-029: the API's normal log. One JSON line per response, built from an
 * allow-list of fields, so task text, notes, command text, transcripts, audio,
 * query strings, tokens, cookies and provider or database error messages can
 * never reach it. Errors are recorded by code and class name only: a pg error
 * message, for example, can quote the row values that caused it.
 */
import type { FastifyInstance, FastifyRequest } from 'fastify';

export type AccessLogEntry = Readonly<{
  at: string;
  request_id: string;
  method: string;
  /** The route TEMPLATE (e.g. /api/v1/tasks/:id), never the requested URL or its query. */
  route: string;
  status: number;
  ms: number;
  error_code?: string;
  error_type?: string;
  /** DC-051: `platform/version[/build]` from a strictly validated header; absent for web and unknown clients. */
  client?: string;
}>;
export type AccessLogSink = (entry: AccessLogEntry) => void;

declare module 'fastify' { interface FastifyRequest { logError: { code?: string; type?: string } | null } }

const METHODS = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']);
const SAFE_CODE = /^[A-Z][A-Z0-9_]{0,40}$/;
const SAFE_TYPE = /^[A-Za-z][A-Za-z0-9_]{0,60}$/;

/** Record what went wrong without its message. Called by the app's error handlers. */
export function noteError(request: FastifyRequest, code: string, error?: unknown) {
  const type = error instanceof Error ? error.constructor.name : undefined;
  request.logError = {
    ...(SAFE_CODE.test(code) ? { code } : {}),
    ...(type && SAFE_TYPE.test(type) ? { type } : {}),
  };
}

export function registerAccessLog(app: FastifyInstance, sink: AccessLogSink | undefined) {
  app.decorateRequest('logError', null);
  if (!sink) return;
  app.addHook('onResponse', async (request, reply) => {
    const entry: AccessLogEntry = {
      at: new Date().toISOString(),
      request_id: String(request.id),
      method: METHODS.has(request.method) ? request.method : 'OTHER',
      route: request.routeOptions.url ?? 'unmatched',
      status: reply.statusCode,
      ms: Math.round(reply.elapsedTime),
      ...(request.logError?.code ? { error_code: request.logError.code } : {}),
      ...(request.logError?.type ? { error_type: request.logError.type } : {}),
      ...(request.clientInfo ? { client: [request.clientInfo.platform, request.clientInfo.version, request.clientInfo.build].filter(Boolean).join('/') } : {}),
    };
    try { sink(entry); } catch { /* a broken log sink must never fail a request */ }
  });
}

/** The production sink: one line of JSON on stdout. */
export const stdoutAccessLog: AccessLogSink = (entry) => { process.stdout.write(`${JSON.stringify(entry)}\n`); };
