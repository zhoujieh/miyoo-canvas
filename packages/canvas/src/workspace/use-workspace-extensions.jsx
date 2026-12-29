// @ts-check
import React, { useCallback, useMemo } from 'react';
import { DOCS_BROWSER_PANE_KIND } from '../docs-browser/docs-browser-model.mjs';
import { registerDocsBrowserExtension, resolveAddablePaneItems } from '../docs-browser/register-docs-browser';
import { useComponentLibraryWorkspace } from '../component-library/use-component-library-workspace';
import {
  REQUIREMENT_BOARD_MENU_ITEM,
  RequirementBoardPaneContainer,
  createRequirementBoardPaneDefinition,
  createRequirementBoardSlotEntry,
} from '../requirement-board/register-requirement-board';
import { REQUIREMENT_BOARD_PANE_KIND, safeReferenceUrl } from '../requirement-board/requirement-board-model.mjs';
import { useRequirementBoard } from '../requirement-board/use-requirement-board';
import { createLeftTopSlotRegistry } from './workspace-registry.mjs';
import { createBuiltinRightPaneRegistry } from './workspace-shell';
import { WORKSPACE_COMMANDS } from './workspace-store.mjs';

/** @param {any} props */
function ConnectedRequirementBoardPane({ workspaceStore, commandBus, reqBoard, projectTitle, isPublicReview, canCollaborateAgent, canUseDocsBrowser, storage, showTransientStatus, onLocateBoard, onOpenReference }) {
  const ctx = workspaceStore.getPaneContext?.(REQUIREMENT_BOARD_PANE_KIND) ?? workspaceStore.getReqBoardContext?.() ?? null;
  return (
    <RequirementBoardPaneContainer
      board={reqBoard.board} metrics={reqBoard.metrics} loading={reqBoard.loading} saving={reqBoard.saving} error={reqBoard.error}
      projectTitle={projectTitle} isPublicReview={isPublicReview} canCollaborateAgent={canCollaborateAgent} canUseDocsBrowser={canUseDocsBrowser}
      agents={ctx?.agents ?? []} targetAgent={ctx?.targetAgent ?? null} launchState={ctx?.launchState ?? null}
      sceneId={ctx?.current?.id ?? null} sceneTitle={ctx?.current?.title ?? ''} storage={storage}
      voice={ctx?.voice ?? null} promptVoiceResult={ctx?.promptVoiceResult ?? null} selectedBot={ctx?.selectedBot}
      commandBus={commandBus} onSelectBot={ctx?.onSelectBot} onSelectSession={ctx?.onSelectSession} onConfirmLaunch={ctx?.onConfirmLaunch}
      onSubmitPrompt={ctx?.onSubmitPrompt} onSaveBoard={reqBoard.saveBoard} onLocateBoard={onLocateBoard} onOpenReference={onOpenReference} onNotify={showTransientStatus}
    />
  );
}

/** @param {any} params */
function buildExtensionLeftTopSlots({ leftTopSlots, activeTabKind, isPublicReview, reqBoard, compLibWs, commandBus }) {
  const registry = createLeftTopSlotRegistry(leftTopSlots?.entries?.() ?? []);
  const reqEntry = createRequirementBoardSlotEntry({
    isPublicReview, hidden: reqBoard.hidden, hasContent: reqBoard.hasContent, active: activeTabKind === REQUIREMENT_BOARD_PANE_KIND,
    onOpen: () => commandBus?.dispatch(WORKSPACE_COMMANDS.OPEN_RIGHT_TAB, { kind: REQUIREMENT_BOARD_PANE_KIND }),
    onHide: () => { reqBoard.setHidden(true); commandBus?.dispatch(WORKSPACE_COMMANDS.CLOSE_RIGHT_TABS_BY_KIND, REQUIREMENT_BOARD_PANE_KIND); },
  });
  if (reqEntry && !registry.entries().some(item => item.id === reqEntry.id)) registry.register(reqEntry);
  const compEntry = compLibWs.createSlotEntry(activeTabKind);
  if (compEntry && !registry.entries().some(item => item.id === compEntry.id)) registry.register(compEntry);
  return registry;
}

/** @param {any} params */
function buildExtensionAddableItems({ newMenu, rightPaneRegistry, canUseDocsBrowser, isPublicReview, reqBoardHidden, setReqBoardHidden, commandBus, compLibRestoreItem }) {
  const base = resolveAddablePaneItems({ newMenu, rightPaneRegistry, canUseDocsBrowser });
  /** @type {any[]} */
  const restores = [];
  if (!isPublicReview && reqBoardHidden && !base.some(item => item.id === REQUIREMENT_BOARD_PANE_KIND)) {
    restores.push({ ...REQUIREMENT_BOARD_MENU_ITEM, onSelect: () => { setReqBoardHidden(false); commandBus?.dispatch(WORKSPACE_COMMANDS.OPEN_RIGHT_TAB, { kind: REQUIREMENT_BOARD_PANE_KIND }); } });
  }
  if (compLibRestoreItem && !base.some(item => item.id === compLibRestoreItem.id)) restores.push(compLibRestoreItem);
  return restores.length > 0 ? [...restores, ...base] : base;
}

/**
 * 统一装配工作台三个对等右栏扩展（RequirementBoard / ComponentLibrary / DocsBrowser）。
 * @param {any} params
 */
export function useWorkspaceExtensions({
  rightPanes, leftTopSlots, newMenu, capabilities, isPublicReview, data, storage, sessionStorage = null,
  requirementBoardEventKey = 0, componentLibraryEventKey = 0, componentLibraryRecommendation = null,
  showTransientStatus, projectTitle, workspaceStore, commandBus,
}) {
  const reqBoard = useRequirementBoard({ projectSlug: data.scope, storage, eventKey: requirementBoardEventKey, isPublicReview });
  const handleLocateBoard = useCallback((/** @type {string | null} */ sceneId, /** @type {string | null} */ boardId) => {
    commandBus?.dispatch(WORKSPACE_COMMANDS.LOCATE_REQUIREMENT_BOARD, { sceneId, boardId });
  }, [commandBus]);
  const handleOpenReference = useCallback((/** @type {string} */ rawUrl, /** @type {string | undefined} */ refTitle) => {
    const safeUrl = safeReferenceUrl(rawUrl);
    if (!safeUrl) { showTransientStatus?.('仅支持打开 http/https 链接'); return; }
    if (capabilities.canUseDocsBrowser) {
      commandBus?.dispatch(WORKSPACE_COMMANDS.OPEN_RIGHT_TAB, { kind: DOCS_BROWSER_PANE_KIND, options: { initialUrl: safeUrl, title: refTitle || undefined } });
      return;
    }
    if (typeof window !== 'undefined') window.open(safeUrl, '_blank', 'noopener,noreferrer');
  }, [capabilities.canUseDocsBrowser, commandBus, showTransientStatus]);

  const compLibWs = useComponentLibraryWorkspace({
    capabilities, isPublicReview, data, storage, sessionStorage,
    eventKey: componentLibraryEventKey, recommendationEvent: componentLibraryRecommendation,
    showTransientStatus, workspaceStore, commandBus, onOpenReference: handleOpenReference,
  });
  const reqPropsRef = useMemo(() => ({ current: /** @type {any} */ (null) }), []);
  reqPropsRef.current = {
    reqBoard, projectTitle, isPublicReview, canCollaborateAgent: capabilities.canCollaborateAgent,
    canUseDocsBrowser: capabilities.canUseDocsBrowser, storage, showTransientStatus,
    onLocateBoard: handleLocateBoard, onOpenReference: handleOpenReference,
  };
  const rightPaneRegistry = useMemo(() => {
    const registry = createBuiltinRightPaneRegistry(rightPanes);
    registerDocsBrowserExtension({
      rightPanes: registry, enabled: capabilities.canUseDocsBrowser, projectSlug: data.scope, storage,
      onRenameTab: (/** @type {string} */ id, /** @type {string} */ nextTitle) => commandBus?.dispatch(WORKSPACE_COMMANDS.RENAME_RIGHT_TAB, { tabId: id, title: nextTitle }),
      onNotify: showTransientStatus,
    });
    registry.register(createRequirementBoardPaneDefinition({
      renderPane: () => <ConnectedRequirementBoardPane workspaceStore={workspaceStore} commandBus={commandBus} {...reqPropsRef.current} />,
    }));
    registry.register(compLibWs.paneDefinition);
    return registry;
  }, [rightPanes, capabilities.canUseDocsBrowser, data.scope, storage, showTransientStatus, commandBus, workspaceStore, reqPropsRef, compLibWs.paneDefinition]);

  const resolveLeftTopSlots = (/** @type {string | undefined} */ activeTabKind) => buildExtensionLeftTopSlots({
    leftTopSlots, activeTabKind, isPublicReview, reqBoard, compLibWs, commandBus,
  });
  const { hidden: reqBoardHidden, setHidden: setReqBoardHidden } = reqBoard;
  const compLibRestoreItem = compLibWs.restoreMenuItem;
  const addablePaneItems = useMemo(() => buildExtensionAddableItems({
    newMenu, rightPaneRegistry, canUseDocsBrowser: capabilities.canUseDocsBrowser,
    isPublicReview, reqBoardHidden, setReqBoardHidden, commandBus, compLibRestoreItem,
  }), [newMenu, rightPaneRegistry, capabilities.canUseDocsBrowser, isPublicReview, reqBoardHidden, setReqBoardHidden, commandBus, compLibRestoreItem]);

  return { reqBoard, compLib: compLibWs.compLib, rightPaneRegistry, resolveLeftTopSlots, addablePaneItems };
}
