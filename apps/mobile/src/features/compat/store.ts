import { useSyncExternalStore } from 'react';

/** What the server said about the update. Every field may be missing: the screen still works without them. */
export type UpgradeDetail = Readonly<{ minimumVersion: string | null; updateUrl: string | null; reason: string | null }>;
export type CompatState = Readonly<{ status: 'ok' }> | Readonly<{ status: 'update_required'; detail: UpgradeDetail }>;

const OK: CompatState = { status: 'ok' };
let state: CompatState = OK;
const listeners = new Set<() => void>();

const publish = (next: CompatState) => {
  state = next;
  for (const listener of listeners) listener();
};

export const getCompatState = () => state;

export function subscribeCompat(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Called by the API client on a 426 answer and by the launch check. The app stays on the update screen until it is replaced. */
export function reportUpgradeRequired(detail: UpgradeDetail) {
  publish({ status: 'update_required', detail });
}

/**
 * Called when a policy check answers "supported". The owner may raise a minimum by mistake and lower it again (the
 * corrective-release playbook); a phone that already saw the update screen must not stay on it for the rest of the session.
 */
export function clearUpgradeRequired() {
  if (state.status !== 'ok') publish(OK);
}

/** Tests only: a real update replaces the binary, which restarts the app. */
export function resetCompat() {
  publish(OK);
}

export const useCompatState = () => useSyncExternalStore(subscribeCompat, getCompatState, getCompatState);
