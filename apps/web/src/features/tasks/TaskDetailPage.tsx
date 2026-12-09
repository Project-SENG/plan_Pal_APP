import { useQuery } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import { Banner, EmptyState, LoadingRows } from '../../components/Parts';
import { useIdentity } from '../identity/IdentityContext';
import { QUADRANT_LABELS, type Quadrant } from '../matrix/model';

type TaskDetail = {
  task: {
    title: string;
    notes: string;
    status: 'open' | 'completed';
    due_at: string | null;
    duration_minutes: number | null;
  };
  classification: {
    state: 'manual_required' | 'pending' | 'classified' | 'needs_clarification' | 'failed';
    quadrant: Quadrant | null;
    source: 'manual' | 'evidence_policy' | null;
    explanation: string;
  };
};

export function TaskDetailPage({ taskId }: { taskId: string }) {
  const { session, account } = useIdentity();
  const task = useQuery({
    queryKey: ['task-detail', session?.user.id, taskId],
    enabled: Boolean(session && taskId),
    queryFn: () => account.request(`/api/v1/tasks/${encodeURIComponent(taskId)}`) as Promise<TaskDetail>,
  });

  if (!session) {
    return <EmptyState title="Sign in to view this task" text="Task details are private to your account.">
      <Link className="pp-btn pp-btn--primary" to="/sign-in">Sign in</Link>
    </EmptyState>;
  }
  if (task.isPending) return <LoadingRows />;
  if (task.isError || !task.data) {
    return <div className="sh-page">
      <Banner kind="err">We could not load this task.</Banner>
      <Link className="pp-btn" to="/matrix">Back to Matrix</Link>
    </div>;
  }

  const { task: item, classification } = task.data;
  return <div className="sh-page">
    <div className="sh-page-head">
      <h1 tabIndex={-1}>{item.title}</h1>
      <Link className="pp-btn pp-btn--ghost" to="/matrix">Back to Matrix</Link>
    </div>
    <dl className="pp-card">
      <dt>Status</dt>
      <dd>{item.status === 'completed' ? 'Completed' : 'Open'}</dd>
      <dt>Priority</dt>
      <dd>{classification.quadrant ? QUADRANT_LABELS[classification.quadrant] : 'Needs clarification'}</dd>
      <dt>Priority source</dt>
      <dd>{classification.source === 'evidence_policy'
        ? classification.state === 'classified' ? 'Paid contextual assignment' : classification.state === 'failed' ? 'Automated classification failed' : 'Contextual classification'
        : classification.source === 'manual' ? 'Manual' : 'Not assigned'}</dd>
      {classification.explanation && <>
        <dt>Reason</dt>
        <dd>{classification.explanation}</dd>
      </>}
      {item.due_at && <>
        <dt>Due</dt>
        <dd><time dateTime={item.due_at}>{item.due_at}</time></dd>
      </>}
      {item.duration_minutes !== null && <>
        <dt>Duration</dt>
        <dd>{item.duration_minutes} minutes</dd>
      </>}
      {item.notes && <>
        <dt>Notes</dt>
        <dd>{item.notes}</dd>
      </>}
    </dl>
  </div>;
}
