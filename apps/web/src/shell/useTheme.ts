import { useCallback, useState } from 'react';
import { THEME_STORAGE_KEY, parseTheme, themeAttribute, type ThemePreference } from './routes';

function read(): ThemePreference {
  try {
    return parseTheme(window.localStorage.getItem(THEME_STORAGE_KEY));
  } catch {
    return 'system';
  }
}

export function applyTheme(pref: ThemePreference): void {
  const attr = themeAttribute(pref);
  if (attr) document.documentElement.setAttribute('data-theme', attr);
  else document.documentElement.removeAttribute('data-theme');
}

export function useTheme(): [ThemePreference, (next: ThemePreference) => void] {
  const [pref, setPref] = useState<ThemePreference>(read);
  const update = useCallback((next: ThemePreference) => {
    setPref(next);
    applyTheme(next);
    try {
      if (next === 'system') window.localStorage.removeItem(THEME_STORAGE_KEY);
      else window.localStorage.setItem(THEME_STORAGE_KEY, next);
    } catch {
      /* storage can be unavailable; the choice still applies for this visit */
    }
  }, []);
  return [pref, update];
}
