import { DomainError } from '../domain/http.js';

/** Header that names the funding organization on the voice upload (multipart has no JSON body). The command route uses `funding_organization_id` in its body. */
export const FUNDING_HEADER = 'x-funding-organization';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * DC-071: the explicit funding context of one AI call. Absent means personal. A value that is not a UUID is refused, never
 * ignored, so a typo can never turn an organization-funded call into a personal one.
 */
export function fundingOrganization(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string' || !UUID.test(value)) throw new DomainError(422, 'VALIDATION_ERROR', 'The funding organization must be an organization id.');
  return value.toLowerCase();
}
