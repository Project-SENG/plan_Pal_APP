import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  APP_ROUTES,
  PLAIN_ROUTES,
  SAMPLE_LISTS,
  activeNavTarget,
  mobileTabs,
  pageTitle,
  parsePageState,
  parseTheme,
  resolveRoute,
  themeAttribute,
} from '../../apps/web/src/shell/routes';

const read = (path: string) => readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8');

describe('web shell route table (DC-006)', () => {
  it('has unique route ids and paths', () => {
    const all = [...APP_ROUTES, ...PLAIN_ROUTES];
    expect(new Set(all.map((r) => r.id)).size).toBe(all.length);
    expect(new Set(all.map((r) => r.path)).size).toBe(all.length);
  });

  it('covers every DC-005 screen group (1-14) with at least one route', () => {
    const groups = new Set([...APP_ROUTES, ...PLAIN_ROUTES].map((r) => r.specGroup));
    for (let g = 1; g <= 14; g += 1) expect(groups.has(g), `screen group ${g}`).toBe(true);
  });

  it('keeps mobile navigation to the four primary tabs', () => {
    expect(mobileTabs().map((t) => t.label)).toEqual(['Today', 'Tasks', 'Matrix', 'Plan']);
  });

  it('resolves static and parameterised paths, preferring static ones', () => {
    expect(resolveRoute('/tasks')?.id).toBe('tasks');
    expect(resolveRoute('/tasks/abc')?.id).toBe('task-detail');
    expect(resolveRoute('/lists/inbox')?.id).toBe('list');
    expect(resolveRoute('/nope')).toBeUndefined();
    expect(resolveRoute('/tasks/a/b')).toBeUndefined();
  });

  it('marks the right navigation target as current', () => {
    expect(activeNavTarget('/today')).toEqual({ kind: 'route', path: '/today' });
    expect(activeNavTarget('/tasks/abc')).toEqual({ kind: 'route', path: '/tasks' });
    expect(activeNavTarget('/plan')).toEqual({ kind: 'route', path: '/schedule' });
    expect(activeNavTarget('/lists/study')).toEqual({ kind: 'list', id: 'study' });
    expect(activeNavTarget('/nope')).toBeUndefined();
  });

  it('builds page titles, including unknown lists and unknown pages', () => {
    expect(pageTitle('/matrix')).toBe('Matrix');
    expect(pageTitle('/lists/study')).toBe('Study');
    expect(pageTitle('/lists/zzz')).toBe('List not found');
    expect(pageTitle('/sign-in')).toBe('Sign in');
    expect(pageTitle('/nope')).toBe('Page not found');
    expect(SAMPLE_LISTS.length).toBeGreaterThan(0);
  });

  it('never gates free entry: no route copy labels Build schedule or Add task as Pro or paid', () => {
    for (const r of APP_ROUTES) {
      for (const a of r.empty.actions) {
        if (a === 'Build schedule' || a === 'Add task') expect(a).not.toMatch(/pro|paid/i);
      }
    }
    expect(APP_ROUTES.find((r) => r.id === 'ai')?.empty.title).toMatch(/paid/i);
  });

  it('parses page state and theme preferences defensively', () => {
    expect(parsePageState('loading')).toBe('loading');
    expect(parsePageState('bogus')).toBe('default');
    expect(parsePageState(null)).toBe('default');
    expect(parseTheme('dark')).toBe('dark');
    expect(parseTheme('light')).toBe('light');
    expect(parseTheme('neon')).toBe('system');
    expect(parseTheme(null)).toBe('system');
    expect(themeAttribute('system')).toBeNull();
    expect(themeAttribute('dark')).toBe('dark');
  });
});

describe('web shell styles stay inside the flat token system (DC-006)', () => {
  const css = ['apps/web/src/styles/shell.css', 'apps/web/src/styles/base.css']
    .map(read)
    .join('\n')
    .replace(/\/\*[\s\S]*?\*\//g, ''); // comments may mention the forbidden words

  it('uses no gradients, blur or translucent colors', () => {
    expect(css).not.toMatch(/gradient|backdrop-filter|blur\(|rgba\(|hsla\(/i);
  });

  it('uses no hard-coded hex colors (tokens only)', () => {
    expect(css).not.toMatch(/#[0-9a-f]{3,8}\b/i);
  });

  it('only references design tokens that exist', () => {
    const defined = new Set(
      [...[read('packages/design-tokens/tokens.css'), read('apps/web/src/styles/components.css')].join('\n').matchAll(/(--pp-[a-z0-9-]+)\s*:/g)].map((m) => m[1]),
    );
    const used = [...css.matchAll(/var\((--pp-[a-z0-9-]+)/g)].map((m) => m[1]);
    expect(used.filter((name) => !defined.has(name))).toEqual([]);
  });

  it('does not define its own animations (motion comes from tokens and is 0ms under reduced motion)', () => {
    expect(css).not.toMatch(/@keyframes|animation\s*:/i);
  });
});
