import { createContext, useContext } from 'react';

export interface ShellApi {
  openAddTask: () => void;
  notify: (message: string, tone?: 'success' | 'warning' | 'error') => void;
}

export const ShellContext = createContext<ShellApi | null>(null);

export function useShell(): ShellApi {
  const value = useContext(ShellContext);
  if (!value) throw new Error('useShell must be used inside <AppShell>.');
  return value;
}
