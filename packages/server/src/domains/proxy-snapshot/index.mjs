// @ts-check
import { createSharedBrowserRenderer } from '../../board-snapshots.mjs';
import { createFrameContexts } from '../../frame-context.mjs';
import { defineDomain } from '../service-container.mjs';

export const proxySnapshotDomain = defineDomain({
  id: 'proxy-snapshot',
  serverServices: {
    frames: {
      create: ctx => ctx.injectedServices?.frames ?? createFrameContexts(),
      dispose: frames => {
        frames?.close?.();
      },
    },
    sharedSnapshotRenderer: {
      create: ctx => ctx.options?.sharedSnapshotRenderer ?? createSharedBrowserRenderer({
        subprocessSupervisor: ctx.container?.has?.('subprocessSupervisor') ? ctx.get('subprocessSupervisor') : null,
        ...ctx.options?.sharedSnapshotRendererOptions,
      }),
      dispose: renderer => renderer?.close?.(),
    },
  },
});
