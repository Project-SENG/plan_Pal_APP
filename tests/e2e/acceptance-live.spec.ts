// DC-028 visual and accessibility acceptance. Every shipped screen group is opened on the real stack
// (built API, disposable PostgreSQL, local identity) at 1440, 768 and 390 px, in light and dark themes,
// and at 200% zoom (a 720 px CSS viewport). Each view is audited in the browser for page overflow,
// clipped text, rendered text contrast, accessible names, touch targets on coarse pointers, focus
// visibility and controls that do nothing. No axe dependency is installed: the rules below are a
// documented subset of WCAG 2.2 AA checks, computed from rendered styles.
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { chromium, expect, test, type Browser, type Page } from '@playwright/test';
import { instant, nextWeek, requireDatabase, startLiveStack, type LiveStack } from './live-stack';
import type { Task } from '../../apps/web/src/features/tasks/model';

requireDatabase();
let stack: LiveStack;
let taskId = '';
let listId = '';
test.beforeAll(async () => {
  stack = await startLiveStack('dc028');
  const list = await stack.call<{ id: string }>('POST', '/lists', { name: 'Study' });
  listId = list.id;
  for (const [title, quadrant] of [['Prepare lab report', 'Q1'], ['Plan revision week', 'Q2'], ['Reply to club email', 'Q3'], ['Sort old notes', 'Q4']] as const) {
    const task = await stack.call<Task>('POST', '/tasks', { title, duration_minutes: 45, list_id: list.id });
    await stack.call('PATCH', '/tasks/' + task.id + '/priority', { expected_version: task.version, quadrant });
    taskId ||= task.id;
  }
  await stack.call('POST', '/tasks', { title: 'Ask the tutor about the essay scope' });
  // A filled Schedule and a plan proposal need availability, one placed block and tasks still to place.
  const week = nextWeek();
  await stack.call('POST', '/availability', { start_at: instant(week.iso, '09:00'), end_at: instant(week.iso, '17:00') });
  const placed = await stack.call<Task>('GET', '/tasks/' + taskId).then((d) => (d as unknown as { task: Task }).task);
  const range = new URLSearchParams({ from: instant(week.iso, '00:00'), to: instant(week.iso, '23:59') });
  const schedule = await stack.call<{ schedule_version: number }>('GET', '/schedule?' + range);
  await stack.call('POST', '/schedule', { task_id: taskId, start_at: instant(week.iso, '09:00'), end_at: instant(week.iso, '09:45'),
    expected_task_version: placed.version, expected_schedule_version: schedule.schedule_version });
});
test.afterAll(async () => { await stack?.stop(); });

type Theme = 'light' | 'dark';
type Issue = { view: string; rule: string; detail: string };
const issues: Issue[] = [];
const summary: Record<string, unknown>[] = [];
const shots = process.env.ACCEPTANCE_SCREENSHOT_DIR;

const signedIn = () => [
  ['today', '/today'], ['tasks', '/tasks'], ['task-detail', '/tasks/' + taskId], ['list', '/lists/' + listId],
  ['matrix', '/matrix'], ['schedule', '/schedule'], ['plan', '/plan'], ['ai', '/ai'], ['voice', '/voice'],
  ['plans', '/plans'], ['billing', '/billing'], ['wallet', '/wallet'], ['referrals', '/referrals'],
  ['templates', '/templates'], ['institution', '/institution'], ['privacy', '/privacy'], ['account', '/account'],
  ['settings', '/settings'], ['help', '/help'], ['onboarding', '/onboarding'], ['state-error', '/billing?state=error'],
  ['state-offline', '/wallet?state=offline'], ['not-found', '/no-such-page'],
] as const;
const signedOut = [['sign-in', '/sign-in'], ['sign-up', '/sign-up'], ['reset-password', '/reset-password']] as const;

/** Runs in the page: returns rule violations for the current rendering. */
function audit({ coarse }: { coarse: boolean }) {
  const found: { rule: string; detail: string }[] = [];
  const modal = document.querySelector('dialog:modal');
  const parse = (value: string) => {
    const m = value.match(/rgba?\(([^)]+)\)/);
    if (!m) return null;
    const [r = 0, g = 0, b = 0, a = 1] = (m[1] ?? '').split(/[ ,/]+/).filter(Boolean).map(Number);
    return { r, g, b, a };
  };
  const lum = ({ r, g, b }: { r: number; g: number; b: number }) => {
    const c = [r, g, b].map((v) => { const s = v / 255; return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4; });
    const [lr = 0, lg = 0, lb = 0] = c;
    return 0.2126 * lr + 0.7152 * lg + 0.0722 * lb;
  };
  const background = (el: Element | null) => {
    const layers: { r: number; g: number; b: number; a: number }[] = [];
    for (let node = el; node; node = node.parentElement) {
      const color = parse(getComputedStyle(node).backgroundColor);
      if (color && color.a > 0) { layers.push(color); if (color.a >= 1) break; }
    }
    let base = { r: 255, g: 255, b: 255 };
    for (const layer of layers.reverse()) base = { r: layer.r * layer.a + base.r * (1 - layer.a), g: layer.g * layer.a + base.g * (1 - layer.a), b: layer.b * layer.a + base.b * (1 - layer.a) };
    return base;
  };
  const label = (el: Element) => `${el.tagName.toLowerCase()}${el.className && typeof el.className === 'string' ? '.' + el.className.trim().split(/\s+/).join('.') : ''} "${(el.textContent ?? '').trim().slice(0, 40)}"`;
  const visible = (el: Element) => {
    const s = getComputedStyle(el);
    const r = el.getBoundingClientRect();
    // While a modal dialog is open the rest of the page is inert, so only the dialog is audited.
    if (modal && !modal.contains(el)) return false;
    return s.visibility !== 'hidden' && s.display !== 'none' && r.width > 0 && r.height > 0 && !el.closest('[aria-hidden="true"], [inert]');
  };
  const inDisabled = (el: Element) => !!el.closest(':disabled, [aria-disabled="true"]');
  const doc = document.documentElement;

  if (doc.scrollWidth > innerWidth + 1) found.push({ rule: 'page-overflow', detail: `scrollWidth ${doc.scrollWidth} > ${innerWidth}` });

  for (const el of Array.from(document.body.querySelectorAll('*'))) {
    if (!visible(el)) continue;
    const s = getComputedStyle(el);
    const ownText = Array.from(el.childNodes).some((n) => n.nodeType === Node.TEXT_NODE && n.textContent!.trim());
    if (ownText) {
      if ((s.overflowX !== 'visible' || s.textOverflow === 'ellipsis') && el.scrollWidth > el.clientWidth + 1 && s.overflowX !== 'auto' && s.overflowX !== 'scroll') {
        found.push({ rule: 'clipped-text', detail: label(el) });
      }
      const r = el.getBoundingClientRect();
      if (r.right > innerWidth + 1 || r.left < -1) {
        let scroller = false;
        for (let p = el.parentElement; p; p = p.parentElement) { const o = getComputedStyle(p).overflowX; if (o === 'auto' || o === 'scroll') { scroller = true; break; } }
        if (!scroller) found.push({ rule: 'off-screen-text', detail: label(el) });
      }
      if (!inDisabled(el)) {
        const fg = parse(s.color);
        if (fg) {
          const bg = background(el);
          const blended = { r: fg.r * fg.a + bg.r * (1 - fg.a), g: fg.g * fg.a + bg.g * (1 - fg.a), b: fg.b * fg.a + bg.b * (1 - fg.a) };
          const ratio = (Math.max(lum(blended), lum(bg)) + 0.05) / (Math.min(lum(blended), lum(bg)) + 0.05);
          const size = parseFloat(s.fontSize);
          const large = size >= 24 || (size >= 18.66 && Number(s.fontWeight) >= 700);
          if (ratio < (large ? 3 : 4.5)) found.push({ rule: 'contrast', detail: `${label(el)} ${ratio.toFixed(2)}:1` });
        }
      }
    }
  }

  const controls = Array.from(document.querySelectorAll<HTMLElement>('a[href], button, input:not([type="hidden"]), select, textarea, [role="button"], [tabindex]:not([tabindex="-1"])')).filter(visible);
  for (const el of controls) {
    const labelledBy = el.getAttribute('aria-labelledby')?.split(/\s+/).map((id) => document.getElementById(id)?.textContent ?? '').join(' ').trim();
    const field = el as HTMLInputElement;
    const labels = 'labels' in field && field.labels ? Array.from(field.labels).map((l) => l.textContent ?? '').join(' ').trim() : '';
    const isField = ['INPUT', 'SELECT', 'TEXTAREA'].includes(el.tagName) && !['submit', 'button', 'reset'].includes(field.type);
    const name = el.getAttribute('aria-label')?.trim() || labelledBy || labels || el.getAttribute('title')?.trim()
      || (isField ? '' : (el.textContent ?? '').trim() || field.value || el.querySelector('img[alt]')?.getAttribute('alt'));
    if (!name) found.push({ rule: 'accessible-name', detail: label(el) + (isField ? ' ' + field.type : '') });

    const props = Object.entries(el).find(([key]) => key.startsWith('__reactProps'))?.[1] as Record<string, unknown> | undefined;
    if (el.tagName === 'BUTTON' && !(el as HTMLButtonElement).disabled && (el as HTMLButtonElement).type !== 'submit' && props && !props.onClick && !props.onMouseDown && !props.onPointerDown && !el.closest('[data-allow-passive]')) {
      found.push({ rule: 'dead-control', detail: label(el) });
    }
    if (el.tagName === 'A' && ['#', ''].includes(el.getAttribute('href') ?? '')) found.push({ rule: 'dead-control', detail: label(el) });

    if (coarse && !inDisabled(el)) {
      const inline = el.tagName === 'A' && !!el.closest('p, li > span') && getComputedStyle(el).display === 'inline';
      const hit = el.closest('label, .pp-check-hit') ?? el;
      const r = hit.getBoundingClientRect();
      const own = el.getBoundingClientRect();
      if (!inline && Math.max(r.height, own.height) < 43.5) found.push({ rule: 'touch-target', detail: `${label(el)} ${Math.round(own.width)}x${Math.round(Math.max(r.height, own.height))}` });
    }
  }
  return { found, texts: document.body.innerText.length, controls: controls.length };
}

async function settle(page: Page) {
  await page.waitForLoadState('networkidle');
  await expect(page.locator('.pp-skeleton, [aria-busy="true"]')).toHaveCount(0, { timeout: 15000 });
  await page.evaluate(() => document.fonts.ready);
}

async function check(page: Page, view: string, coarse = false) {
  const result = await page.evaluate(audit, { coarse });
  const unique = new Map(result.found.map((f) => [f.rule + f.detail, f]));
  for (const f of unique.values()) issues.push({ view, ...f });
  summary.push({ view, controls: result.controls, issues: unique.size });
}

/** States that only appear after an action: a week with blocks, and a generated plan proposal. */
const states: { name: string; url: string; open: (page: Page) => Promise<void> }[] = [
  { name: 'schedule-filled', url: '/schedule', open: async (page) => {
    await page.getByRole('button', { name: 'Next week', exact: true }).click();
    await expect(page.getByRole('button', { name: 'Unschedule Prepare lab report' })).toBeVisible();
  } },
  { name: 'plan-proposal', url: '/plan', open: async (page) => {
    await page.getByRole('radio', { name: 'Next week', exact: true }).check();
    await page.getByRole('button', { name: 'Generate plan', exact: true }).click();
    await expect(page.getByRole('heading', { name: /Proposed changes/ })).toBeVisible();
  } },
];

/** Tabs through the page: every stop must be visible and carry a 2 px focus indicator. */
async function focusWalk(page: Page, view: string) {
  // Start sequential navigation from the top of the document.
  await page.evaluate(() => {
    window.scrollTo(0, 0);
    const start = document.createElement('span');
    start.tabIndex = -1;
    start.id = 'dc028-start';
    document.body.prepend(start);
    start.focus();
  });
  const seen = new Set<string>();
  let stops = 0;
  let last = '';
  for (let i = 0; i < 150; i++) {
    await page.keyboard.press('Tab');
    if (i === 0) await page.evaluate(() => document.getElementById('dc028-start')?.remove());
    const stop = await page.evaluate(() => {
      const el = document.activeElement as HTMLElement | null;
      if (!el || el === document.body) return null;
      const s = getComputedStyle(el);
      const r = el.getBoundingClientRect();
      const ring = (s.outlineStyle !== 'none' && parseFloat(s.outlineWidth) >= 2) || (s.boxShadow !== 'none' && /\b[2-9]px/.test(s.boxShadow));
      const path = [] as string[];
      for (let n: Element | null = el; n && n !== document.body; n = n.parentElement) path.unshift(n.tagName + ':' + Array.from(n.parentElement?.children ?? []).indexOf(n));
      return { key: path.join('/'), ring, visible: r.width > 0 && r.height > 0 && r.bottom > 0 && r.top < innerHeight, name: `${el.tagName.toLowerCase()} "${(el.getAttribute('aria-label') ?? el.textContent ?? '').trim().slice(0, 40)}"` };
    });
    // A date or time field has several inner stops (day, month, picker button) that all report the same element.
    if (stop && stop.key === last) continue;
    if (!stop || seen.has(stop.key)) break;
    last = stop.key;
    seen.add(stop.key);
    stops++;
    if (!stop.ring) issues.push({ view, rule: 'focus-indicator', detail: stop.name });
    if (!stop.visible) issues.push({ view, rule: 'focus-hidden', detail: stop.name });
  }
  summary.push({ view, focusStops: stops });
  if (stops === 0) issues.push({ view, rule: 'keyboard', detail: 'no focusable stop reached' });
}

/** Tabs through an open modal: focus never reaches the page behind it, and Escape returns it to the opener. */
async function modalWalk(page: Page, view: string, openerName: string) {
  const size = await page.evaluate(() => document.querySelectorAll('dialog[open] :is(a[href], button, input, select, textarea)').length);
  const seen = new Set<string>();
  for (let i = 0; i < size + 3; i++) {
    await page.keyboard.press('Tab');
    const stop = await page.evaluate(() => {
      const el = document.activeElement as HTMLElement | null;
      // Past the last control the browser may hand focus to its own toolbar, which reads as <body>.
      if (!el || el === document.body) return null;
      const s = getComputedStyle(el);
      // On the picker button inside a date field Chrome draws its own ring in the shadow tree: the field itself is then not :focus-visible.
      const picker = el.matches('input[type="date"], input[type="time"], input[type="datetime-local"]') && !el.matches(':focus-visible');
      return { inside: !!el.closest('dialog[open]'), ring: picker || (s.outlineStyle !== 'none' && parseFloat(s.outlineWidth) >= 2) || s.boxShadow !== 'none',
        name: (el.getAttribute('aria-label') ?? el.textContent ?? '').trim().slice(0, 40) + '/' + el.tagName + '/' + (el.getAttribute('name') ?? '') };
    });
    if (!stop) continue;
    seen.add(stop.name);
    if (!stop.inside) issues.push({ view, rule: 'focus-trap', detail: stop.name });
    else if (!stop.ring) issues.push({ view, rule: 'focus-indicator', detail: stop.name });
  }
  if (seen.size < 2) issues.push({ view, rule: 'keyboard', detail: 'the dialog has fewer than two focus stops' });
  summary.push({ view, modalStops: seen.size });
  await page.keyboard.press('Escape');
  await expect(page.locator('dialog[open]')).toHaveCount(0);
  await expect(page.getByRole('button', { name: openerName, exact: true }).filter({ visible: true }).first()).toBeFocused();
}

async function screenshot(page: Page, name: string, fullPage: boolean) {
  if (!shots) return;
  await mkdir(shots, { recursive: true });
  await page.screenshot({ path: path.join(shots, name + '.png'), fullPage });
}

async function pageFor(browser: Browser, theme: Theme, width: number, signIn: boolean, touch = width < 500) {
  const mobile = width < 500;
  const context = await browser.newContext({ viewport: { width, height: mobile ? 844 : width === 720 ? 450 : 960 }, isMobile: touch, hasTouch: touch, colorScheme: theme });
  await context.addInitScript((value) => window.localStorage.setItem('pp-theme', value), theme);
  const page = await context.newPage();
  if (signIn) await stack.open(page, {});
  else await page.route('https://dc007-auth.example.test/**', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: '{}' }));
  return page;
}

const runs: { theme: Theme; width: number; touch?: boolean }[] = [
  { theme: 'light', width: 1440 }, { theme: 'light', width: 768 }, { theme: 'light', width: 390 },
  { theme: 'dark', width: 1440 }, { theme: 'dark', width: 390 }, { theme: 'light', width: 720 },
  { theme: 'light', width: 768, touch: true },
];

for (const { theme, width, touch } of runs) {
  const size = width + (touch ? ' touch' : '');
  const coarse = touch || width < 500;
  const shoot = width !== 720 && !touch;
  const walk = width === 1440 || width === 390;
  test(`every screen group passes the audit: ${theme} ${width === 720 ? '1440 at 200% zoom' : size.replace(String(width), width + ' px')}`, async ({ browser }) => {
    test.setTimeout(600000);
    for (const [signIn, views] of [[true, signedIn()], [false, signedOut]] as const) {
      const page = await pageFor(browser, theme, width, signIn, coarse);
      for (const [name, url] of views) {
        await page.goto(url);
        await settle(page);
        const view = `${name} ${theme} ${size}`;
        await check(page, view, coarse);
        if (shoot) await screenshot(page, `${name}-${theme}-${width}`, theme === 'light');
        if (walk) await focusWalk(page, view);
      }
      if (signIn) {
        for (const state of states) {
          await page.goto(state.url);
          await settle(page);
          await state.open(page);
          await settle(page);
          const view = `${state.name} ${theme} ${size}`;
          await check(page, view, coarse);
          if (shoot) await screenshot(page, `${state.name}-${theme}-${width}`, theme === 'light');
        }
        await page.goto('/tasks');
        await settle(page);
        await page.locator('.sh-add-head:visible, .sh-fab:visible').first().click();
        await expect(page.getByRole('dialog', { name: 'Add task' })).toBeVisible();
        await check(page, `add-task ${theme} ${size}`, coarse);
        if (shoot) await screenshot(page, `add-task-${theme}-${width}`, false);
        await modalWalk(page, `add-task ${theme} ${size}`, 'Add task');
        const menu = page.getByRole('button', { name: 'Open menu' });
        if (await menu.isVisible()) {
          await menu.click();
          await expect(page.getByRole('dialog', { name: 'Menu' })).toBeVisible();
          await check(page, `menu ${theme} ${size}`, coarse);
          if (shoot) await screenshot(page, `menu-${theme}-${width}`, false);
          await modalWalk(page, `menu ${theme} ${size}`, 'Open menu');
        }
      }
      await page.context().close();
    }
    const mine = issues.filter((i) => i.view.endsWith(` ${theme} ${size}`));
    expect(mine).toEqual([]);
  });
}

test('real 200% browser zoom at 1440 px', async ({ baseURL }, info) => {
  // Opt-in: needs a full Chrome, because the zoom level is set through chrome://settings. The CI headless shell has no such page.
  test.skip(process.env.ACCEPTANCE_REAL_ZOOM !== '1', 'Set ACCEPTANCE_REAL_ZOOM=1 to run against a real Chrome window.');
  test.setTimeout(300000);
  const context = await chromium.launchPersistentContext(info.outputPath('profile'), { channel: 'chrome', headless: false, viewport: null, deviceScaleFactor: undefined as never, args: ['--window-size=1440,960'], baseURL: baseURL! });
  try {
    const page = await context.newPage();
    await page.goto('chrome://settings/');
    await page.evaluate(() => new Promise<void>((resolve) => {
      (window as unknown as { chrome: { settingsPrivate: { setDefaultZoom(zoom: number, done: () => void): void } } }).chrome.settingsPrivate.setDefaultZoom(2, () => resolve());
    }));
    await stack.open(page, {});
    const zoom = await page.evaluate(() => ({ ratio: devicePixelRatio, width: innerWidth, outer: outerWidth }));
    summary.push({ view: 'browser-zoom', ...zoom });
    expect(zoom.outer / zoom.width).toBeGreaterThan(1.9);
    for (const [name, url] of signedIn()) {
      await page.goto(url);
      await settle(page);
      await check(page, `${name} real-zoom 200%`);
    }
    for (const state of states) {
      await page.goto(state.url);
      await settle(page);
      await state.open(page);
      await settle(page);
      await check(page, `${state.name} real-zoom 200%`);
    }
  } finally { await context.close(); }
  expect(issues.filter((i) => i.view.endsWith(' real-zoom 200%'))).toEqual([]);
});

test('audit self-test: every rule fails on a deliberately broken page', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.setContent(`<!doctype html><style>body{margin:0;background:#fff}button:focus,a:focus{outline:none}</style>
    <p style="color:#bbb">Faint text</p>
    <p style="width:60px;overflow:hidden;white-space:nowrap">Text that is cut off by its box</p>
    <p style="position:absolute;top:200px;left:700px">Off screen</p>
    <input type="text" placeholder="Only a placeholder"><a href="#">Nowhere</a><button type="button" id="dead">Dead</button>`);
  await page.evaluate(() => Object.assign(document.getElementById('dead')!, { __reactPropsTest: {} }));
  const { found } = await page.evaluate(audit, { coarse: true });
  expect([...new Set(found.map((f) => f.rule))].sort()).toEqual(
    ['accessible-name', 'clipped-text', 'contrast', 'dead-control', 'off-screen-text', 'page-overflow', 'touch-target']);
  expect(found.filter((f) => f.rule === 'dead-control')).toHaveLength(2);
  const before = issues.length;
  await focusWalk(page, 'self-test');
  const focus = issues.splice(before); // not part of the product report
  summary.pop();
  expect(focus.map((f) => f.rule)).toContain('focus-indicator');
});

test('placeholder screens: every enabled button does something', async ({ browser }) => {
  // These screens are reachable from the sidebar, so a button with a handler is not enough: it must have an effect.
  const page = await pageFor(browser, 'light', 1440, true);
  const urls = ['/ai', '/plans', '/billing', '/billing?state=error', '/wallet', '/wallet?state=offline', '/referrals', '/templates', '/institution', '/privacy', '/settings', '/help'];
  const dead: string[] = [];
  for (const url of urls) {
    await page.goto(url);
    await settle(page);
    const names = await page.locator('main button:enabled').allInnerTexts();
    for (const [index, name] of names.entries()) {
      await page.goto(url);
      await settle(page);
      const state = () => page.evaluate(() => location.href + document.getElementById('main')!.innerHTML + document.querySelectorAll('dialog[open]').length);
      const before = await state();
      await page.locator('main button:enabled').nth(index).click();
      try { await expect.poll(state, { timeout: 2000 }).not.toBe(before); } catch { dead.push(`${url} "${name}"`); }
    }
  }
  await page.context().close();
  expect(dead).toEqual([]);
});

test.afterAll(async () => {
  const dir = process.env.ACCEPTANCE_REPORT_DIR;
  if (!dir) return;
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, 'audit.json'), JSON.stringify({ issues, summary }, null, 2) + '\n');
});
