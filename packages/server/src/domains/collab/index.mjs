// @ts-check
import { createAgentCapabilitiesService } from '../../agent-capabilities.mjs';
import { createComponentLibraryRecommendations } from '../../component-library-api.mjs';
import { defineDomain } from '../service-container.mjs';
import { createBoardCountCache } from './board-count-cache.mjs';

export const collabDomain = defineDomain({
  id: 'collab',
  serverServices: {
    boardCountCache: {
      create: () => createBoardCountCache(),
      onProjectUnload: (cache, meta) => {
        cache.evictProject(meta?.projectDir);
      },
      dispose: cache => {
        cache.clear();
      },
    },
    agentCapabilities: {
      create: () => createAgentCapabilitiesService(),
    },
  },
  projectServices: {
    collabProjectState: {
      create: ctx => ({
        componentRecommendations: createComponentLibraryRecommendations(),
        capabilitiesService: ctx.get('agentCapabilities'),
      }),
      onProjectUnload: state => {
        state.componentRecommendations = null;
      },
    },
  },
});
