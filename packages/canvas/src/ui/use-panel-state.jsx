// @ts-check
import { useState } from 'react';
import { createPanelState } from './panel-state.mjs';
import { getSafeStorage } from '../canvas/shared-utils.mjs';

export function usePanelState(/** @type {any} */ key, /** @type {any} */ defaults) {
  const [store] = useState(() => createPanelState(getSafeStorage('local'), key, defaults));
  const [value, setValue] = useState(store.initial);
  return [value, (/** @type {any} */ next) => setValue(store.save(next))];
}
