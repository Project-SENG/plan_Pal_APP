/**
 * DC-053: the parts of release-candidate acceptance that can be checked without a phone.
 * The device flows themselves are in docs/evidence/dc053/test-flows.md.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';

import { fireEvent, renderRouter, screen, waitFor } from 'expo-router/testing-library';
import * as SecureStore from 'expo-secure-store';
import { Platform } from 'react-native';
import type { ReactTestRendererJSON } from 'react-test-renderer';

import TabsLayout from '../../app/(tabs)/_layout';
import TodayScreen from '../../app/(tabs)/index';
import MatrixScreen from '../../app/(tabs)/matrix';
import PlanScreen from '../../app/(tabs)/plan';
import TasksScreen from '../../app/(tabs)/tasks';
import RootLayout from '../../app/_layout';
import RecoveryScreen from '../../app/auth/recovery';
import CommandScreen from '../../app/command';
import SettingsScreen from '../../app/settings';
import SignInScreen from '../../app/sign-in';
import NewTaskScreen from '../../app/task/new';
import type { NativeIdentity } from '../features/identity/identity';
import { createTestIdentity, OWNER_A, session } from '../features/identity/__tests__/fakes';
import { AUTH_STORAGE_KEY, createSecureAuthStorage } from '../features/identity/storage';

let mockIdentity: NativeIdentity | null = null;
jest.mock('../features/identity/runtime', () => ({ getIdentity: () => mockIdentity }));

const routes = {
  _layout: RootLayout,
  '(tabs)/_layout': TabsLayout,
  '(tabs)/index': TodayScreen,
  '(tabs)/tasks': TasksScreen,
  '(tabs)/matrix': MatrixScreen,
  '(tabs)/plan': PlanScreen,
  'task/new': NewTaskScreen,
  command: CommandScreen,
  settings: SettingsScreen,
  'sign-in': SignInScreen,
  'auth/recovery': RecoveryScreen,
};

/** The longest title the contract allows (120 characters). */
const longTitle = (index: number) => `Task ${String(index).padStart(3, '0')} `.padEnd(120, 'x');

function task(index: number, quadrant: string | null = null) {
  return {
    id: `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
    title: longTitle(index),
    version: 1,
    notes: '',
    classification_status: quadrant ? 'classified' : 'queued',
    quadrant,
    duration_minutes: 30,
    due_at: '2026-12-20T09:00:00.000Z',
  };
}

/** An account with more open tasks than one list page holds. */
function setup(options: { stored?: boolean } = {}) {
  const test = createTestIdentity({ stored: options.stored === false ? null : session(OWNER_A) });
  mockIdentity = test.identity;
  const open = Array.from({ length: 50 }, (_, index) => task(index + 1, ['Q1', 'Q2', 'Q3', 'Q4', null][index % 5]!));
  test.api.fetchImpl.mockImplementation(async (url: string) => {
    const answer = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
    const query = new URL(url).searchParams;
    if (url.includes('/consents')) return answer({ owner_id: OWNER_A, version: 1, ai_sharing: false, document_version: '2026-12-01', granted_at: null, revoked_at: null });
    if (url.includes('/schedule')) return answer({ items: [], schedule_version: 1 });
    if (url.includes('/tasks')) {
      const quadrant = query.get('quadrant');
      const items = quadrant ? open.filter((row) => row.quadrant === quadrant) : open;
      return answer({ items, nextCursor: 'more' });
    }
    return answer({ ok: true });
  });
  return test;
}

type Node = ReactTestRendererJSON;
const children = (node: Node): Node[] => (node.children ?? []).filter((child): child is Node => typeof child !== 'string');
const text = (node: Node): string => (node.children ?? []).map((child) => (typeof child === 'string' ? child : text(child))).join('');

function walk(node: Node | Node[] | null, visit: (node: Node) => void) {
  if (!node) return;
  for (const item of Array.isArray(node) ? node : [node]) {
    visit(item);
    for (const child of children(item)) walk(child, visit);
  }
}

/**
 * What a screen reader needs on this screen: every pressable control has a role and a spoken name,
 * every text field has a label, and no text opts out of the system text size.
 */
function accessibilityProblems(): string[] {
  const problems: string[] = [];
  walk(screen.toJSON() as Node | Node[] | null, (node) => {
    const props = node.props as Record<string, unknown>;
    const name = String(props.accessibilityLabel ?? props['aria-label'] ?? text(node)).trim();
    if (typeof props.onClick === 'function' || typeof props.onResponderRelease === 'function') {
      if (props.accessible === false) return;
      if (!props.accessibilityRole && !props.role) problems.push(`control without a role: "${name}"`);
      if (!name) problems.push(`control without a name (role ${String(props.accessibilityRole)})`);
    }
    if (node.type === 'TextInput' && !String(props.accessibilityLabel ?? '').trim()) problems.push(`text field without a label: ${String(props.placeholder ?? '')}`);
    // Icon glyphs (Ionicons in the tab bar and header) keep their size by design; words must scale.
    const icon = JSON.stringify(props.style ?? null).includes('"fontFamily":"ionicons"');
    if (props.allowFontScaling === false && !icon) problems.push(`text that ignores the system text size: "${name}"`);
  });
  return problems;
}

async function open(tab: string) {
  await fireEvent.press(screen.getAllByLabelText(tab)[0]!);
}

describe(`release-candidate checks (${Platform.OS})`, () => {
  it('an upgrade from 0.1.0 keeps the person signed in: same secure-storage key and keychain class', async () => {
    // Values shipped in 0.1.0 (main 55d017e). Changing either one signs every person out on update (F10).
    expect(AUTH_STORAGE_KEY).toBe('planpal.auth');
    const store = { getItemAsync: jest.fn(async () => null), setItemAsync: jest.fn(async () => undefined), deleteItemAsync: jest.fn(async () => undefined), AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY: SecureStore.AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY };
    await createSecureAuthStorage(store).getItem('planpal.auth');
    expect(store.getItemAsync).toHaveBeenCalledWith('planpal.auth', { keychainAccessible: SecureStore.AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY });

    // A device that has only what 0.1.0 wrote (a session, no offline data from DC-039) opens signed in.
    const test = setup();
    expect([...test.store.items.keys()].filter((key) => key.startsWith('planpal.offline.'))).toEqual([]);
    await renderRouter(routes, { initialUrl: '/' });
    expect(await screen.findByTestId('screen-today')).toBeTruthy();
    await open('Tasks');
    expect(await screen.findByText(longTitle(1))).toBeTruthy();
    expect(screen.queryByTestId('screen-sign-in')).toBeNull();
  });

  it('a full task list: every row is a named button, long titles are shown whole, and the cap is stated', async () => {
    setup();
    await renderRouter(routes, { initialUrl: '/' });
    await screen.findByTestId('screen-today');
    await open('Tasks');
    expect(await screen.findByText(longTitle(50))).toBeTruthy();
    const rows = screen.getAllByRole('button').filter((button) => String(button.props.accessibilityLabel ?? '').startsWith('Task '));
    expect(rows).toHaveLength(50);
    expect(rows[0]!.props.accessibilityLabel).toContain(longTitle(1));
    expect(screen.getByText('More open tasks are not listed here.')).toBeTruthy();
  });

  it.each(['Today', 'Tasks', 'Matrix', 'Plan'])('%s: every control has a role and a name, and text follows the system size', async (tab) => {
    setup();
    await renderRouter(routes, { initialUrl: '/' });
    await screen.findByTestId('screen-today');
    if (tab !== 'Today') await open(tab);
    await waitFor(() => expect(screen.queryByText(/^Loading/)).toBeNull());
    expect(accessibilityProblems()).toEqual([]);
  });

  it.each([
    ['Add task', async () => { await open('Tasks'); await fireEvent.press(await screen.findByRole('button', { name: 'Add task' })); }, 'screen-new-task'],
    ['Settings', () => open('Settings'), 'screen-settings'],
    ['Command', async () => { await fireEvent.press(screen.getByRole('button', { name: 'Type a command' })); }, 'screen-command'],
  ] as const)('%s: every control has a role and a name', async (_name, go, testID) => {
    setup();
    await renderRouter(routes, { initialUrl: '/' });
    await screen.findByTestId('screen-today');
    await go();
    expect(await screen.findByTestId(testID)).toBeTruthy();
    await waitFor(() => expect(screen.queryByText(/^Loading/)).toBeNull());
    expect(accessibilityProblems()).toEqual([]);
  });

  it('sign-in: every control has a role and a name', async () => {
    setup({ stored: false });
    await renderRouter(routes, { initialUrl: '/' });
    expect(await screen.findByTestId('screen-sign-in')).toBeTruthy();
    expect(accessibilityProblems()).toEqual([]);
  });
});

/** Source files of the app, without tests. */
function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const file = path.join(dir, name);
    if (statSync(file).isDirectory()) return name === '__tests__' ? [] : sources(file);
    return /\.tsx?$/.test(name) ? [file] : [];
  });
}

describe('largest text size (F12), in the source', () => {
  const root = path.join(__dirname, '..', '..');
  const files = [...sources(path.join(root, 'app')), ...sources(path.join(root, 'src'))];

  it.each([
    ['turns off text scaling', /allowFontScaling\s*=\s*\{\s*false\s*\}|allowFontScaling:\s*false/],
    ['caps text scaling', /maxFontSizeMultiplier/],
    ['cuts text to a number of lines', /numberOfLines/],
    ['gives text a fixed height', /<Text[^>]*style=\{[^}]*\bheight:/],
  ])('no screen %s', (_rule, pattern) => {
    expect(files.length).toBeGreaterThan(20);
    expect(files.filter((file) => pattern.test(readFileSync(file, 'utf8'))).map((file) => path.relative(root, file))).toEqual([]);
  });
});
