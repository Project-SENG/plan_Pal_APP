export const draftPrefix = 'task-draft:';

export function clearTaskDrafts() {
  try {
    for (let i = sessionStorage.length - 1; i >= 0; i--) {
      const key = sessionStorage.key(i);
      if (key?.startsWith(draftPrefix)) sessionStorage.removeItem(key);
    }
  } catch { /* Storage may be unavailable. Sign-out must still complete. */ }
}
