import type { AuthChangeEvent, Session } from '@supabase/supabase-js';

import { nativeCompat } from '../compat/native';
import { connection, monitoredFetch, OfflineError, type ConnectionMonitor } from '../offline/connection';
import type { OfflineStore } from '../offline/store';
import { authRedirect, type IdentityConfig } from './config';
import { AuthEvents } from './events';
import { AccountCache, AccountSession, ApiError, SessionExpiredError } from './session';
import type { SecureAuthStorage } from './storage';

/** The supabase-js auth methods the native adapter uses; tests mock this boundary. */
export interface AuthApi {
  getSession(): Promise<{ data: { session: Session | null }; error: unknown }>;
  onAuthStateChange(callback: (event: AuthChangeEvent, session: Session | null) => void): {
    data: { subscription: { unsubscribe(): void } };
  };
  signInWithPassword(credentials: { email: string; password: string }): Promise<{ error: unknown }>;
  signUp(credentials: { email: string; password: string; options?: { emailRedirectTo?: string } }): Promise<{ error: unknown }>;
  resetPasswordForEmail(email: string, options: { redirectTo: string }): Promise<{ error: unknown }>;
  exchangeCodeForSession(code: string): Promise<{ error: unknown }>;
  updateUser(attributes: { password: string }): Promise<{ error: unknown }>;
  signOut(options: { scope: 'local' }): Promise<{ error: unknown }>;
  startAutoRefresh(): Promise<void>;
  stopAutoRefresh(): Promise<void>;
}

export type IdentityStatus = 'unconfigured' | 'loading' | 'signedOut' | 'recovering' | 'signedIn';
export type IdentitySnapshot = Readonly<{ status: IdentityStatus; session: Session | null; notice: string | null }>;

type Fetch = (input: string, init?: RequestInit) => Promise<Response>;
/** DC-040: returns an access token from a fresh password sign-in, without replacing the stored session. */
export type Reauthenticate = (email: string, password: string) => Promise<string>;

const EXPIRED_NOTICE = 'Your session has expired. Please sign in again.';
/** supabase-js refreshes a token this long before it expires. */
const EXPIRY_MARGIN_MS = 90_000;
/** How long a cold launch waits for an expired token to refresh before it opens the saved data. */
export const OFFLINE_LAUNCH_MS = 5_000;
/** How long one request waits for a token refresh. The refresh itself goes on in the background. */
const REFRESH_WAIT_MS = 10_000;

const timeLeft = (session: Session) => (session.expires_at ? session.expires_at * 1000 - Date.now() : Number.POSITIVE_INFINITY);

/** The SDK could not reach the server, so the stored session is still the best knowledge. */
const isConnectionFailure = (error: unknown) => error instanceof TypeError || (error instanceof Error && error.name === 'AuthRetryableFetchError');

async function within<T>(work: Promise<T>, milliseconds: number): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([work, new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), milliseconds); })]);
  } finally {
    clearTimeout(timer);
  }
}

const CODE = /^[A-Za-z0-9._~-]{8,512}$/;

/**
 * Native identity adapter (DC-036). Supabase Auth stays behind this boundary:
 * screens call these methods and read snapshots, never the SDK directly.
 */
export class NativeIdentity {
  readonly events = new AuthEvents();
  readonly account: AccountSession;
  #snapshot: IdentitySnapshot = { status: 'loading', session: null, notice: null };
  #ready = false;
  /** Changes on every sign-in attempt and sign-out, so stale clean-up never touches a newer session. */
  #generation = 0;
  #expiring: Promise<void> | null = null;
  #recovering = false;
  readonly #listeners = new Set<(snapshot: IdentitySnapshot) => void>();

  constructor(
    private readonly auth: AuthApi,
    private readonly storage: SecureAuthStorage,
    private readonly config: IdentityConfig,
    fetchImpl: Fetch = (input, init) => fetch(input, init),
    private readonly reauthenticate?: Reauthenticate,
    /** The draft and saved lists kept for offline use (DC-039). */
    readonly offline: OfflineStore | null = null,
    private readonly monitor: ConnectionMonitor = connection,
  ) {
    this.account = new AccountSession(
      config.apiUrl,
      new AccountCache(),
      () => undefined,
      // Any 401 from the API (expired, revoked, deleted account) ends the session on this device.
      () => {
        this.#expiring = this.signOut(EXPIRED_NOTICE);
      },
      monitoredFetch(fetchImpl, monitor),
      nativeCompat,
    );
    auth.onAuthStateChange((event, session) => {
      // The SDK also reports "no session" when an expired token could not be refreshed because the
      // device is offline. restore() decides what a launch without a fresh session means.
      if (event === 'INITIAL_SESSION' && !session) return;
      this.events.accept(event, session);
    });
    this.events.subscribe((session, recovering) => {
      this.#recovering = Boolean(session && recovering);
      // A recovery session may only set a new password: it never reaches the API.
      this.account.accept(recovering ? null : session);
      // Offline data belongs to one signed-in account. The end of that session, or another account, deletes it.
      if (session && !recovering) this.offline?.open(session.user.id);
      else if (this.offline?.scope) void this.offline.purge();
      // If the app is closed before the new password is saved, the next cold
      // launch must not treat the recovery session as a normal sign-in.
      if (session && recovering) void this.storage.setItem(this.storage.recoveryKey, '1');
      if (this.#ready) this.#publish(session, recovering);
    });
  }

  get snapshot() {
    return this.#snapshot;
  }

  get recoveryAvailable() {
    return authRedirect(this.config, 'recovery') !== null;
  }

  subscribe(listener: (snapshot: IdentitySnapshot) => void) {
    this.#listeners.add(listener);
    listener(this.#snapshot);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  #publish(session: Session | null, recovering: boolean, notice = this.#snapshot.notice) {
    const status: IdentityStatus = !session ? 'signedOut' : recovering ? 'recovering' : 'signedIn';
    this.#snapshot = { status, session, notice: status === 'signedOut' ? notice : null };
    for (const listener of this.#listeners) listener(this.#snapshot);
  }

  #notify(notice: string) {
    this.#snapshot = { ...this.#snapshot, notice };
    for (const listener of this.#listeners) listener(this.#snapshot);
  }

  /**
   * Cold launch: read the Keychain/Keystore session. supabase-js refreshes an
   * expired access token here; a refresh the server rejects removes it. The
   * API then confirms the session is still active (not revoked or deleted).
   */
  async restore() {
    const stored = await this.#storedSession();
    const attempt = this.auth.getSession();
    // Only an expired token needs the network here, and offline the SDK keeps trying for about 25 seconds.
    const result = stored && timeLeft(stored) <= EXPIRY_MARGIN_MS ? await within(attempt, OFFLINE_LAUNCH_MS) : await attempt;
    if (stored && (result === null || isConnectionFailure(result.error))) {
      attempt.catch(() => undefined);
      this.#ready = true;
      this.monitor.lost();
      // Not a sign-out: the server has not rejected anything. Saved data opens, and request() sends
      // nothing until the token is fresh. A refresh that succeeds or is rejected later is an SDK event.
      if (!this.events.session) this.events.accept('INITIAL_SESSION', stored);
      else this.#publish(this.events.session, this.#recovering);
      return;
    }
    const { data, error } = result ?? (await attempt);
    // The marker without a live recovery in this process means the app was
    // closed mid-recovery. A link handled during this launch is not stale.
    if (!error && data.session && !this.#recovering && (await this.storage.getItem(this.storage.recoveryKey))) {
      this.#ready = true;
      await this.signOut('Password reset was not finished. Open the reset link again.');
      return;
    }
    this.#ready = true;
    const session = error ? null : data.session;
    if (session && session !== this.events.session) this.events.accept('INITIAL_SESSION', session);
    this.#publish(this.events.session, this.#recovering);
    if (this.#snapshot.status === 'signedIn') await this.verify();
    // No session, and not because of the connection: nothing may stay on the device.
    else if (this.#snapshot.status === 'signedOut' && !isConnectionFailure(error)) await this.offline?.purge();
  }

  /** The session saved on this device, also when its token has expired. Null while a password reset is unfinished. */
  async #storedSession(): Promise<Session | null> {
    try {
      if (await this.storage.getItem(this.storage.recoveryKey)) return null;
      const value = JSON.parse((await this.storage.getItem(this.storage.storageKey)) ?? 'null') as Partial<Session> | null;
      return typeof value?.access_token === 'string' && typeof value.refresh_token === 'string' && typeof value.user?.id === 'string' ? (value as Session) : null;
    } catch {
      return null;
    }
  }

  /**
   * The only way screens reach the API. An expired token is refreshed first: sending it would get a
   * 401, which ends the session and deletes the draft, although the person only lost the connection.
   */
  async request(path: string, init: RequestInit = {}): Promise<unknown> {
    const session = this.events.session;
    const left = session ? timeLeft(session) : Number.POSITIVE_INFINITY;
    if (session && left <= EXPIRY_MARGIN_MS && !(left > 0 && !this.monitor.state.online)) {
      if (!this.monitor.state.online) throw new OfflineError();
      const result = await within(this.auth.getSession(), REFRESH_WAIT_MS);
      const fresh = result?.data.session ?? null;
      if (fresh && fresh.access_token !== this.events.session?.access_token) this.events.accept('TOKEN_REFRESHED', fresh);
      if (!fresh && this.events.session === session && left <= 0) {
        if (result && !isConnectionFailure(result.error)) {
          await this.signOut(EXPIRED_NOTICE);
          throw new SessionExpiredError();
        }
        this.monitor.lost();
        throw new OfflineError();
      }
    }
    return this.account.request(path, init);
  }

  /** Confirms the session with the API. 401 signs out; offline keeps the local session. */
  async verify() {
    try {
      await this.account.request('/api/v1/identity/session');
      return true;
    } catch (error) {
      if (error instanceof SessionExpiredError) await this.#expiring;
      return false;
    }
  }

  /**
   * Back in the foreground: refresh first, then confirm with the API. While the
   * app was in the background auto-refresh was stopped, so the access token may
   * have expired. getSession() refreshes it (or removes a session the server
   * rejects) before verify() sends it, so an expired token never causes a 401.
   */
  async resume() {
    if (this.#snapshot.status !== 'signedIn') return false;
    const { data, error } = await this.auth.getSession();
    // Offline refresh failure: keep the local session and do not send a stale token.
    if (error) {
      if (isConnectionFailure(error)) this.monitor.lost();
      return false;
    }
    if (data.session && data.session !== this.events.session) this.events.accept('TOKEN_REFRESHED', data.session);
    return this.#snapshot.status === 'signedIn' ? this.verify() : false;
  }

  /** Called on AppState changes: refresh tokens only while the app is in the foreground. */
  async setForeground(active: boolean) {
    if (active) await this.auth.startAutoRefresh();
    else await this.auth.stopAutoRefresh();
  }

  async signIn(email: string, password: string) {
    this.#prepareSignIn();
    const result = await this.auth.signInWithPassword({ email: email.trim(), password });
    if (result.error) throw new Error('Unable to sign in. Check your email and password, or try again later.');
    if (this.#snapshot.status === 'signedIn') await this.verify();
  }

  async signUp(email: string, password: string) {
    this.#prepareSignIn();
    const redirect = authRedirect(this.config, 'confirm');
    const result = await this.auth.signUp({
      email: email.trim(),
      password,
      ...(redirect ? { options: { emailRedirectTo: redirect } } : {}),
    });
    if (result.error) throw new Error('Unable to complete this request. Please try again later.');
  }

  async requestRecovery(email: string) {
    const redirectTo = authRedirect(this.config, 'recovery');
    if (!redirectTo) throw new Error('Password recovery is not configured for this build.');
    this.#prepareSignIn();
    const result = await this.auth.resetPasswordForEmail(email.trim(), { redirectTo });
    if (result.error) throw new Error('Unable to complete this request. Please try again later.');
  }

  /**
   * Handles a verified link (recovery or email confirmation). The PKCE code is
   * useless without the verifier this device saved in secure storage, so a
   * link opened on another device or a replayed link fails safely.
   */
  async completeLink(params: { code?: unknown; error?: unknown; error_description?: unknown }) {
    if (typeof params.error === 'string' || typeof params.error_description === 'string') {
      throw new Error('This link is invalid or has expired. Request a new one.');
    }
    if (typeof params.code !== 'string' || !CODE.test(params.code)) {
      throw new Error('This link is invalid or has expired. Request a new one.');
    }
    this.#prepareSignIn();
    const result = await this.auth.exchangeCodeForSession(params.code);
    if (result.error) throw new Error('This link is invalid or has expired. Request a new one.');
  }

  /** Sets the new password from a recovery session, then signs out so the person signs in again. */
  async updatePassword(password: string) {
    if (this.#snapshot.status !== 'recovering') throw new Error('Open the password reset link again.');
    const result = await this.auth.updateUser({ password });
    if (result.error) throw new Error('Unable to complete this request. Please try again later.');
    await this.signOut('Password updated. Sign in with your new password.');
  }

  /**
   * DC-040 in-app account deletion. A fresh password sign-in proves it is the
   * account holder; the server revokes every session, deletes the sign-in
   * account and erases owned data. This device then clears its account data.
   */
  async deleteAccount(password: string, idempotencyKey: string): Promise<'completed' | 'processing'> {
    const email = this.#snapshot.session?.user.email;
    if (this.#snapshot.status !== 'signedIn' || !email) throw new Error('Sign in again to delete your account.');
    if (!this.reauthenticate) throw new Error('Account deletion is unavailable right now. Nothing was deleted. Try again later.');
    let proof: string;
    try {
      proof = await this.reauthenticate(email, password);
    } catch {
      throw new Error('Your password could not be confirmed. Nothing was deleted.');
    }
    let receipt: unknown;
    try {
      receipt = await this.account.request('/api/v1/account/deletion', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ reauthentication_token: proof, idempotency_key: idempotencyKey }),
      });
    } catch (error) {
      if (error instanceof SessionExpiredError) {
        await this.#expiring;
        throw new Error('Your session ended. Sign in again to delete your account.', { cause: error });
      }
      if (error instanceof ApiError && error.status === 503) {
        throw new Error('Account deletion is unavailable right now. Nothing was deleted. Try again later.', { cause: error });
      }
      throw new Error('Your account could not be deleted. Try again later.', { cause: error });
    }
    const state = receipt && typeof receipt === 'object' ? (receipt as { state?: unknown }).state : undefined;
    if (state !== 'completed' && state !== 'processing') throw new Error('Your account could not be deleted. Try again later.');
    await this.signOut(state === 'completed'
      ? 'Your account and its data were deleted. You have been signed out on every device.'
      : 'Your account was deleted and can no longer be used. Data removal finishes automatically.');
    return state;
  }

  #prepareSignIn() {
    this.#generation++;
    this.events.allowSignIn();
    this.account.allowSignIn();
  }

  /**
   * Logout and account switching. Local data goes first and never waits for
   * the network: the UI, the account cache and in-flight requests are cleared,
   * then the SDK removes the session and asks the server to revoke it.
   */
  async signOut(notice: string | null = null) {
    const attempt = ++this.#generation;
    this.events.signOut();
    this.account.signOut();
    const purged = this.offline?.purge();
    this.#snapshot = { status: 'signedOut', session: null, notice };
    for (const listener of this.#listeners) listener(this.#snapshot);
    let confirmed = true;
    try {
      const result = await this.auth.signOut({ scope: 'local' });
      if (result.error) confirmed = false;
    } catch {
      confirmed = false;
    }
    // Remove anything the SDK left behind unless a new sign-in already began.
    if (attempt === this.#generation) await this.storage.clear();
    await purged;
    if (!confirmed && notice === null) {
      this.#notify('Signed out on this device. Server sign-out could not be confirmed. Please try again when connected.');
    }
  }
}
