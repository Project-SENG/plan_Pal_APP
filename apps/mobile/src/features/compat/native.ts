import type { CompatHooks } from '../identity/session';
import { compatHeaders } from './clientInfo';
import { reportUpgradeRequired } from './store';

/** What the app's real API session uses: this build's headers, and the update screen on a 426 answer. */
export const nativeCompat: CompatHooks = {
  headers: () => compatHeaders(),
  upgradeRequired: reportUpgradeRequired,
};
