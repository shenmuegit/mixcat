export function readTheme(): 'light' | 'dark' | 'violet' {
  const applied = typeof document === 'undefined' ? undefined : document.documentElement.dataset.theme;
  if (applied === 'light' || applied === 'dark' || applied === 'violet') return applied;
  try { const saved = localStorage.getItem('mixcat.theme'); return saved === 'dark' || saved === 'violet' ? saved : 'light'; }
  catch { return 'light'; }
}

let themeFrame = 0;

export function applyTheme(theme: 'light' | 'dark' | 'violet') {
  const root = document.documentElement;
  if (root.dataset.theme !== theme) {
    root.dataset.applyingTheme = '';
    root.dataset.theme = theme;
    cancelAnimationFrame(themeFrame);
    // Paint the new palette before restoring transitions for ordinary navigation.
    themeFrame = requestAnimationFrame(() => {
      themeFrame = requestAnimationFrame(() => { delete root.dataset.applyingTheme; });
    });
  }
  return window.mixcat?.setTheme?.(theme) ?? Promise.resolve();
}
