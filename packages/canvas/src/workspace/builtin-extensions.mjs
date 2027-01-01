// @ts-check
import React, { Suspense, lazy, useEffect } from 'react';
import { useStoreSelector } from '../lib/create-store.mjs';
import {
  COMPONENT_LIBRARY_DEFAULT_WIDTH,
  COMPONENT_LIBRARY_MAX_WIDTH,
  COMPONENT_LIBRARY_MIN_WIDTH,
  COMPONENT_LIBRARY_PANE_KIND,
  COMPONENT_LIBRARY_TITLE,
} from '../component-library/component-library-model.mjs';
import { useComponentLibrary } from '../component-library/use-component-library';
import {
  REQUIREMENT_BOARD_PANE_KIND,
  REQUIREMENT_BOARD_STORAGE_PREFIX,
  REQUIREMENT_BOARD_TITLE,
} from '../requirement-board/requirement-board-model.mjs';
import { useRequirementBoard } from '../requirement-board/use-requirement-board';
import {
  RUNNER_ENTRY_ID,
  RUNNER_ENTRY_ORDER,
  RUNNER_HIDDEN_STORAGE_PREFIX,
  RUNNER_ICON,
  RUNNER_TITLE,
  discoverRunnerCapabilities,
} from '../runner/runner-model.mjs';
import { createExtensionRegistry, defineWorkspaceExtension } from './extension-descriptor.mjs';
import { WORKSPACE_COMMANDS, selectPaneCollabSlice } from './workspace-store.mjs';

const RequirementBoardPane = /** @type {import('react').ComponentType<any>} */ (
  lazy(() => import('../requirement-board/requirement-board-pane').then(m => ({ default: m.RequirementBoardPane })))
);
const ComponentLibraryPane = /** @type {import('react').ComponentType<any>} */ (
  lazy(() => import('../component-library/component-library-pane').then(m => ({ default: m.ComponentLibraryPane })))
);
const MultiDeviceRunnerOverlay = /** @type {import('react').ComponentType<any>} */ (
  lazy(() => import('../runner/runner-overlay').then(m => ({ default: m.MultiDeviceRunnerOverlay })))
);

/**
 * 订阅 workspaceStore.collabContextStore 的响应式协作上下文选择器（兼容无 collabContextStore 的旧桩对象）
 * @param {any} workspaceStore
 * @param {string} kind
 */
export function useReactivePaneCollabContext(workspaceStore, kind) {
  const collabStore = workspaceStore?.collabContextStore;
  const subscribed = useStoreSelector(
    collabStore ?? { getState: () => null, subscribe: () => () => {} },
    state => selectPaneCollabSlice(state, kind),
  );
  if (collabStore) return subscribed;
  const legacy = workspaceStore?.getPaneContext?.(kind) ?? workspaceStore?.getReqBoardContext?.() ?? null;
  return selectPaneCollabSlice({ shared: legacy, byKind: {} }, kind);
}

/** @param {{ env: any, onUpdate: (patch: { hasContent?: boolean, payload?: any }) => void }} props */
function RequirementBoardRuntime({ env, onUpdate }) {
  const reqBoard = useRequirementBoard({
    projectSlug: env.scope,
    storage: env.storage,
    isPublicReview: env.isPublicReview,
    topicHub: env.topicHub,
  });
  useEffect(() => {
    onUpdate({ hasContent: reqBoard.hasContent, payload: reqBoard });
  }, [onUpdate, reqBoard]);
  return null;
}

/** @param {{ payload: any, env: any }} props */
function ConnectedRequirementBoardExtensionPane({ payload, env }) {
  const collab = useReactivePaneCollabContext(env.workspaceStore, REQUIREMENT_BOARD_PANE_KIND);
  return React.createElement(Suspense, { fallback: null }, React.createElement(RequirementBoardPane, {
    board: payload?.board ?? null,
    metrics: payload?.metrics ?? null,
    loading: payload?.loading ?? true,
    error: payload?.error ?? '',
    projectTitle: env.projectTitle,
    isPublicReview: env.isPublicReview,
    canCollaborateAgent: Boolean(env.capabilities?.canCollaborateAgent),
    agents: collab.agents,
    targetAgent: collab.targetAgent,
    launchState: collab.launchState,
    sceneId: collab.sceneId,
    sceneTitle: collab.sceneTitle,
    storage: env.storage,
    voice: collab.voice,
    promptVoiceResult: collab.promptVoiceResult,
    selectedBot: collab.selectedBot,
    commandBus: env.commandBus,
    onSelectBot: collab.onSelectBot,
    onSelectSession: collab.onSelectSession,
    onConfirmLaunch: collab.onConfirmLaunch,
    onSubmitPrompt: collab.onSubmitPrompt,
    onLocateBoard: env.onLocateBoard,
    onOpenReference: env.onOpenReference,
    onNotify: env.showTransientStatus,
  }));
}

/** @param {{ env: any, onUpdate: (patch: { hasContent?: boolean, payload?: any }) => void }} props */
function ComponentLibraryRuntime({ env, onUpdate }) {
  const compLib = useComponentLibrary({
    projectSlug: env.scope,
    storage: env.storage,
    sessionStorage: env.sessionStorage,
    isPublicReview: env.isPublicReview,
    topicHub: env.topicHub,
  });
  useEffect(() => {
    onUpdate({ hasContent: compLib.hasContent, payload: compLib });
  }, [onUpdate, compLib]);
  return null;
}

/** @param {{ payload: any, env: any, paneActive: boolean }} props */
function ConnectedComponentLibraryExtensionPane({ payload, env, paneActive }) {
  const collab = useReactivePaneCollabContext(env.workspaceStore, COMPONENT_LIBRARY_PANE_KIND);
  return React.createElement(Suspense, { fallback: null }, React.createElement(ComponentLibraryPane, {
    paneActive,
    library: payload?.library ?? null,
    repoMounted: Boolean(payload?.repoMounted),
    allowedFrameOrigins: payload?.allowedFrameOrigins ?? [],
    recommendation: payload?.recommendation ?? null,
    loading: Boolean(payload?.loading),
    error: payload?.error ?? '',
    docState: payload?.docState ?? null,
    isPublicReview: env.isPublicReview,
    canCollaborateAgent: Boolean(env.capabilities?.canCollaborateAgent),
    agents: collab.agents,
    targetAgent: collab.targetAgent,
    launchState: collab.launchState,
    sceneId: collab.sceneId,
    sceneTitle: collab.sceneTitle,
    storage: env.storage,
    voice: collab.voice,
    promptVoiceResult: collab.promptVoiceResult,
    selectedBot: collab.selectedBot,
    commandBus: env.commandBus,
    onSelectBot: collab.onSelectBot,
    onSelectSession: collab.onSelectSession,
    onConfirmLaunch: collab.onConfirmLaunch,
    onEnsureLoaded: payload?.ensureLoaded ?? null,
    onRefresh: payload?.refresh ?? null,
    onClearRecommendation: payload?.clearRecommendation ?? null,
    onLoadComponentDoc: payload?.loadComponentDoc ?? null,
    onOpenReference: env.onOpenReference,
    onNotify: env.showTransientStatus,
  }));
}

export const requirementBoardExtension = defineWorkspaceExtension({
  id: REQUIREMENT_BOARD_PANE_KIND,
  label: REQUIREMENT_BOARD_TITLE,
  icon: 'FileText',
  order: 5,
  hiddenStorage: {
    keyPrefix: REQUIREMENT_BOARD_STORAGE_PREFIX,
    serializedValue: 'true',
  },
  leftTopSlot: {
    entryClass: 'req-board-entry',
    wrapClass: 'req-board-entry-wrap',
  },
  Runtime: RequirementBoardRuntime,
  rightPane: {
    kind: REQUIREMENT_BOARD_PANE_KIND,
    defaultWidth: 680,
    minWidth: 420,
    maxWidth: 1120,
    render: ({ payload, env }) => React.createElement(ConnectedRequirementBoardExtensionPane, { payload, env }),
  },
});

export const componentLibraryExtension = defineWorkspaceExtension({
  id: COMPONENT_LIBRARY_PANE_KIND,
  label: COMPONENT_LIBRARY_TITLE,
  icon: 'Component',
  order: 6,
  hiddenStorage: {
    keyPrefix: 'miyoo:component-library-hidden:',
    serializedValue: '1',
  },
  leftTopSlot: {
    entryClass: 'comp-lib-entry',
    wrapClass: 'comp-lib-entry-wrap',
  },
  Runtime: ComponentLibraryRuntime,
  rightPane: {
    kind: COMPONENT_LIBRARY_PANE_KIND,
    defaultWidth: COMPONENT_LIBRARY_DEFAULT_WIDTH,
    minWidth: COMPONENT_LIBRARY_MIN_WIDTH,
    maxWidth: COMPONENT_LIBRARY_MAX_WIDTH,
    render: ({ paneActive, payload, env }) => React.createElement(ConnectedComponentLibraryExtensionPane, {
      payload,
      env,
      paneActive,
    }),
  },
});

/** @param {{ open: boolean, onClose?: (() => void) | null, env: any }} props */
function ConnectedMultiDeviceRunnerOverlay({ open, onClose, env }) {
  const collab = useReactivePaneCollabContext(env.workspaceStore, RUNNER_ENTRY_ID);
  return React.createElement(
    Suspense,
    { fallback: null },
    React.createElement(MultiDeviceRunnerOverlay, {
      open,
      data: env.data,
      model: env.model,
      previews: env.previews,
      isPublicReview: env.isPublicReview,
      canCollaborateAgent: Boolean(env.capabilities?.canCollaborateAgent),
      collab,
      storage: env.storage,
      onClose: onClose ?? (() => env.commandBus?.dispatch(WORKSPACE_COMMANDS.CLOSE_OVERLAY, RUNNER_ENTRY_ID)),
    }),
  );
}

export const multiDeviceRunnerExtension = defineWorkspaceExtension({
  id: RUNNER_ENTRY_ID,
  label: RUNNER_TITLE,
  icon: RUNNER_ICON,
  order: RUNNER_ENTRY_ORDER,
  requireContentWhenLocal: true,
  hiddenStorage: {
    keyPrefix: RUNNER_HIDDEN_STORAGE_PREFIX,
    serializedValue: 'true',
  },
  leftTopSlot: {
    entryClass: 'runner-nav-entry',
    wrapClass: 'runner-nav-entry-wrap',
  },
  deriveHasContent: env => discoverRunnerCapabilities({
    data: env.data,
    model: env.model,
    isPublicReview: env.isPublicReview,
  }).hasAnyContent,
  overlay: {
    id: RUNNER_ENTRY_ID,
    placement: 'stage',
    render: ({ open, onClose, env }) => (open
      ? React.createElement(ConnectedMultiDeviceRunnerOverlay, { open, onClose, env })
      : null),
  },
});

export const BUILTIN_EXTENSIONS = Object.freeze([
  requirementBoardExtension,
  componentLibraryExtension,
  multiDeviceRunnerExtension,
]);

export const builtinExtensionRegistry = createExtensionRegistry([...BUILTIN_EXTENSIONS]);
