import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { ReviewFields } from '../../apps/web/src/features/command/ReviewFields';
import { describe, expect, it } from 'vitest';
import { replacement, stage, wall, type Draft } from '../../apps/web/src/features/command/draft';

const draft: Draft = { id: 'draft', version: 1, intent: 'create_task', payload: { title: 'Report' },
  candidates: [], clarification_questions: [] };
const zone = 'Europe/Istanbul';
const form = (entries: Record<string, string>) => {
  const data = new FormData();
  for (const [name, value] of Object.entries(entries)) data.set(name, value);
  return data;
};

describe('command review', () => {
  it('keeps an unresolved interpretation in the editor', () => {
    expect(stage({ ...draft, intent: null, payload: null })).toBe('rewrite');
    expect(stage({ ...draft, intent: 'schedule', payload: null })).toBe('rewrite');
  });
  it('requires clarification before preview for candidate or late drafts', () => {
    expect(stage({ ...draft, intent: 'complete_task', payload: null,
      candidates: [{ task_id: 'id', title: 'Report', version: 2 }] })).toBe('clarify');
    expect(stage({ ...draft, clarification_questions: [{ id: 'late', question: 'Late?' }] })).toBe('clarify');
    expect(stage(draft)).toBe('preview');
  });
  it('preserves deadline seconds and versions while editing a title', () => {
    const due_at = '2027-01-02T20:59:59.000Z';
    const payload = { task_id: 'task', expected_task_version: 4, changes: { due_at } };
    const review = { zone, details: [], draft: { ...draft, intent: 'edit_task' as const, payload } };
    expect(replacement(review, undefined, form({ title: ' Revised ', deadline: wall(due_at, zone) })))
      .toEqual({ ...payload, changes: { title: 'Revised', due_at } });
  });
  it('round trips local times and requires explicit late acknowledgement', () => {
    const payload = { block_id: 'block', expected_block_version: 6, expected_schedule_version: 7 };
    const review = { zone, details: [], draft: { ...draft, intent: 'reschedule' as const, payload } };
    const data = form({ start: '2027-01-01T10:00', end: '2027-01-01T11:00' });
    expect(replacement(review, undefined, data)).toEqual({ ...payload, start_at: '2027-01-01T07:00:00.000Z',
      end_at: '2027-01-01T08:00:00.000Z', late_acknowledged: false });
    data.set('late', 'on');
    expect(replacement(review, undefined, data)).toMatchObject({ late_acknowledged: true });
  });
  it.each(['2027-03-14T02:30', '2027-11-07T01:30'])('rejects a gap or fold at %s', deadline => {
    expect(() => replacement({ zone: 'America/New_York', details: [], draft }, undefined,
      form({ title: 'Report', deadline }))).toThrow('unambiguous');
  });
});

it('renders only the four task fields, without exposing internal target fields', () => {
  const markup = renderToStaticMarkup(createElement(ReviewFields, {
    review: { draft, zone, details: [] }, selected: '', choose: () => {},
  }));
  expect([...markup.matchAll(/name="([^"]+)"/g)].map(match => match[1])).toEqual(['title', 'notes', 'duration', 'deadline']);
  expect(markup).toContain('value="Report"');
});
