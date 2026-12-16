import { useEffect, useState, type FormEvent } from 'react';
import { Link, useLocation } from 'react-router-dom';
import { BrandMark } from '../../components/Icons';
import { useIdentity } from './IdentityContext';
import { authClient, authEvents, authStorage, authStorageKey } from './client';
import { signOutOnDevice } from './logout';


type Mode = 'signin' | 'signup' | 'recovery' | 'password';
export function AuthScreen() {
  const { session, account, recovering } = useIdentity();
  const location = useLocation();
  const [mode, setMode] = useState<Mode>('signin');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const [verified, setVerified] = useState(false);
  useEffect(() => {
    setPassword(''); setError(''); setMessage('');
    if (recovering) setMode('password');
    else setMode(location.pathname === '/sign-up' ? 'signup' : location.pathname === '/reset-password' ? 'recovery' : 'signin');
  }, [location.pathname, recovering]);
  useEffect(() => {
    if (!session) return;
    let active = true;
    let latestCheck = 0;
    const check = () => {
      const checkId = ++latestCheck;
      void account.request('/api/v1/identity/session').then(() => {
        if (active && checkId === latestCheck) { setVerified(true); setError(''); }
      }).catch(() => { if (active && checkId === latestCheck) { setVerified(false); setError('Your account could not be verified. Please sign in again or try later.'); } });
    };
    check(); window.addEventListener('focus', check);
    return () => { active = false; window.removeEventListener('focus', check); };
  }, [session, account]);
  function switchMode(next: Mode) { setMode(next); setPassword(''); setError(''); setMessage(''); }
  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!authClient || busy) return;
    setBusy(true); setError(''); setMessage('');
    try {
      if (mode !== 'password') authEvents.allowSignIn();
      if (mode === 'signin') {
        account.allowSignIn();
        const result = await authClient.auth.signInWithPassword({ email, password });
        if (result.error) throw new Error();
      } else if (mode === 'signup') {
        account.allowSignIn();
        const result = await authClient.auth.signUp({ email, password, options: { emailRedirectTo: window.location.origin + '/sign-in' } });
        if (result.error) throw new Error();
        setMessage('Check your email to confirm your account before signing in.');
      } else if (mode === 'recovery') {
        account.allowSignIn();
        const result = await authClient.auth.resetPasswordForEmail(email, { redirectTo: `${window.location.origin}/auth/recovery` });
        if (result.error) throw new Error();
        setMessage('If an account matches this email, you will receive a password reset link.');
      } else {
        const result = await authClient.auth.updateUser({ password });
        if (result.error) throw new Error();
        await signOut(); setMessage('Password updated. Sign in with your new password.');
      }
    } catch { setError(mode === 'signin' ? 'Unable to sign in. Check your email and password, or try again later.' : 'Unable to complete this request. Please try again later.'); }
    finally { setBusy(false); setPassword(''); }
  }
  async function signOut() {
    authEvents.signOut();
    account.signOut(); setVerified(false); setPassword(''); setEmail(''); setError(''); setMessage(''); setMode('signin');
    try {
      if (authClient) await signOutOnDevice(authClient.auth, () => authStorage.removeItem(`${authStorageKey}-code-verifier`));
    } catch { setError('Signed out on this device. Server sign-out could not be confirmed. Please try again when connected.'); }
  }
  const title = { signin: 'Welcome back', signup: 'Create your account', recovery: 'Reset your password', password: 'Choose a new password' }[mode];
  const action = { signin: 'Sign in', signup: 'Create account', recovery: 'Send reset link', password: 'Save new password' }[mode];
  return <main className="identity-page">
    <a className="brand" href="/" aria-label="Plan Pal home"><BrandMark />Plan Pal</a>
    <section className="identity-panel" aria-labelledby="identity-title">
      {session && mode !== 'password' ? <>
        <p className="eyebrow">YOUR ACCOUNT</p><h1 id="identity-title">{verified ? 'You’re signed in' : 'Verifying your account'}</h1>
        <p>{verified ? session.user.email : 'Please wait while we check your session.'}</p>
        {verified && <Link className='pp-btn pp-btn--primary' to='/onboarding'>Continue to planning profile</Link>}
        {error && <p role="alert" className="error">{error}</p>}
        <button onClick={() => { void signOut(); }}>Sign out</button>
      </> : <>
        <p className="eyebrow">YOUR SPACE TO PLAN</p><h1 id="identity-title">{title}</h1>
        <p className="intro">{mode === 'recovery' ? 'Enter your email and we’ll send you a link to get back in.' : mode === 'password' ? 'Choose a strong password for your account.' : 'Make room for what matters. Start with your own private account.'}</p>
        {!authClient && <p role="status" className="notice">Sign-in is temporarily unavailable. Please try again later.</p>}
        <form onSubmit={(event) => { void submit(event); }}>
          {mode !== 'password' && <label>Email address<input type="email" autoComplete="email" required maxLength={254} value={email} onChange={(event) => setEmail(event.target.value)} placeholder="you@example.com" /></label>}
          {mode !== 'recovery' && <label>Password<input type="password" autoComplete={mode === 'signin' ? 'current-password' : 'new-password'} required minLength={mode === 'signin' ? 1 : 12} maxLength={256} value={password} onChange={(event) => setPassword(event.target.value)} />{mode !== 'signin' && <span className="hint">Use at least 12 characters.</span>}</label>}
          {error && <p role="alert" className="error">{error}</p>}
          {message && <p role="status" className="notice">{message}</p>}
          <button type="submit" disabled={busy || !authClient}>{busy ? 'Please wait…' : action}</button>
        </form>
        <nav aria-label="Account options">{mode === 'signin' ? <><button className="text-button" onClick={() => switchMode('recovery')}>Forgot password?</button><span>New to Plan Pal? <button className="text-button" onClick={() => switchMode('signup')}>Create an account</button></span></> : <button className="text-button" onClick={() => switchMode('signin')}>Back to sign in</button>}</nav>
      </>}
    </section><p className="identity-footer">A little clarity for your everyday. <a href="/delete-account">Delete an account</a></p>
  </main>;
}
