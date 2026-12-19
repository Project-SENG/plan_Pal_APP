import { contractBundle, schemas, operations, object, statusErrorCodes } from './definitions.mjs';
import { semanticErrors } from './semantics.mjs';

// Ajv is supplied by the caller/its workspace. No app tooling is installed here.
export function createValidator(Ajv2020, addFormats) {
  const ajv = new Ajv2020({ allErrors: true, strict: false, validateFormats: true });
  addFormats(ajv);
  ajv.addFormat('binary', { type: 'string', validate: () => true }); // multipart transport validates actual bytes/duration
  ajv.addSchema(contractBundle);
  const compiled = new Map();
  const validate = (name, value, context) => {
    if (!schemas[name]) throw new Error(`Unknown schema ${name}`);
    if (!compiled.has(name)) compiled.set(name, ajv.compile({ $ref: `${contractBundle.$id}#/$defs/${name}` }));
    const fn = compiled.get(name);
    if (!fn(value)) return { valid: false, errors: structuredClone(fn.errors) };
    const errors = semanticErrors(name, value, context);
    return { valid: !errors.length, errors };
  };
  const empty = ajv.compile(object({}));
  const idParams = names => ajv.compile(object(Object.fromEntries(names.map(name => [name, schemas.UUID]))));
  function request(operationId, { params = {}, query = {}, body } = {}, context) {
    const op = operations.find(op => op.operationId === operationId);
    if (!op) throw new Error('Unknown operation');
    const names = [...op.path.matchAll(/\{([^}]+)\}/g)].map(match => match[1]);
    const fn = names.length ? idParams(names) : empty;
    if (!fn(params)) return { valid: false, errors: structuredClone(fn.errors) };
    if (op.input === 'query') {
      if (body !== undefined) return { valid: false, errors: [{ message: 'No body is allowed.' }] };
      return validate(op.request, query, context);
    }
    if (!empty(query)) return { valid: false, errors: structuredClone(empty.errors) };
    if (!op.request) return { valid: body === undefined, errors: body === undefined ? [] : [{ message: 'No body is allowed.' }] };
    return validate(op.request, body, context);
  }
  function response(operationId, status, body, context) {
    const op = operations.find(op => op.operationId === operationId);
    if (!op) throw new Error('Unknown operation');
    if (statusErrorCodes[status]) {
      const result = validate('ErrorEnvelope', body, context);
      if (result.valid && !statusErrorCodes[status].includes(body.error.code)) return { valid: false, errors: [{ message: 'Error code does not match HTTP status.' }] };
      return result;
    }
    if (status === 202 && op.async) return validate('JobReference', body, context);
    if (status !== op.status) return { valid: false, errors: [{ message: 'Undocumented success status.' }] };
    if (!op.response) return { valid: body === undefined, errors: body === undefined ? [] : [{ message: '204 cannot contain a body.' }] };
    return validate(op.response, body, context);
  }
  return { validate, request, response, ajv };
}
