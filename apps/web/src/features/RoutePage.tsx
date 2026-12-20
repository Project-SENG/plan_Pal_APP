import { useIdentity } from './identity/IdentityContext';
import { TasksPage } from './tasks/TasksPage';
import { ProfilePage } from './identity/ProfilePage';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { Banner, EmptyState, LoadingRows } from '../components/Parts';
import { SAMPLE_LISTS, parsePageState, type RouteDef } from '../shell/routes';
import { useShell } from '../shell/ShellContext';
import { useTheme } from '../shell/useTheme';
import type { ThemePreference } from '../shell/routes';
import { MatrixPage } from './matrix/MatrixPage';
import { PlanReviewPage } from './plan/PlanReviewPage';
import { PlannerPage } from './planner/PlannerPage';
import { TaskDetailPage } from './tasks/TaskDetailPage';
import { VoicePage } from './voice/VoicePage';
import { HelpPage } from './help/HelpPage';
import { AdsPrivacyPanel } from './ads/AdsPrivacyPanel';
import { TemplatesGalleryEnd } from './templates/TemplatesGalleryEnd';
import { InstitutionPage } from './institution/InstitutionPage';
import { TemplatesPage } from './templates/TemplatesPage';

const THEME_CHOICES: readonly { value: ThemePreference; label: string }[] = [
  { value: 'light', label: 'Light' },
  { value: 'dark', label: 'Dark' },
  { value: 'system', label: 'Match device' },
];

function AppearanceCard() {
  const [pref, setPref] = useTheme();
  return (
    <fieldset className="sh-card">
      <legend>Theme</legend>
      {THEME_CHOICES.map((c) => (
        <label className="sh-radio" key={c.value}>
          <input type="radio" className="pp-check" name="theme" value={c.value} checked={pref === c.value} onChange={() => setPref(c.value)} />
          <span>{c.label}</span>
        </label>
      ))}
    </fieldset>
  );
}

/** Route placeholder with real states: default (empty), loading, error and offline, chosen with ?state=. */
export function RoutePage({ route }: { route: RouteDef }) {
  const [params, setParams] = useSearchParams();
  const navigate = useNavigate();
  const shell = useShell();
  const { listId, taskId } = useParams();
  const state = parsePageState(params.get('state'));

  const { session } = useIdentity();
  if (session && route.id === 'today') return <TasksPage key={session.user.id} today />;
  if (session && (route.id === 'tasks' || route.id === 'list')) return <TasksPage key={session.user.id + listId} listId={listId} />;
  if (route.id === 'account') return <ProfilePage />;
  if (route.id === 'matrix') return <MatrixPage />;
  if (route.id === 'schedule') return <PlannerPage />;
  if (route.id === 'plan') return <PlanReviewPage />;
  if (route.id === 'task-detail') return <TaskDetailPage taskId={taskId ?? ''} />;
  if (route.id === 'voice') return <VoicePage />;
  if (route.id === 'help') return <HelpPage />;
  if (session && route.id === 'institution') return <InstitutionPage />; // DC-070
  if (route.id === 'templates') return <TemplatesPage />;

  let title = route.title;
  let empty = route.empty;
  if (route.id === 'list') {
    const found = SAMPLE_LISTS.find((l) => l.id === listId);
    title = found ? found.name : 'List not found';
    if (!found) empty = { title: 'List not found', text: 'It may have been deleted. Choose another list from the sidebar.', actions: [] };
  }
  const act = (label: string): (() => void) | null => {
    switch (label) {
      case 'Add task':
      case 'Add task by typing':
        return shell.openAddTask;
      case 'Build schedule': return () => navigate('/plan');
      case 'See plans': return () => navigate('/plans');
      case 'Browse templates': return () => navigate('/templates');
      case 'Invite friends': return () => navigate('/referrals');
      case 'Set priorities manually': return () => navigate('/matrix');
      // Retry only clears a shown error or offline state; with none shown it would do nothing (DC-028).
      case 'Try again': return state === 'default' ? null : () => setParams({});
      default: return null;
    }
  };
  const showSchedule = route.id === 'today' || route.id === 'schedule';

  return (
    <div className="sh-page">
      <div className="sh-page-head">
        <h1 tabIndex={-1}>{title}</h1>
        {showSchedule && (
          <div className="sh-actions">
            <button type="button" className="pp-btn" onClick={() => navigate('/plan')}>Build schedule</button>
            <Link className="pp-btn" to="/voice">Type or speak a command</Link>
            {route.id === 'today' && <Link className="pp-btn pp-btn--ghost" to="/ai">Classify with AI (paid)</Link>}
          </div>
        )}
      </div>
      {state === 'error' && <Banner kind="err" action={<button type="button" className="pp-btn" onClick={() => setParams({})}>Try again</button>}>We could not load this page. Your changes are safe on this device.</Banner>}
      {state === 'offline' && <Banner kind="warn">You are offline. Saving needs a connection. Nothing is sent later by itself.</Banner>}
      {state === 'loading' ? <LoadingRows /> : (
        <>
          {route.id === 'settings' && <><AppearanceCard />{session && <AdsPrivacyPanel />}<Link className='pp-btn' to='/account'>Planning profile</Link><Link className='pp-btn' to='/sign-in'>Account and sign out</Link></>}
          {(route.id !== 'settings') && (
            <EmptyState title={empty.title} text={empty.text}>
              {empty.actions.filter((label) => !(showSchedule && label === 'Build schedule')).map((label, i) => {
                const handler = act(label);
                return (
                  <button key={label} type="button" className={`pp-btn${i === 0 && handler ? ' pp-btn--primary' : ''}`} onClick={handler ?? undefined} disabled={!handler} title={handler ? undefined : 'Available when this feature is built'}>
                    {label}
                  </button>
                );
              })}
            </EmptyState>
          )}
          {route.id === 'templates' && <TemplatesGalleryEnd />}
        </>
      )}
    </div>
  );
}
