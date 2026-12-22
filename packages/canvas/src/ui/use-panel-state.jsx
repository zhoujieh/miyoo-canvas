import { useState } from 'react';
import { createPanelState } from './panel-state.mjs';
import { getSafeStorage } from '../canvas/shared-utils.mjs';

export function usePanelState(key, defaults) {
  const [store] = useState(() => createPanelState(getSafeStorage('local'), key, defaults));
  const [value, setValue] = useState(store.initial);
  return [value, next => setValue(store.save(next))];
}
