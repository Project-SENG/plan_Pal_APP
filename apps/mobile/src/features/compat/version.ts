/**
 * DC-051: versions and the API contract number this build was made for.
 * Keep API_CONTRACT in step with the API's API_CONTRACT_VERSION when the app is rebuilt against a new contract.
 */
export const API_CONTRACT = 1;

const VERSION = /^\d{1,5}\.\d{1,5}\.\d{1,5}$/;

export const isVersion = (value: unknown): value is string => typeof value === 'string' && VERSION.test(value);

/** Negative, zero or positive, like a sort comparator. Both inputs must be d.d.d. */
export function compareVersions(a: string, b: string): number {
  const left = a.split('.').map(Number);
  const right = b.split('.').map(Number);
  for (let index = 0; index < 3; index++) {
    const difference = (left[index] ?? 0) - (right[index] ?? 0);
    if (difference !== 0) return difference;
  }
  return 0;
}
