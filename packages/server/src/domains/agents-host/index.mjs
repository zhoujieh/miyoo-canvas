// @ts-check
import { createOrcaHostAdapter } from '../../host-wakeup.mjs';
import { createOrcaDirectManager } from '../../orca-direct.mjs';
import { defineDomain } from '../service-container.mjs';

export const agentsHostDomain = defineDomain({
  id: 'agents-host',
  serverServices: {
    hostAdapter: {
      create: ctx => {
        if (ctx.injectedServices?.hostAdapter !== undefined) return ctx.injectedServices.hostAdapter;
        if (ctx.options?.hostAdapter !== undefined) return ctx.options.hostAdapter;
        return ctx.network?.isPublicReview ? null : createOrcaHostAdapter();
      },
    },
    directManager: {
      create: ctx => {
        if (ctx.injectedServices?.directManager !== undefined) return ctx.injectedServices.directManager;
        if (ctx.options?.directManager !== undefined) return ctx.options.directManager;
        return ctx.network?.isPublicReview ? { close() {} } : createOrcaDirectManager();
      },
      dispose: mgr => {
        mgr?.close?.();
      },
    },
  },
});
