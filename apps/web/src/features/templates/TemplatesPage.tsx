import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { Modal } from '../../components/Modal';
import { Banner, EmptyState, LoadingRows } from '../../components/Parts';
import { useIdentity } from '../identity/IdentityContext';
import { localDate, stampLabel, zoneLabel } from '../planner/time';
import { useLists } from '../tasks/data';
import {
  CATEGORY_LABELS, CATEGORY_TABS, durationLabel, filterTemplates, importProblem, newImportKey, taskCountLabel, undoMessage, UNDO_MS,
  type Category, type ImportProblem, type TemplateImport, type TemplatePreview, type TemplateSummary, type TemplateUndo,
} from './model';
import './templates.css';

type Request = (path: string, init?: RequestInit) => Promise<unknown>;
const JSON_HEADERS = { 'Content-Type': 'application/json' };
const NEW_LIST = 'new';
type Done = { imported: TemplateImport; listName: string; undo: 'open' | 'busy' | 'closed'; undone: boolean; note: string | null };

/** DC-072 / screen spec §11: template gallery (TPL-01, TPL-04), preview (TPL-02) and import with undo (TPL-03). */
export function TemplatesPage() {
  const { session, account } = useIdentity();
  const owner = session?.user.id;
  const request = account.request.bind(account) as Request;
  const cache = useQueryClient();
  const [category, setCategory] = useState<Category | 'all'>('all');
  const [search, setSearch] = useState('');
  const [open, setOpen] = useState<TemplateSummary | null>(null);
  const [done, setDone] = useState<Done | null>(null);
  const lists = useLists();

  const catalog = useQuery({ queryKey: [owner, 'templates'], enabled: Boolean(session), retry: false,
    queryFn: () => request('/api/v1/templates') as Promise<{ items: TemplateSummary[] }> });
  const profile = useQuery({ queryKey: [owner, 'planning-profile'], enabled: Boolean(session), retry: false,
    queryFn: () => request('/api/v1/me') as Promise<{ timezone: string }> });

  // TPL-03: Undo stays for 8 seconds; the success banner and "Open list" stay.
  useEffect(() => {
    if (done?.undo !== 'open') return;
    const timer = window.setTimeout(() => setDone((current) => (current && current.undo === 'open' ? { ...current, undo: 'closed' } : current)), UNDO_MS);
    return () => window.clearTimeout(timer);
  }, [done?.undo, done?.imported.id]);

  if (!session) return <EmptyState title="Sign in to use templates" text="Templates add ordinary tasks to your own lists." />;

  const refresh = () => Promise.all([
    cache.invalidateQueries({ queryKey: ['tasks', owner] }),
    cache.invalidateQueries({ queryKey: [owner] }),
  ]);
  const undo = async () => {
    if (!done) return;
    setDone({ ...done, undo: 'busy' });
    try {
      const result = await request(`/api/v1/template-imports/${done.imported.id}/undo`, { method: 'POST' }) as TemplateUndo;
      setDone({ ...done, undo: 'closed', undone: true, note: undoMessage(result) });
      await refresh();
    } catch {
      setDone({ ...done, undo: 'closed', undone: false, note: 'We could not undo the import. Your tasks are still there; you can delete them yourself.' });
    }
  };

  // The created list may get a numbered name ("Exam preparation (2)"); show the name the list really has.
  const listLabel = (current: Done) => {
    const name = lists.data?.items.find((list) => list.id === current.imported.list_id)?.name;
    return name ? `${current.imported.list_created ? 'a new list ' : ''}“${name}”` : current.listName;
  };
  const items = catalog.data?.items ?? [];
  const shown = filterTemplates(items, category, search);
  return (
    <div className="sh-page tpl-page">
      <div className="sh-page-head"><h1 tabIndex={-1}>Templates</h1></div>
      <p className="tpl-intro">Starter task sets. A template adds ordinary tasks that you can change or delete like any other task.</p>
      {done && (
        <Banner kind="ok" action={<>
          {done.imported.list_id && !done.undone && <Link className="pp-btn" to={`/lists/${done.imported.list_id}`}>Open list</Link>}
          {done.undo !== 'closed' && <button type="button" className="pp-btn" onClick={() => void undo()} disabled={done.undo === 'busy'} aria-busy={done.undo === 'busy'}>Undo</button>}
        </>}>
          {done.note ?? `Added ${taskCountLabel(done.imported.task_ids.length)} from “${done.imported.title}” to ${listLabel(done)}.`}
        </Banner>
      )}
      <div className="tpl-tools">
        <fieldset className="tpl-tabs">
          <legend className="pp-label">Category</legend>
          {CATEGORY_TABS.map((tab) => (
            <label className="sh-radio" key={tab.value}>
              <input type="radio" className="pp-check" name="tpl-category" value={tab.value} checked={category === tab.value} onChange={() => setCategory(tab.value)} />
              <span>{tab.label}</span>
            </label>
          ))}
        </fieldset>
        <div className="pp-field tpl-search">
          <label className="pp-label" htmlFor="tpl-search">Search templates</label>
          <input id="tpl-search" className="pp-input" type="search" maxLength={100} value={search} onChange={(event) => setSearch(event.target.value)} />
        </div>
      </div>
      {catalog.isPending ? <LoadingRows /> : catalog.isError ? (
        <Banner kind="err" action={<button type="button" className="pp-btn" onClick={() => void catalog.refetch()}>Try again</button>}>We could not load templates. Nothing was changed.</Banner>
      ) : shown.length === 0 ? (
        <EmptyState title="No templates found" text="Try another word or category.">
          <button type="button" className="pp-btn pp-btn--primary" onClick={() => { setSearch(''); setCategory('all'); }}>Clear search</button>
        </EmptyState>
      ) : (
        <ul className="tpl-grid" aria-label="Templates">
          {shown.map((item) => (
            <li key={item.id} className="sh-card tpl-card">
              <h2>{item.title}</h2>
              <p className="tpl-meta">
                <span className="pp-tag">{CATEGORY_LABELS[item.category]}</span> {taskCountLabel(item.task_count)}
                {item.locked && <> <span className="pp-tag">Paid pack</span></>}
              </p>
              <p>{item.summary}</p>
              {item.last_imported_at && profile.data && <p className="tpl-meta">Last added {stampLabel(item.last_imported_at, profile.data.timezone)}</p>}
              <div className="sh-actions">
                <button type="button" className="pp-btn" onClick={() => setOpen(item)} disabled={!profile.data} aria-label={`Preview ${item.title}`}>Preview</button>
                <button type="button" className="pp-btn pp-btn--primary" onClick={() => setOpen(item)} disabled={item.locked || !profile.data}
                  title={item.locked ? 'A paid pack you have not unlocked' : undefined} aria-label={`Use template ${item.title}`}>Use template</button>
              </div>
            </li>
          ))}
        </ul>
      )}
      {open && profile.data && (
        <PreviewDrawer key={open.id} template={open} timezone={profile.data.timezone} request={request} onClose={() => setOpen(null)}
          onImported={(imported, listName) => { setOpen(null); setDone({ imported, listName, undo: 'open', undone: false, note: null }); void refresh(); }} />
      )}
    </div>
  );
}

function PreviewDrawer({ template, timezone, request, onClose, onImported }: {
  template: TemplateSummary; timezone: string; request: Request; onClose: () => void; onImported: (imported: TemplateImport, listName: string) => void;
}) {
  const lists = useLists();
  const today = localDate(Date.now(), timezone);
  const [start, setStart] = useState(today);
  const [listId, setListId] = useState(NEW_LIST);
  const [problem, setProblem] = useState<ImportProblem | null>(null);
  const [busy, setBusy] = useState(false);
  // One key per choice: a retry after a lost answer returns the same import instead of a second set.
  const key = useRef(newImportKey());
  const choose = (apply: () => void) => { apply(); key.current = newImportKey(); setProblem(null); };

  const validStart = /^\d{4}-\d{2}-\d{2}$/.test(start) && start >= today;
  const preview = useQuery({ queryKey: ['template-preview', template.id, template.version, start, timezone], enabled: validStart, retry: false,
    queryFn: () => request(`/api/v1/templates/${template.id}/preview`, { method: 'POST', headers: JSON_HEADERS,
      body: JSON.stringify({ version: template.version, start_date: start }) }) as Promise<TemplatePreview> });
  const openLists = (lists.data?.items ?? []).filter((list) => !list.archived_at);
  const listName = listId === NEW_LIST ? `a new list “${template.list_name}”` : `“${openLists.find((list) => list.id === listId)?.name ?? 'your list'}”`;

  const add = async (repeat: boolean) => {
    if (repeat) key.current = newImportKey();
    setBusy(true);
    setProblem(null);
    try {
      const imported = await request('/api/v1/template-imports', { method: 'POST', headers: JSON_HEADERS, body: JSON.stringify({
        template_id: template.id, version: template.version, start_date: start, list_id: listId === NEW_LIST ? null : listId, repeat, idempotency_key: key.current,
      }) }) as TemplateImport;
      onImported(imported, listName);
    } catch (error) {
      setProblem(importProblem(error));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal open title={template.title} variant="drawer" onClose={onClose}>
      <div className="tpl-drawer">
        <p className="tpl-meta">{template.summary}</p>
        <div className="pp-field">
          <label className="pp-label" htmlFor="tpl-start">Start date</label>
          <input id="tpl-start" className="pp-input" type="date" min={today} required value={start} data-autofocus
            aria-invalid={!validStart} onChange={(event) => choose(() => setStart(event.target.value))} />
          <span className={validStart ? 'pp-hint' : 'pp-error-text'}>{validStart ? `Times are in ${zoneLabel(timezone)}.` : 'Choose today or a later date.'}</span>
        </div>
        <div className="pp-field">
          <label className="pp-label" htmlFor="tpl-list">Target list</label>
          <select id="tpl-list" className="pp-input" value={listId} onChange={(event) => choose(() => setListId(event.target.value))}>
            <option value={NEW_LIST}>New list: {template.list_name}</option>
            {openLists.map((list) => <option key={list.id} value={list.id}>{list.name}</option>)}
          </select>
        </div>
        <h3>What will be created</h3>
        {!validStart ? null : preview.isPending ? <LoadingRows /> : preview.isError || !preview.data ? (
          <Banner kind="err" action={<button type="button" className="pp-btn" onClick={() => void preview.refetch()}>Try again</button>}>We could not load the preview.</Banner>
        ) : (
          <ol className="tpl-tasks" aria-label="Tasks to create">
            {preview.data.tasks.map((task) => (
              <li key={task.key}>
                <span className="tpl-title">{task.title}</span>
                <span className="tpl-meta">
                  {task.due_at ? `Due ${stampLabel(task.due_at, timezone)}` : 'No due date'}
                  {durationLabel(task.duration_minutes) && ` · ${durationLabel(task.duration_minutes)}`}
                </span>
              </li>
            ))}
          </ol>
        )}
        {problem && (
          <Banner kind={problem.kind === 'repeat' ? 'warn' : 'err'} action={problem.kind === 'repeat'
            ? <button type="button" className="pp-btn" onClick={() => void add(true)} disabled={busy}>Add another copy</button> : undefined}>
            {problem.message}
          </Banner>
        )}
        <div className="sh-actions">
          <button type="button" className="pp-btn pp-btn--primary" onClick={() => void add(false)}
            disabled={busy || !validStart || !preview.data || template.locked || problem?.kind === 'repeat'} aria-busy={busy}>Add to list</button>
          <button type="button" className="pp-btn" onClick={onClose}>Close</button>
        </div>
        {template.locked && <p className="pp-hint">This is a paid pack and it is not unlocked on this account. A plan or AI units do not unlock it. The free templates stay free.</p>}
      </div>
    </Modal>
  );
}
