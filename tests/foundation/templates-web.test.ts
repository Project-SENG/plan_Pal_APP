// DC-072: the web gallery filter and the words shown after an import, an undo or a refusal.
import { describe, expect, it } from 'vitest';
import { durationLabel, filterTemplates, importProblem, undoMessage, type TemplateSummary, type TemplateUndo } from '../../apps/web/src/features/templates/model';
import { ApiError } from '../../apps/web/src/features/identity/session';

const card = (id: string, category: TemplateSummary['category'], title: string, summary: string): TemplateSummary => ({
  id, slug: id, version: 1, title, summary, category, access: 'free', locked: false, task_count: 5, list_name: title, last_imported_at: null,
});
const items = [card('a', 'study', 'Weekly study routine', 'Review the lectures.'), card('b', 'exam', 'Exam in two weeks', 'Past papers and rest.'),
  card('c', 'work', 'Project kickoff', 'Agree the goal.')];

describe('template gallery', () => {
  it('filters by category tab and by every search word in title or summary, ignoring case', () => {
    expect(filterTemplates(items, 'all', '').map((item) => item.id)).toEqual(['a', 'b', 'c']);
    expect(filterTemplates(items, 'exam', '').map((item) => item.id)).toEqual(['b']);
    expect(filterTemplates(items, 'all', '  PAST  rest ').map((item) => item.id)).toEqual(['b']);
    expect(filterTemplates(items, 'study', 'past')).toEqual([]);
  });
  it('labels durations', () => {
    expect([durationLabel(null), durationLabel(30), durationLabel(60), durationLabel(90)]).toEqual([null, '30 min', '1 h', '1 h 30 min']);
  });
});

describe('import messages', () => {
  const undo = (removed: number, kept: number) => ({ removed, kept }) as TemplateUndo;
  it('says what undo removed and what it kept', () => {
    expect(undoMessage(undo(11, 0))).toBe('Removed 11 tasks.');
    expect(undoMessage(undo(10, 1))).toBe('Removed 10 tasks. 1 task was kept because you already changed it.');
    expect(undoMessage(undo(0, 2))).toBe('Removed 0 tasks. 2 tasks were kept because you already changed them.');
  });
  it('turns a repeat into a confirmation and every refusal into "nothing was added"', () => {
    expect(importProblem(new ApiError('x', 409, 'TEMPLATE_ALREADY_IMPORTED', null)).kind).toBe('repeat');
    for (const error of [new ApiError('x', 429, 'QUOTA_EXHAUSTED', null), new ApiError('x', 404, 'NOT_FOUND', null),
      new ApiError('x', 422, 'VALIDATION_ERROR', 'This list is archived. Choose another list.'), new ApiError('x', 500, null, null), new TypeError('offline')]) {
      const problem = importProblem(error);
      expect(problem.kind).toBe('error');
      expect(problem.message).toMatch(/Nothing was added/);
    }
    expect(importProblem(new ApiError('x', 429, 'QUOTA_EXHAUSTED', null)).message).toMatch(/paid plans/);
    expect(importProblem(new ApiError('x', 403, 'TEMPLATE_PACK_NOT_OWNED', null)).message).toMatch(/not unlocked on this account.*Nothing was added/);
    expect(importProblem(new ApiError('x', 422, 'VALIDATION_ERROR', 'This list is archived. Choose another list.')).message).toMatch(/archived/);
  });
});
