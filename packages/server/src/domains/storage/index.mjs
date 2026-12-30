// @ts-check
import { createProjectStateEngine } from '../../runtime-state-engine.mjs';
import { appendOpLog, closeAllLedgers, getOpLogSince, listOpLog } from '../../sqlite-ledger.mjs';
import { defineDomain } from '../service-container.mjs';

export const storageDomain = defineDomain({
  id: 'storage',
  serverServices: {
    sqliteLedgers: {
      lazy: false,
      create: () => ({ appendOpLog, getOpLogSince, listOpLog, closeAllLedgers }),
      dispose: () => {
        closeAllLedgers();
      },
    },
  },
});

export {
  appendOpLog,
  closeAllLedgers,
  createProjectStateEngine,
  getOpLogSince,
  listOpLog,
};
