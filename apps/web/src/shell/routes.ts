// Route table for the application shell. Pure data and helpers: no DOM, no React, so it is unit-testable in Node.
// Every DC-005 screen group (1-14) maps to at least one route here.

export type NavGroup = 'primary' | 'views' | 'more';
export type IconName = 'today' | 'tasks' | 'matrix' | 'schedule' | 'list' | 'templates' | 'settings' | 'help' | 'wallet' | 'org' | 'lock' | 'billing' | 'mic' | 'spark';

export interface EmptyCopy { readonly title: string; readonly text: string; readonly actions: readonly string[] }

export interface RouteDef {
  readonly id: string;
  readonly path: string;
  readonly title: string;
  readonly specGroup: number; // DC-005 screen group
  readonly nav?: { readonly group: NavGroup; readonly label: string; readonly icon: IconName };
  readonly mobileTab?: { readonly label: string };
  readonly empty: EmptyCopy;
}

export const SAMPLE_LISTS = [
  { id: 'inbox', name: 'Inbox' },
  { id: 'personal', name: 'Personal' },
  { id: 'study', name: 'Study' },
  { id: 'work', name: 'Work' },
] as const;

export const APP_ROUTES: readonly RouteDef[] = [
  { id: 'today', path: '/today', title: 'Today', specGroup: 3, nav: { group: 'primary', label: 'Today', icon: 'today' }, mobileTab: { label: 'Today' },
    empty: { title: 'Nothing planned today', text: 'Add a task or pick a template to start.', actions: ['Add task', 'Browse templates'] } },
  { id: 'tasks', path: '/tasks', title: 'Tasks', specGroup: 3, nav: { group: 'primary', label: 'All tasks', icon: 'tasks' }, mobileTab: { label: 'Tasks' },
    empty: { title: 'No tasks yet', text: 'Add your first task. You can set its priority later.', actions: ['Add task'] } },
  { id: 'task-detail', path: '/tasks/:taskId', title: 'Task detail', specGroup: 4,
    empty: { title: 'Task not found', text: 'It may have been deleted. Go back to your tasks.', actions: [] } },
  { id: 'list', path: '/lists/:listId', title: 'List', specGroup: 3,
    empty: { title: 'No tasks in this list', text: 'Add a task here or move tasks from another list.', actions: ['Add task'] } },
  { id: 'matrix', path: '/matrix', title: 'Matrix', specGroup: 5, nav: { group: 'views', label: 'Matrix', icon: 'matrix' }, mobileTab: { label: 'Matrix' },
    empty: { title: 'No tasks to prioritise', text: 'Add tasks, then place them in a quadrant.', actions: ['Add task'] } },
  { id: 'schedule', path: '/schedule', title: 'Schedule', specGroup: 6, nav: { group: 'views', label: 'Schedule', icon: 'schedule' }, mobileTab: { label: 'Plan' },
    empty: { title: 'No schedule for this week', text: 'Build one from your tasks and working hours. It is free.', actions: ['Build schedule', 'Add task'] } },
  { id: 'plan', path: '/plan', title: 'Plan preview', specGroup: 7,
    empty: { title: 'No plan to review', text: 'Build a schedule first. You review it before anything changes.', actions: ['Build schedule'] } },
  { id: 'ai', path: '/ai', title: 'Classify with AI', specGroup: 8,
    empty: { title: 'AI classification is a paid feature', text: 'You can set priorities yourself for free, or upgrade to classify automatically.', actions: ['See plans', 'Set priorities manually'] } },
  { id: 'review', path: '/review', title: 'AI review queue', specGroup: 8, nav: { group: 'more', label: 'AI review queue', icon: 'spark' },
    empty: { title: 'Nothing waiting for review', text: 'Tasks wait here when your daily AI classification quota runs out. Retry them when you want.', actions: [] } },
  { id: 'voice', path: '/voice', title: 'Voice capture', specGroup: 8,
    empty: { title: 'Voice capture is a paid feature', text: 'Type tasks for free, or upgrade to speak them.', actions: ['See plans', 'Add task by typing'] } },
  { id: 'plans', path: '/plans', title: 'Plans', specGroup: 9,
    empty: { title: 'Free is a complete product', text: 'Plan prices load from the store in your currency.', actions: ['Try again'] } },
  { id: 'billing', path: '/billing', title: 'Billing', specGroup: 9, nav: { group: 'more', label: 'Plans and billing', icon: 'billing' },
    empty: { title: 'You are on the Free plan', text: 'No payment is needed to use Plan Pal.', actions: ['See plans'] } },
  { id: 'wallet', path: '/wallet', title: 'Wallet', specGroup: 10, nav: { group: 'more', label: 'Wallet and referrals', icon: 'wallet' },
    empty: { title: 'No credit yet', text: 'Invite friends to earn a discount on your next billing period.', actions: ['Invite friends'] } },
  { id: 'referrals', path: '/referrals', title: 'Invite friends', specGroup: 10,
    empty: { title: 'Your referral link', text: 'Share it. A friend qualifies after they start a paid plan.', actions: ['Copy link'] } },
  { id: 'templates', path: '/templates', title: 'Templates', specGroup: 11, nav: { group: 'more', label: 'Templates', icon: 'templates' },
    empty: { title: 'No templates found', text: 'Try another word or category.', actions: ['Clear search'] } },
  { id: 'institution', path: '/institution', title: 'Institution', specGroup: 12, nav: { group: 'more', label: 'Institution', icon: 'org' },
    empty: { title: 'Only you so far', text: 'Invite students or colleagues to share the organisation plan.', actions: ['Invite members'] } },
  { id: 'privacy', path: '/privacy', title: 'Privacy', specGroup: 13, nav: { group: 'more', label: 'Privacy', icon: 'lock' },
    empty: { title: 'Your data', text: 'Personalised ads and analytics are off by default.', actions: ['Export my data'] } },
  { id: 'account', path: '/account', title: 'Account', specGroup: 1,
    empty: { title: 'Your account', text: 'Profile, security and account deletion live here.', actions: ['Sign out'] } },
  { id: 'settings', path: '/settings', title: 'Settings', specGroup: 14, nav: { group: 'more', label: 'Settings', icon: 'settings' },
    empty: { title: 'Settings', text: 'Appearance, notifications and working hours.', actions: [] } },
  { id: 'help', path: '/help', title: 'Help', specGroup: 14, nav: { group: 'more', label: 'Help', icon: 'help' },
    empty: { title: 'Help', text: 'Guides, support and feedback.', actions: ['Contact support', 'Send feedback'] } },
];

// Screens that render without the shell (signed-out and first-run flows).
export const PLAIN_ROUTES = [
  { id: 'sign-in', path: '/sign-in', title: 'Sign in', specGroup: 1 },
  { id: 'sign-up', path: '/sign-up', title: 'Create account', specGroup: 1 },
  { id: 'reset-password', path: '/reset-password', title: 'Reset password', specGroup: 1 },
  { id: 'onboarding', path: '/onboarding', title: 'Welcome', specGroup: 2 },
] as const;

export const DEFAULT_ROUTE_PATH = '/today';
export const PAGE_STATES = ['default', 'loading', 'error', 'offline'] as const;
export type PageState = (typeof PAGE_STATES)[number];

export function parsePageState(value: string | null): PageState {
  return (PAGE_STATES as readonly string[]).includes(value ?? '') ? (value as PageState) : 'default';
}

function matches(pattern: string, pathname: string): boolean {
  const a = pattern.split('/').filter(Boolean);
  const b = pathname.split('/').filter(Boolean);
  return a.length === b.length && a.every((seg, i) => seg.startsWith(':') || seg === b[i]);
}

/** Resolve a pathname to its route definition, preferring static paths over parameterised ones. */
export function resolveRoute(pathname: string): RouteDef | undefined {
  const exact = APP_ROUTES.find((r) => r.path === pathname);
  return exact ?? APP_ROUTES.find((r) => matches(r.path, pathname));
}

/** Which nav entry is "current" for a pathname. Task detail keeps its parent (Tasks) highlighted; a list highlights itself. */
export function activeNavTarget(pathname: string): { kind: 'route'; path: string } | { kind: 'list'; id: string } | undefined {
  const parts = pathname.split('/').filter(Boolean);
  if (parts[0] === 'lists' && parts[1]) return { kind: 'list', id: parts[1] };
  const route = resolveRoute(pathname);
  if (!route) return undefined;
  if (route.id === 'task-detail') return { kind: 'route', path: '/tasks' };
  if (route.id === 'plan') return { kind: 'route', path: '/schedule' };
  return { kind: 'route', path: route.path };
}

export function pageTitle(pathname: string): string {
  const parts = pathname.split('/').filter(Boolean);
  if (parts[0] === 'lists' && parts[1]) {
    const found = SAMPLE_LISTS.find((l) => l.id === parts[1]);
    return found ? found.name : 'List not found';
  }
  const plain = PLAIN_ROUTES.find((r) => r.path === pathname);
  return plain?.title ?? resolveRoute(pathname)?.title ?? 'Page not found';
}

export const mobileTabs = (): readonly { path: string; label: string }[] =>
  APP_ROUTES.flatMap((r) => (r.mobileTab ? [{ path: r.path, label: r.mobileTab.label }] : []));

export const navByGroup = (group: NavGroup) => APP_ROUTES.filter((r) => r.nav?.group === group);

// ---- theme preference (pure) ----
export type ThemePreference = 'light' | 'dark' | 'system';
export const THEME_STORAGE_KEY = 'pp-theme';
export function parseTheme(value: string | null | undefined): ThemePreference {
  return value === 'light' || value === 'dark' ? value : 'system';
}
/** Value for the data-theme attribute; null means "remove it" so the OS preference applies (see tokens.css). */
export function themeAttribute(pref: ThemePreference): 'light' | 'dark' | null {
  return pref === 'system' ? null : pref;
}
