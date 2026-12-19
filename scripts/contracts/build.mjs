import { createRequire } from 'node:module';
import { mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { schemas, operations, contractBundle, statusErrorCodes } from '../../packages/contracts/src/definitions.mjs';
import { requestExamples, responseExamples, ids } from '../../packages/contracts/fixtures/examples.mjs';
const require = createRequire(import.meta.url);
const yaml = require('js-yaml');
const root = fileURLToPath(new URL('../../', import.meta.url));
const component = name => ({ $ref: `#/components/schemas/${name}` });
function toOpenAPI(value) {
  if (Array.isArray(value)) return value.map(toOpenAPI);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, v]) => [key, key === '$ref' ? v.replace('#/$defs/', '#/components/schemas/') : toOpenAPI(v)]));
  return value;
}
const paths = {};
for (const op of operations) {
  const parameters = [...op.path.matchAll(/\{([^}]+)\}/g)].map(([, name]) => ({ name, in: 'path', required: true, schema: component('UUID'), example: ids.task }));
  if (op.input === 'query') {
    const input = schemas[op.request];
    for (const [name, schema] of Object.entries(input.properties)) parameters.push({ name, in: 'query', required: input.required.includes(name), schema: toOpenAPI(schema), ...(requestExamples[op.request][name] !== undefined ? { example: requestExamples[op.request][name] } : {}) });
  }
  const media = op.input === 'multipart' ? 'multipart/form-data' : 'application/json';
  const responses = {
    [op.status]: { description: op.status === 204 ? 'Deleted atomically; no response body.' : 'Schema-valid successful result.', ...(op.response ? { content: { 'application/json': { schema: component(op.response), example: responseExamples[op.response] } } } : {}) },
  };
  for (const code of Object.keys(statusErrorCodes)) responses[code] = { $ref: `#/components/responses/Error${code}` };
  if (op.async) responses[202] = { description: 'Owned queued job; poll status_url with backoff. Failed/cancelled/stale states never mean success.', content: { 'application/json': { schema: component('JobReference') } } };
  paths[op.path] ??= {};
  paths[op.path][op.method] = {
    operationId: op.operationId, tags: [op.path.split('/')[1]],
    summary: op.operationId.replace(/([A-Z])/g, ' $1'),
    security: op.public ? [] : [{ [op.receipt ? 'DeletionReceiptToken' : 'BearerAuth']: [] }],
    ...(parameters.length ? { parameters } : {}),
    ...(op.request && op.input !== 'query' ? { requestBody: { required: true, content: { [media]: { schema: component(op.request), example: requestExamples[op.request] } } } } : {}),
    responses,
    'x-plan-pal-contract': { requestSchema: op.request ?? null, input: op.input ?? (op.request ? 'json' : 'none'), paidProviderBoundary: Boolean(op.paid), idempotent: Boolean(op.idempotent), requiresOwnedResources: !op.public, domainRules: 'See dc002-decisions.md; schemas do not prove authorization or paid funding.' },
    ...(op.idempotent ? { description: 'Persist owner/key and canonical payload SHA-256 with the successful result in the mutation transaction. Same owner/key/payload replays the saved result; changed payload returns 409. Retain successful replay records for at least 24 hours. Domain version/expiry checks are evaluated for a new execution, not before returning an already committed successful replay.' } : {}),
  };
}
const errors = { 401: 'Authentication failed.', 403: 'Signed in and a member of the organization, but the role does not allow this action. Missing and foreign organizations return 404, never 403.', 404: 'Resource inaccessible or nonexistent; do not reveal ownership.', 409: 'Version/time conflict, expired/stale proposal or altered idempotent payload.', 422: 'Invalid application input; normalize framework schema errors into the same envelope.', 429: 'Service rate limit or funded AI quota exhausted; preserve input. Include reset_at when known.', 500: 'Unexpected server error.', 503: 'Provider unavailable; manual task operations remain usable.' };
const openapi = {
  openapi: '3.1.0', jsonSchemaDialect: 'https://json-schema.org/draft/2020-12/schema',
  info: { title: 'Plan Pal DC-002 contract', version: '0.1.0', description: 'Contract integrated with reviewed DC-001 commit d62968c. No deployed routes, live provider evaluation or independent acceptance claimed. Section 8 plus explicit list/classification and Section 18 additions. Independent reviewer A acceptance is pending.' },
  servers: [{ url: '/api/v1' }], paths,
  components: {
    securitySchemes: { BearerAuth: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT', description: 'Verify issuer/audience/expiry/revocation through the DC-003 identity boundary; never trust client owner IDs.' }, DeletionReceiptToken: { type: 'http', scheme: 'bearer', description: 'Opaque expiring capability scoped to one deletion receipt, delivered through the verified channel. Not a general API JWT.' } },
    schemas: toOpenAPI(schemas),
    responses: Object.fromEntries(Object.entries(errors).map(([code, description]) => [`Error${code}`, { description, content: { 'application/json': { schema: { allOf: [component('ErrorEnvelope'), { properties: { error: { properties: { code: { enum: statusErrorCodes[code] } } } } }] } } } }])),
  },
};
const outputs = {
  'packages/contracts/schemas/contracts.schema.json': JSON.stringify(contractBundle, null, 2) + '\n',
  'docs/architecture/api.yaml': yaml.dump(openapi, { lineWidth: 120, noRefs: true, sortKeys: false }),
  'docs/architecture/endpoint-inventory.md': '# DC-002 endpoint coverage\n\nAll paths are relative to `/api/v1`. Generated from the contract definitions. Examples are synthetic.\n\n| Method | Path | Input schema | Success schema | Source |\n|---|---|---|---|---|\n' + operations.map(op => `| ${op.method.toUpperCase()} | ${op.path} | ${op.request ?? 'No body / empty query'} | ${op.status} ${op.response ?? 'No body'} | ${op.path.startsWith('/lists') ? 'List additions' : /\/(jobs|consents|account)/.test(op.path) ? 'Section 18' : 'Section 8'} |`).join('\n') + '\n',
};
const checkOnly = process.argv.includes('--check');
for (const [file, content] of Object.entries(outputs)) {
  const target = path.join(root, file);
  if (checkOnly) {
    if (readFileSync(target, 'utf8') !== content) throw new Error(`Generated contract out of date: ${file}`);
  } else { mkdirSync(path.dirname(target), { recursive: true }); writeFileSync(target, content); }
}
console.log(`${checkOnly ? 'Checked' : 'Generated'} ${Object.keys(schemas).length} schemas and ${operations.length} HTTP operations.`);
