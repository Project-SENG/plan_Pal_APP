import { QueryClient } from '@tanstack/react-query';
import type { Session } from '@supabase/supabase-js';
import { AccountSession } from '../../apps/web/src/features/identity/session';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { TaskFields } from '../../apps/web/src/features/tasks/TaskFields';
import { Priority } from '../../apps/web/src/features/tasks/Priority';
import { scheduleSearch, fields, prepare, questions } from '../../apps/web/src/features/tasks/model';
import type { MatrixClassification } from '../../apps/web/src/features/matrix/model';

const base = fields(undefined, 'UTC');
const task = { ...base, title: '  Report  ' };
const classification = { state: 'needs_clarification', explanation: 'Questions: How long will this take?',
  evidence_refs: ['deadline'], reason_codes: ['duration.unknown'], source: 'evidence_policy' } as MatrixClassification;

describe('task capture', () => {
  it('keeps drafts on token refresh and clears only task drafts on account switch', () => {
    const keys = ['other', 'task-draft:a:new:', 'task-draft:b:1'];
    vi.stubGlobal('sessionStorage', {
      get length() { return keys.length; },
      key: (index: number) => keys[index],
      removeItem: (key: string) => keys.splice(keys.indexOf(key), 1),
    });
    try {
      const account = new AccountSession(new QueryClient(), () => {});
      const session = (id: string, token: string) => ({ user: { id }, access_token: token }) as Session;
      account.accept(session('a', 'first'));
      account.accept(session('a', 'refresh'));
      expect(keys).toHaveLength(3);
      account.accept(session('b', 'second'));
      expect(keys).toEqual(['other']);
    } finally { vi.unstubAllGlobals(); }
  });
  it('omits optional values on title-only capture', () => {
    expect(prepare(task, base).body).toEqual({ title: 'Report' });
  });
  it('rejects missing titles, fractional minutes and nonexistent local times', () => {
    const result = prepare({ ...base, title: ' ', duration: '15.5', deadline: '2027-03-14T02:30' }, base, 'America/New_York');
    expect(Object.keys(result.errors)).toEqual(['title', 'duration', 'deadline']);
  });
  it('identifies a repeated deadline during the fall DST fold', () => {
    expect(prepare({ ...task, deadline: '2027-11-07T01:30' }, base, 'America/New_York').errors.deadline).toMatch(/occurs twice/);
  });
  it('asks for the profile when the timezone is unavailable', () => {
    expect(prepare({ ...task, deadline: '2027-11-07T12:30' }, base).errors.deadline).toMatch(/profile not loaded/i);
  });
  it('cancels superseded searches and submits only the settled query', () => {
    vi.useFakeTimers();
    try {
      const submit = vi.fn();
      const cancel = scheduleSearch('r', submit);
      vi.advanceTimersByTime(200);
      cancel();
      scheduleSearch('report', submit);
      vi.advanceTimersByTime(249);
      expect(submit).not.toHaveBeenCalled();
      vi.advanceTimersByTime(1);
      expect(submit.mock.calls).toEqual([['report']]);
    } finally { vi.useRealTimers(); }
  });
  it('labels invalid fields with linked explanations', () => {
    const html = renderToStaticMarkup(createElement(TaskFields, { values: base, errors: { duration: 'Whole minutes only' } }));
    expect(html).toContain('aria-invalid="true"');
    expect(html).toContain('id="' + html.match(/aria-describedby="([^"]+)"/)?.[1] + '"');
    expect(html).toContain('Whole minutes only');
  });
  it('locks and releases only explicitly corrected dimensions', () => {
    expect(prepare({ ...task, important: 'no' }, base).priority).toEqual({ important: false, important_lock: true });
    expect(prepare({ ...task, urgent: 'auto' }, base).priority).toEqual({ urgent_lock: false });
  });
  it('shows evidence and a targeted question only for current policy results', () => {
    const html = renderToStaticMarkup(createElement(Priority, { c: classification, values: {}, errors: {}, change: () => {} }));
    expect(html).toContain('Evidence');
    expect(html).toContain('name="urgency.duration"');
    expect(questions({ ...classification, stale: true })).toEqual([]);
    expect(questions({ ...classification, explanation: 'Questions: Unknown question' })).toEqual([]);
  });
  it('preserves unchanged fields and clears a removed deadline', () => {
    const original = { ...base, title: 'Draft', deadline: '2030-03-01T09:00' };
    expect(prepare({ ...original, deadline: '' }, original, 'UTC').body).toEqual({ due_at: null });
  });
});
