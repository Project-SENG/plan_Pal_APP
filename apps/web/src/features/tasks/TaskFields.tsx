import { useId } from 'react';

export type Values = Record<string, string>;
type Props = { values: Values; errors?: Values; change?: (name: string, value: string) => void };

export function TaskFields({ values, errors = {}, change }: Props) {
  const id = useId();
  function props(name: string) {
    const value = values[name] ?? '';
    return { className: 'pp-input', name,
      ...(change ? { value, onChange: (e: { target: { value: string } }) => change(name, e.target.value) } : { defaultValue: value }),
      'aria-invalid': errors[name] ? true : undefined,
      'aria-describedby': errors[name] ? id + name : undefined };
  }
  const error = (name: string) => errors[name] && <span role="alert" className="pp-error-text" id={id + name}>{errors[name]}</span>;
  return <>
    <label>Title<input {...props('title')} data-autofocus={change ? true : undefined} required maxLength={120} />{error('title')}</label>
    <label>Notes<textarea {...props('notes')} rows={2} maxLength={2000} />{error('notes')}</label>
    <div className="cmd-pair">
      <label>Duration (minutes)<input {...props('duration')} type="number" min={15} max={480} />{error('duration')}</label>
      <label>Deadline<input {...props('deadline')} type="datetime-local" />{error('deadline')}</label>
    </div>
  </>;
}
