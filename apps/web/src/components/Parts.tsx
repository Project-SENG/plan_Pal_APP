import type { ReactNode } from 'react';

export function Banner({ kind, children, action }: { kind: 'info' | 'warn' | 'err' | 'ok'; children: ReactNode; action?: ReactNode }) {
  const label = { info: 'Note', warn: 'Warning', err: 'Error', ok: 'Done' }[kind];
  return (
    <div className={`sh-banner sh-banner--${kind}`} role={kind === 'err' ? 'alert' : 'status'}>
      <strong>{label}:</strong> <span>{children}</span>
      {action && <span className="sh-banner-act">{action}</span>}
    </div>
  );
}

export function EmptyState({ title, text, children }: { title: string; text: string; children?: ReactNode }) {
  return (
    <section className="sh-empty" aria-label={title}>
      <h2>{title}</h2>
      <p>{text}</p>
      {children && <div className="sh-actions">{children}</div>}
    </section>
  );
}

export function LoadingRows() {
  return (
    <div className="sh-rows" aria-busy="true" aria-label="Loading">
      {[0, 1, 2, 3].map((i) => (
        <div className="sh-skel-row" key={i}>
          <span className="sh-skel" style={{ width: '60%' }} />
          <span className="sh-skel" style={{ width: '30%' }} />
        </div>
      ))}
    </div>
  );
}
