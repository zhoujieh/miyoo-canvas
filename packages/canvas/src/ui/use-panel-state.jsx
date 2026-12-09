import { useState } from 'react';
import { createPanelState } from './panel-state.mjs';

export function usePanelState(key, defaults) {
  const [store] = useState(() => {
    let storage;
    try { storage = window.localStorage; } catch { /* 可在会话内继续使用。 */ }
    return createPanelState(storage, key, defaults);
  });
  const [value, setValue] = useState(store.initial);
  return [value, next => setValue(store.save(next))];
}
