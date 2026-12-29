// @ts-check
const storageKey = 'miyoo-theme';
const preferences = ['system', 'light', 'dark'];

/** @param {any} browser */
export function createThemeStore(browser) {
  const media = browser.matchMedia('(prefers-color-scheme: dark)');
  /** @type {Set<() => void>} */
  const listeners = new Set();
  let preference = 'system';
  try {
    const saved = browser.localStorage.getItem(storageKey);
    if (saved && preferences.includes(saved)) preference = saved;
  } catch {
    // 存储不可用时仍可使用系统外观。
  }

  /** @type {{ preference: string, mode: string }} */
  let snapshot;
  function apply() {
    const mode = preference === 'system' ? (media.matches ? 'dark' : 'light') : preference;
    if (snapshot?.preference === preference && snapshot.mode === mode) return;
    snapshot = { preference, mode };
    browser.document.documentElement.dataset.theme = mode;
    for (const listener of listeners) listener();
  }

  apply();
  return {
    getSnapshot: () => snapshot,
    /** @param {() => void} listener */
    subscribe(listener) {
      if (!listeners.size) media.addEventListener('change', apply);
      listeners.add(listener);
      apply();
      return () => {
        listeners.delete(listener);
        if (!listeners.size) media.removeEventListener('change', apply);
      };
    },
    /** @param {string} next */
    setPreference(next) {
      if (!preferences.includes(next)) return;
      preference = next;
      try {
        browser.localStorage.setItem(storageKey, preference);
      } catch {
        // 仍然在当前会话应用选择。
      }
      apply();
    },
    cycle() {
      this.setPreference(preferences[(preferences.indexOf(preference) + 1) % preferences.length]);
    },
  };
}

export const themeStore = typeof window === 'undefined' ? null : createThemeStore(window);
