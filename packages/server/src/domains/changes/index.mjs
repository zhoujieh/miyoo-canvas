// @ts-check
import {
  handleChangesRequest,
  reconcileInterruptedBatches,
  resumePendingDirectWaits,
} from '../../changes.mjs';
import { defineDomain } from '../service-container.mjs';

export const changesDomain = defineDomain({
  id: 'changes',
  serverServices: {
    changesService: {
      create: () => ({
        handleChangesRequest,
        reconcileInterruptedBatches,
        resumePendingDirectWaits,
      }),
    },
  },
});
