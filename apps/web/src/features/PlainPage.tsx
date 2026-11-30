import { useState, type FormEvent } from 'react';
import { Link } from 'react-router-dom';
import { BrandMark } from '../components/Icons';
import { Banner } from '../components/Parts';
import { useEffect } from 'react';

type Kind = 'sign-in' | 'sign-up' | 'reset-password' | 'onboarding' | 'not-found';

const COPY: Record<Kind, { title: string; cta: string }> = {
  'sign-in': { title: 'Sign in', cta: 'Sign in' },
  'sign-up': { title: 'Create account', cta: 'Create account' },
  'reset-password': { title: 'Reset password', cta: 'Send link' },
  onboarding: { title: 'Step 1 of 4: Your goal', cta: 'Continue' },
  'not-found': { title: 'Page not found', cta: 'Open Today' },
};

/** Screens that live outside the shell (signed-out and first-run). Forms are placeholders until auth (DC-003) is wired in. */
export function PlainPage({ kind }: { kind: Kind }) {
  const [notice, setNotice] = useState(false);
  const copy = COPY[kind];
  useEffect(() => {
    document.title = `${copy.title} · Plan Pal`;
  }, [copy.title]);
  const submit = (e: FormEvent) => {
    e.preventDefault();
    setNotice(true);
  };
  return (
    <main className="sh-plain" id="main">
      <div className="sh-brand sh-brand--c"><BrandMark /><strong>Plan Pal</strong></div>
      <div className="sh-card">
        <h1>{copy.title}</h1>
        {kind === 'not-found' ? (
          <>
            <p>The page may have moved. Go back to Today.</p>
            <Link className="pp-btn pp-btn--primary" to="/today">Open Today</Link>
          </>
        ) : (
          <form onSubmit={submit} noValidate className="sh-form">
            {kind === 'onboarding' ? (
              <p>What do you want help with first? Every step is skippable and everything here is free.</p>
            ) : (
              <>
                {kind === 'sign-up' && (
                  <div className="pp-field"><label className="pp-label" htmlFor="p-name">Name</label><input id="p-name" className="pp-input" autoComplete="name" /></div>
                )}
                <div className="pp-field"><label className="pp-label" htmlFor="p-email">Email</label><input id="p-email" type="email" className="pp-input" autoComplete="email" /></div>
                {kind !== 'reset-password' && (
                  <div className="pp-field"><label className="pp-label" htmlFor="p-pass">Password</label><input id="p-pass" type="password" className="pp-input" autoComplete={kind === 'sign-in' ? 'current-password' : 'new-password'} /></div>
                )}
              </>
            )}
            {notice && <Banner kind="info">Accounts are not connected yet. Nothing was sent.</Banner>}
            <div className="sh-actions">
              <button type="submit" className="pp-btn pp-btn--primary">{copy.cta}</button>
              {kind === 'sign-in' && <Link className="pp-btn pp-btn--ghost" to="/reset-password">Forgot password</Link>}
              {kind === 'onboarding' && <Link className="pp-btn pp-btn--ghost" to="/today">Skip</Link>}
            </div>
            {kind === 'sign-in' && <p className="pp-hint">No account yet? <Link className="pp-link" to="/sign-up">Create account</Link></p>}
            {kind === 'sign-up' && <p className="pp-hint">Already have one? <Link className="pp-link" to="/sign-in">Sign in</Link></p>}
          </form>
        )}
      </div>
    </main>
  );
}
