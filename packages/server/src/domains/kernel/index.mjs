// @ts-check
import { cleanRecentProjects, isBuiltinExampleProject } from '../../control.mjs';
import { createProjectIconResolver } from '../../project-icon.mjs';
import { DEFAULT_SERVER_PORT, miyooHome, resolveProjectLocation } from '../../project-location.mjs';
import { ensureSafeProcessCwd, isMainEntry, safeEqualText } from '../../runtime-utils.mjs';
import { createProjectRequestHandler } from '../../server-project-routes.mjs';
import { acquireLock, createProjectRegistryManager } from '../../server-registry.mjs';
import { RUNTIME_VERSION } from '../../version.mjs';
import { defineDomain } from '../service-container.mjs';
import {
  createCanvasShellRenderer,
  createServerControlRouteHandler,
  sendHttpResponse,
  sendJsonResponse,
  STATIC_MIME_TYPES,
} from './server-control-routes.mjs';
import { createServerProxyDispatcher } from './server-proxy-dispatch.mjs';
import { createSubprocessSupervisor } from './subprocess-supervisor.mjs';

export const kernelDomain = defineDomain({
  id: 'kernel',
  serverServices: {
    projectIconResolver: {
      create: ctx => ctx.options?.projectIconResolver ?? createProjectIconResolver(ctx.options?.projectIconOptions),
    },
    subprocessSupervisor: {
      create: ctx => ctx.options?.subprocessSupervisor ?? createSubprocessSupervisor(),
      onProjectUnload: (sup, meta) => sup?.unloadProject?.(meta),
      dispose: sup => sup?.dispose?.(),
    },
  },
});

export {
  acquireLock,
  cleanRecentProjects,
  createCanvasShellRenderer,
  createProjectRegistryManager,
  createProjectRequestHandler,
  createServerControlRouteHandler,
  createServerProxyDispatcher,
  createSubprocessSupervisor,
  DEFAULT_SERVER_PORT,
  ensureSafeProcessCwd,
  isBuiltinExampleProject,
  isMainEntry,
  miyooHome,
  resolveProjectLocation,
  RUNTIME_VERSION,
  safeEqualText,
  sendHttpResponse,
  sendJsonResponse,
  STATIC_MIME_TYPES,
};
