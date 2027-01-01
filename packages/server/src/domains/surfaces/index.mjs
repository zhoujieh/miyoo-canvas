// @ts-check
import { createMiniappRuntimeManager } from '../../miniapp-runtime.mjs';
import { createMockHitTracker, createTrafficRecorder } from '../../mock-engine.mjs';
import { createMockGateway } from '../../mock-gateway.mjs';
import { createNativeLiveSessionManager } from '../../native-live-session.mjs';
import { createNativeSurfaceRegistry } from '../../native-surfaces.mjs';
import { defineDomain } from '../service-container.mjs';
import { createSimulatorStatusCache } from './surfaces-simulators-live.mjs';

export const surfacesDomain = defineDomain({
  id: 'surfaces',
  serverServices: {
    nativeLive: {
      create: ctx => (ctx.network?.isPublicReview
        ? null
        : createNativeLiveSessionManager({
            subprocessSupervisor: ctx.container?.has?.('subprocessSupervisor') ? ctx.get('subprocessSupervisor') : null,
          })),
      dispose: svc => {
        svc?.dispose?.();
      },
    },
    miniappRuntime: {
      create: ctx => (ctx.network?.isPublicReview
        ? null
        : createMiniappRuntimeManager({
            miyooHomeDir: ctx.capturedMiyooHome,
            subprocessSupervisor: ctx.container?.has?.('subprocessSupervisor') ? ctx.get('subprocessSupervisor') : null,
            ...ctx.options?.miniappRuntimeOptions,
          })),
      onProjectUnload: (svc, meta) => svc?.stopForProject?.(meta?.projectDir),
      dispose: svc => svc?.dispose?.(),
    },
    simulatorStatusCache: {
      create: () => createSimulatorStatusCache(),
      dispose: cache => {
        cache.clear();
      },
    },
  },
  projectServices: {
    surfaceProjectState: {
      create: ctx => {
        const hitTracker = createMockHitTracker();
        const trafficRecorder = createTrafficRecorder();
        return {
          nativeSurfaces: createNativeSurfaceRegistry(),
          mockGateway: createMockGateway({ hitTracker, trafficRecorder }),
          hitTracker,
          trafficRecorder,
          simulatorStatusCache: ctx.get('simulatorStatusCache'),
        };
      },
      onProjectUnload: state => {
        state.nativeSurfaces?.clear?.();
        state.hitTracker?.clear?.();
        state.trafficRecorder?.clear?.();
      },
      dispose: state => {
        state.nativeSurfaces?.clear?.();
        state.hitTracker?.clear?.();
        state.trafficRecorder?.clear?.();
      },
    },
  },
});
