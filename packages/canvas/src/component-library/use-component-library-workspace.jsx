// @ts-check
import React, { useMemo } from 'react';
import { useReactivePaneCollabContext } from '../workspace/builtin-extensions.mjs';
import { WORKSPACE_COMMANDS } from '../workspace/workspace-store.mjs';
import {
  COMPONENT_LIBRARY_MENU_ITEM,
  ComponentLibraryPaneContainer,
  createComponentLibraryPaneDefinition,
  createComponentLibrarySlotEntry,
} from './register-component-library';
import { COMPONENT_LIBRARY_PANE_KIND } from './component-library-model.mjs';
import { useComponentLibrary } from './use-component-library';

/** @param {any} props */
function ConnectedComponentLibraryPane({
  workspaceStore,
  commandBus,
  compLib,
  isPublicReview,
  canCollaborateAgent,
  storage,
  showTransientStatus,
  onOpenReference,
  paneActive = true,
}) {
  const ctx = useReactivePaneCollabContext(workspaceStore, COMPONENT_LIBRARY_PANE_KIND);
  return (
    <ComponentLibraryPaneContainer
      paneActive={paneActive}
      library={compLib.library}
      repoMounted={compLib.repoMounted}
      allowedFrameOrigins={compLib.allowedFrameOrigins}
      recommendation={compLib.recommendation}
      loading={compLib.loading}
      error={compLib.error}
      docState={compLib.docState}
      isPublicReview={isPublicReview}
      canCollaborateAgent={canCollaborateAgent}
      agents={ctx.agents}
      targetAgent={ctx.targetAgent}
      launchState={ctx.launchState}
      sceneId={ctx.sceneId}
      sceneTitle={ctx.sceneTitle}
      storage={storage}
      voice={ctx.voice}
      promptVoiceResult={ctx.promptVoiceResult}
      selectedBot={ctx.selectedBot}
      commandBus={commandBus}
      onSelectBot={ctx.onSelectBot}
      onSelectSession={ctx.onSelectSession}
      onConfirmLaunch={ctx.onConfirmLaunch}
      onEnsureLoaded={compLib.ensureLoaded}
      onRefresh={compLib.refresh}
      onClearRecommendation={compLib.clearRecommendation}
      onLoadComponentDoc={compLib.loadComponentDoc}
      onOpenReference={onOpenReference}
      onNotify={showTransientStatus}
    />
  );
}

/**
 * 组件库工作台扩展薄连接层（生成面板定义、左栏入口槽与隐藏后恢复菜单项）。
 * @param {any} params
 */
export function useComponentLibraryWorkspace({
  capabilities,
  isPublicReview,
  data,
  storage,
  sessionStorage,
  eventKey = 0,
  recommendationEvent = null,
  showTransientStatus,
  workspaceStore,
  commandBus,
  onOpenReference,
}) {
  const compLib = useComponentLibrary({
    projectSlug: data.scope,
    storage,
    sessionStorage,
    eventKey,
    recommendationEvent,
    isPublicReview,
  });

  const propsRef = useMemo(() => ({ current: /** @type {any} */ (null) }), []);
  propsRef.current = {
    compLib,
    isPublicReview,
    canCollaborateAgent: capabilities.canCollaborateAgent,
    storage,
    showTransientStatus,
    onOpenReference,
  };

  const paneDefinition = useMemo(() => createComponentLibraryPaneDefinition({
    renderPane: ({ paneActive = true }) => (
      <ConnectedComponentLibraryPane
        workspaceStore={workspaceStore}
        commandBus={commandBus}
        paneActive={paneActive}
        {...propsRef.current}
      />
    ),
  }), [workspaceStore, commandBus, propsRef]);

  const createSlotEntry = (/** @type {string | undefined} */ activeTabKind) => createComponentLibrarySlotEntry({
    isPublicReview,
    hidden: compLib.hidden,
    hasContent: compLib.hasContent,
    active: activeTabKind === COMPONENT_LIBRARY_PANE_KIND,
    onOpen: () => {
      commandBus?.dispatch(WORKSPACE_COMMANDS.OPEN_RIGHT_TAB, { kind: COMPONENT_LIBRARY_PANE_KIND });
    },
    onHide: () => {
      compLib.setHidden(true);
      commandBus?.dispatch(WORKSPACE_COMMANDS.CLOSE_RIGHT_TABS_BY_KIND, COMPONENT_LIBRARY_PANE_KIND);
    },
  });

  const { hidden, setHidden } = compLib;
  const restoreMenuItem = useMemo(() => (
    !isPublicReview && hidden
      ? {
          ...COMPONENT_LIBRARY_MENU_ITEM,
          onSelect: () => {
            setHidden(false);
            commandBus?.dispatch(WORKSPACE_COMMANDS.OPEN_RIGHT_TAB, { kind: COMPONENT_LIBRARY_PANE_KIND });
          },
        }
      : null
  ), [isPublicReview, hidden, setHidden, commandBus]);

  return { compLib, paneDefinition, createSlotEntry, restoreMenuItem };
}
