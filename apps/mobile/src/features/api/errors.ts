import { ApiError, SessionExpiredError } from '../identity/session';

/** The server answered, but not with the shape the contract promises. */
export class UnexpectedResponseError extends Error {
  constructor() {
    super('The server sent an unexpected response. Try again later.');
  }
}

/** Plain-language text for a failed call. Never includes tokens, IDs or raw server text beyond the validation detail. */
export function describeError(error: unknown): string {
  if (error instanceof SessionExpiredError) return error.message;
  if (error instanceof ApiError) {
    switch (error.code) {
      case 'VERSION_CONFLICT':
        return 'This task changed somewhere else. Reload it and try again.';
      case 'NOT_FOUND':
        return 'This task no longer exists.';
      case 'VALIDATION_ERROR':
        return error.detail ?? 'Some details need fixing.';
      case 'STALE_PROPOSAL':
      case 'EXPIRED_PROPOSAL':
        return 'This suggestion is out of date. Start again.';
      case 'TIME_CONFLICT':
        return 'Part of this plan overlaps something already scheduled. Create a new plan.';
      case 'RATE_LIMITED':
      case 'QUOTA_EXHAUSTED':
        return 'Too many requests. Try again in a moment.';
      case 'UPGRADE_REQUIRED':
        return 'This version of Plan Pal is no longer supported. Update the app to continue.';
      case 'PROVIDER_UNAVAILABLE':
        return 'The assistant is unavailable right now. You can still work by hand.';
      default:
        break;
    }
    if (error.status >= 500) return 'The service is unavailable. Try again later.';
    return error.detail ?? error.message;
  }
  if (error instanceof UnexpectedResponseError) return error.message;
  // fetch rejects with a TypeError when there is no connection.
  if (error instanceof TypeError) return 'No connection. Check your network and try again.';
  return 'Something went wrong. Try again.';
}
