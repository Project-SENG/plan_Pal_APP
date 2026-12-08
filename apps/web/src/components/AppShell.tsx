import { useIdentity } from '../features/identity/IdentityContext';
import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { Link, Outlet, useLocation } from 'react-router-dom';
import { useQueryClient } from '@tanstack/react-query';
import { APP_ROUTES, SAMPLE_LISTS, activeNavTarget, mobileTabs, navByGroup, pageTitle } from '../shell/routes';
import { ShellContext, type ShellApi } from '../shell/ShellContext';
import { BrandMark, Icon } from './Icons';
import { Modal } from './Modal';

function SideNav({ onNavigate }: { onNavigate?: () => void }) {
  const { pathname } = useLocation();
  const target = activeNavTarget(pathname);
  const current = (kind: 'route' | 'list', key: string) =>
    target && target.kind === kind && (target.kind === 'route' ? target.path === key : target.id === key) ? ('page' as const) : undefined;
  const more = navByGroup('more');
  return (
    <>
      <ul className="sh-navlist">
        <li><Link className="pp-nav-item" to="/today" aria-current={current('route', '/today')} onClick={onNavigate}><Icon name="today" />Today</Link></li>
      </ul>
      <h2 className="sh-side-h">Lists</h2>
      <ul className="sh-navlist">
        <li><Link className="pp-nav-item" to="/tasks" aria-current={current('route', '/tasks')} onClick={onNavigate}><Icon name="tasks" />All tasks</Link></li>
        {SAMPLE_LISTS.map((l) => (
          <li key={l.id}><Link className="pp-nav-item" to={`/lists/${l.id}`} aria-current={current('list', l.id)} onClick={onNavigate}><Icon name="list" />{l.name}</Link></li>
        ))}
      </ul>
      <h2 className="sh-side-h">Views</h2>
      <ul className="sh-navlist">
        {navByGroup('views').map((r) => (
          <li key={r.id}><Link className="pp-nav-item" to={r.path} aria-current={current('route', r.path)} onClick={onNavigate}><Icon name={r.nav?.icon ?? 'list'} />{r.nav?.label}</Link></li>
        ))}
      </ul>
      <h2 className="sh-side-h">More</h2>
      <ul className="sh-navlist">
        {more.map((r) => (
          <li key={r.id}><Link className="pp-nav-item" to={r.path} aria-current={current('route', r.path)} onClick={onNavigate}><Icon name={r.nav?.icon ?? 'list'} />{r.nav?.label}</Link></li>
        ))}
      </ul>
    </>
  );
}

function AddTaskForm({ onCreate, onCreated, onCancel }: {
  onCreate: (title: string, due: string | null) => Promise<void>;
  onCreated: () => void;
  onCancel: () => void;
}) {
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const submit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const form = new FormData(e.currentTarget);
    const title = String(form.get('title') ?? '').trim();
    if (!title) {
      setError('Enter a title.');
      input.current?.focus();
      return;
    }
    const due = String(form.get('due') ?? '') || null;
    setSaving(true);
    setError('');
    try {
      await onCreate(title, due);
      setSaving(false);
      onCreated();
    } catch {
      setSaving(false);
      setError('Could not add the task. Check your connection and try again.');
      window.requestAnimationFrame(() => input.current?.focus());
    }
  };
  return (
    <form onSubmit={(event) => void submit(event)} noValidate className="sh-form" aria-busy={saving}>
      <div className="pp-field">
        <label className="pp-label" htmlFor="add-title">Title</label>
        <input id="add-title" name="title" ref={input} className="pp-input" data-autofocus placeholder="What needs doing?" aria-invalid={error ? true : undefined} aria-describedby={error ? 'add-title-err' : undefined} disabled={saving} onChange={() => setError('')} />
        {error && <span id="add-title-err" className="pp-error-text" role="alert">{error}</span>}
      </div>
      <div className="pp-field">
        <label className="pp-label" htmlFor="add-due">Due</label>
        <input id="add-due" name="due" type="date" className="pp-input" disabled={saving} />
      </div>
      <p className="pp-hint">Priority can be set later. Tasks stay unclassified until you set them.</p>
      <div className="sh-actions">
        <button type="submit" className="pp-btn pp-btn--primary" disabled={saving}>{saving ? 'Adding…' : 'Add task'}</button>
        <button type="button" className="pp-btn pp-btn--ghost" disabled={saving} onClick={onCancel}>Cancel</button>
      </div>
    </form>
  );
}

export function AppShell() {
  const { session, account } = useIdentity();
  const queryClient = useQueryClient();
  const { pathname } = useLocation();
  const [addOpen, setAddOpen] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [toast, setToast] = useState<{ message: string; tone: 'success' | 'warning' | 'error' } | null>(null);
  const toastTimer = useRef<number | undefined>(undefined);
  const mainRef = useRef<HTMLElement>(null);
  const firstRender = useRef(true);
  const leftViaMenu = useRef(false);

  const notify = useCallback<ShellApi['notify']>((message, tone = 'success') => {
    setToast({ message, tone });
    window.clearTimeout(toastTimer.current);
    toastTimer.current = window.setTimeout(() => setToast(null), 8000);
  }, []);
  const api = useMemo<ShellApi>(() => ({ openAddTask: () => setAddOpen(true), notify }), [notify]);
  const createTask = async (title: string, due: string | null) => {
    const body: { title: string; due_at?: string } = { title };
    if (due) body.due_at = new Date(`${due}T00:00:00`).toISOString();
    await account.request('/api/v1/tasks', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    await queryClient.invalidateQueries({ queryKey: ['matrix'] });
    notify('Task added.');
  };

  // On every route change: update the document title, close the mobile menu and move focus to the page heading.
  useEffect(() => {
    document.title = `${pageTitle(pathname)} · Plan Pal`;
    setMenuOpen(false);
    if (firstRender.current) {
      firstRender.current = false;
      return;
    }
    // Wait a frame so a closing modal has released the page before the heading takes focus.
    const frame = window.requestAnimationFrame(() => {
      mainRef.current?.querySelector<HTMLElement>('h1')?.focus();
      leftViaMenu.current = false;
    });
    return () => window.cancelAnimationFrame(frame);
  }, [pathname]);

  const tabs = mobileTabs();
  const tabTarget = activeNavTarget(pathname);

  return (
    <ShellContext.Provider value={api}>
      <div className="sh-app">
        <a className="sh-skip" href="#main" onClick={(e) => { e.preventDefault(); mainRef.current?.focus(); }}>Skip to content</a>
        <nav className="pp-sidebar sh-side" aria-label="Main">
          <div className="sh-brand"><BrandMark /><strong>Plan Pal</strong></div>
          <SideNav />
        </nav>
        <div className="sh-col">
          <header className="sh-head">
            <button type="button" className="pp-icon-btn sh-menu-btn" aria-label="Open menu" onClick={() => setMenuOpen(true)}><Icon name="menu" /></button>
            <span className="sh-brand sh-brand--head"><BrandMark /><strong>Plan Pal</strong></span>
            <span className="sh-grow" />
            <Link className="sh-search" to="/tasks" aria-label="Search tasks"><Icon name="search" /><span>Search tasks</span></Link>
            <button type="button" className="pp-btn pp-btn--primary sh-add-head" onClick={api.openAddTask}><Icon name="plus" />Add task</button>
            <Link className="sh-avatar" to="/account" aria-label="Account">{session?.user.email?.slice(0, 2).toUpperCase() ?? '?'}</Link>
          </header>
          <main id="main" ref={mainRef} tabIndex={-1} className="sh-main"><Outlet /></main>
          <button type="button" className="pp-btn pp-btn--primary sh-fab" onClick={api.openAddTask}><Icon name="plus" />Add task</button>
          <nav className="sh-bnav" aria-label="Primary">
            {tabs.map((t) => {
              const route = APP_ROUTES.find((r) => r.path === t.path);
              return (
                <Link key={t.path} to={t.path} className="pp-nav-item" aria-current={tabTarget?.kind === 'route' && tabTarget.path === t.path ? 'page' : undefined}>
                  <Icon name={route?.nav?.icon ?? 'list'} /><span>{t.label}</span>
                </Link>
              );
            })}
          </nav>
        </div>
        <div className="sh-toast" role="status" aria-live="polite">
          {toast && <div className={`pp-toast pp-toast--${toast.tone}`}>{toast.message}<button type="button" className="pp-btn pp-btn--ghost" onClick={() => setToast(null)}>Dismiss</button></div>}
        </div>
        <Modal open={addOpen} title="Add task" variant="drawer" onClose={() => setAddOpen(false)}>
          <AddTaskForm onCreate={createTask} onCreated={() => setAddOpen(false)} onCancel={() => setAddOpen(false)} />
        </Modal>
        <Modal open={menuOpen} title="Menu" variant="drawer" onClose={() => setMenuOpen(false)} shouldReturnFocus={() => !leftViaMenu.current}>
          <nav aria-label="All sections"><SideNav onNavigate={() => { leftViaMenu.current = true; setMenuOpen(false); }} /></nav>
        </Modal>
      </div>
    </ShellContext.Provider>
  );
}
