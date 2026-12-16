import { useState } from 'react';
import { Modal } from '../../components/Modal';
import { useDetail, useProfile } from './data';
import { TaskEditor } from './TaskEditor';
import { Status } from './Priority';
import { Link } from 'react-router-dom';
import { Banner, EmptyState, LoadingRows } from '../../components/Parts';
import { useIdentity } from '../identity/IdentityContext';
export function TaskDetailPage({ taskId }: { taskId: string }) {
  const { session } = useIdentity();
  const [editing, setEditing] = useState(false);
  const profile = useProfile();
  const task = useDetail(taskId);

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
    <button className="pp-btn" onClick={() => setEditing(true)}>Edit task and priority</button>
    <Modal title="Task details" open={editing} variant="drawer" onClose={() => setEditing(false)}>
      <TaskEditor id={taskId} close={() => setEditing(false)} />
    </Modal>
    <dl className="pp-card">
      <dt>Status</dt>
      <dd>{item.status === 'completed' ? 'Completed' : 'Open'}</dd>
      <dt>Priority</dt><dd><Status c={classification} /></dd>
      {item.due_at && <>
        <dt>Due</dt>
        <dd><time dateTime={item.due_at}>{new Date(item.due_at).toLocaleString(undefined, { timeZone: profile.data?.timezone ?? 'UTC', timeZoneName: 'short' })}</time></dd>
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
