import type { IconName } from '../shell/routes';

const PATHS: Record<IconName | 'plus' | 'close' | 'search' | 'menu', string> = {
  today: 'M4 5h16v15H4zM8 3v4M16 3v4M4 10h16',
  tasks: 'M9 6h11M9 12h11M9 18h11M4 6l1 1 2-2M4 12l1 1 2-2M4 18l1 1 2-2',
  matrix: 'M4 4h7v7H4zM13 4h7v7h-7zM4 13h7v7H4zM13 13h7v7h-7z',
  schedule: 'M12 4a8 8 0 1 0 0 16 8 8 0 0 0 0-16zM12 8v4l3 2',
  list: 'M4 7h16M4 12h16M4 17h10',
  templates: 'M5 4h14v16H5zM9 9h6M9 13h6',
  settings: 'M12 9a3 3 0 1 0 0 6 3 3 0 0 0 0-6zM12 3v3M12 18v3M3 12h3M18 12h3',
  help: 'M12 4a8 8 0 1 0 0 16 8 8 0 0 0 0-16zM9.5 9.5a2.5 2.5 0 1 1 3.5 2.3c-.7.4-1 .9-1 1.7M12 17v.5',
  wallet: 'M4 7h16v12H4zM4 7l2-3h12l2 3M15 13h3',
  org: 'M4 20V8l8-4 8 4v12M9 20v-6h6v6',
  lock: 'M6 11h12v9H6zM8 11V8a4 4 0 0 1 8 0v3',
  billing: 'M3 6h18v12H3zM3 10h18',
  mic: 'M9 3h6v11H9zM5 11a7 7 0 0 0 14 0M12 18v3',
  spark: 'M12 3v5M12 16v5M3 12h5M16 12h5',
  plus: 'M12 5v14M5 12h14',
  close: 'M6 6l12 12M18 6L6 18',
  search: 'M11 5a6 6 0 1 0 0 12 6 6 0 0 0 0-12zM16 16l4 4',
  menu: 'M4 7h16M4 12h16M4 17h16',
};

export function Icon({ name }: { name: keyof typeof PATHS }) {
  return (
    <svg width="20" height="20" viewBox="0 0 24 24" aria-hidden="true" focusable="false" className="sh-icon">
      <path d={PATHS[name]} />
    </svg>
  );
}

export function BrandMark() {
  return (
    <svg width="24" height="24" viewBox="0 0 48 48" aria-hidden="true" focusable="false">
      <rect width="48" height="48" rx="11" fill="var(--pp-primary)" />
      <path d="M13 25.5 21 33.5 35.5 15.5" fill="none" stroke="var(--pp-primary-on-fill)" strokeWidth="5" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}
