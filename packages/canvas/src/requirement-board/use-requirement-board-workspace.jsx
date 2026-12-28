// @ts-check
import React, { useCallback, useMemo } from 'react';
import { DOCS_BROWSER_PANE_KIND } from '../docs-browser/docs-browser-model.mjs';
import { registerDocsBrowserExtension, resolveAddablePaneItems } from '../docs-browser/register-docs-browser';
import { useStoreSelector } from '../lib/create-store.mjs';
import { createLeftTopSlotRegistry } from '../workspace/workspace-registry.mjs';
import { createBuiltinRightPaneRegistry } from '../workspace/workspace-shell';
import { WORKSPACE_COMMANDS } from '../workspace/workspace-store.mjs';
import {
  REQUIREMENT_BOARD_MENU_ITEM,
  RequirementBoardPaneContainer,
  createRequirementBoardPaneDefinition,
  createRequirementBoardSlotEntry,
} from './register-requirement-board';
import { REQUIREMENT_BOARD_PANE_KIND, safeReferenceUrl } from './requirement-board-model.mjs';
import { useRequirementBoard } from './use-requirement-board';

/**
 * @param {{
 *   workspaceStore: import('../lib/create-store.mjs').ExternalStore<import('../workspace/workspace-store.mjs').WorkspaceStoreState>,
 *   reqBoard: any,
 *   projectTitle: string,
 *   isPublicReview: boolean,
 *   canCollaborateAgent: boolean,
 *   canUseDocsBrowser: boolean,
 *   storage: Storage | null | undefined,
 *   showTransientStatus: (msg: any, durationMs?: number) => void,
 *   onLocateBoard: (sceneId: string | null, boardId: string | null) => void,
 *   onOpenReference: (rawUrl: string, refTitle?: string) => void,
 * }} props
 */
function ConnectedRequirementBoardPane({
  workspaceStore,
  reqBoard,
  projectTitle,
  isPublicReview,
  canCollaborateAgent,
  canUseDocsBrowser,
  storage,
  showTransientStatus,
  onLocateBoard,
  onOpenReference,
}) {
  const ctx = useStoreSelector(workspaceStore, state => state.reqBoardContext);
  return (
    <RequirementBoardPaneContainer
      board={reqBoard.board}
      metrics={reqBoard.metrics}
      loading={reqBoard.loading}
      saving={reqBoard.saving}
      error={reqBoard.error}
      projectTitle={projectTitle}
      isPublicReview={isPublicReview}
      canCollaborateAgent={canCollaborateAgent}
      canUseDocsBrowser={canUseDocsBrowser}
      agents={ctx?.agents ?? []}
      targetAgent={ctx?.targetAgent ?? null}
      launchState={ctx?.launchState ?? null}
      sceneId={ctx?.current?.id ?? null}
      sceneTitle={ctx?.current?.title ?? ''}
      storage={storage}
      voice={ctx?.voice ?? null}
      promptVoiceResult={ctx?.promptVoiceResult ?? null}
      selectedBot={ctx?.selectedBot}
      onSelectBot={ctx?.onSelectBot}
      onSelectSession={ctx?.onSelectSession}
      onConfirmLaunch={ctx?.onConfirmLaunch}
      onSubmitPrompt={ctx?.onSubmitPrompt}
      onSaveBoard={reqBoard.saveBoard}
      onLocateBoard={onLocateBoard}
      onOpenReference={onOpenReference}
      onNotify={showTransientStatus}
    />
  );
}

/**
 * 封装需求看板与工作台布局壳（右栏面板注册表、LeftTopSlot、+ 新建恢复入口、定位画板、资料外链与 Agent 发送）的薄连接层。
 * @param {{
 *   rightPanes: any,
 *   leftTopSlots: any,
 *   newMenu: any,
 *   capabilities: any,
 *   isPublicReview: boolean,
 *   data: any,
 *   storage: Storage | null | undefined,
 *   eventKey: number,
 *   showTransientStatus: (msg: any, durationMs?: number) => void,
 *   projectTitle: string,
 *   workspaceStore: import('../lib/create-store.mjs').ExternalStore<import('../workspace/workspace-store.mjs').WorkspaceStoreState>,
 *   commandBus: import('../lib/command-bus.mjs').CommandBus,
 * }} params
 */
export function useRequirementBoardWorkspace({
  rightPanes,
  leftTopSlots,
  newMenu,
  capabilities,
  isPublicReview,
  data,
  storage,
  eventKey,
  showTransientStatus,
  projectTitle,
  workspaceStore,
  commandBus,
}) {
  const reqBoard = useRequirementBoard({
    projectSlug: data.scope,
    storage,
    eventKey,
    isPublicReview,
  });

  const handleLocateBoard = useCallback((/** @type {string | null} */ sceneId, /** @type {string | null} */ boardId) => {
    commandBus?.dispatch(WORKSPACE_COMMANDS.LOCATE_REQUIREMENT_BOARD, { sceneId, boardId });
  }, [commandBus]);

  const handleOpenReference = useCallback((/** @type {string} */ rawUrl, /** @type {string | undefined} */ refTitle) => {
    const safeUrl = safeReferenceUrl(rawUrl);
    if (!safeUrl) {
      showTransientStatus?.('仅支持打开 http/https 链接');
      return;
    }
    if (capabilities.canUseDocsBrowser) {
      commandBus?.dispatch(WORKSPACE_COMMANDS.OPEN_RIGHT_TAB, {
        kind: DOCS_BROWSER_PANE_KIND,
        options: { initialUrl: safeUrl, title: refTitle || undefined },
      });
      return;
    }
    if (typeof window !== 'undefined') {
      window.open(safeUrl, '_blank', 'noopener,noreferrer');
    }
  }, [capabilities.canUseDocsBrowser, commandBus, showTransientStatus]);

  const panePropsRef = useMemo(() => ({ current: /** @type {any} */ (null) }), []);
  panePropsRef.current = {
    reqBoard,
    projectTitle,
    isPublicReview,
    canCollaborateAgent: capabilities.canCollaborateAgent,
    canUseDocsBrowser: capabilities.canUseDocsBrowser,
    storage,
    showTransientStatus,
    onLocateBoard: handleLocateBoard,
    onOpenReference: handleOpenReference,
  };

  const rightPaneRegistry = useMemo(() => {
    const registry = createBuiltinRightPaneRegistry(rightPanes);
    registerDocsBrowserExtension({
      rightPanes: registry,
      enabled: capabilities.canUseDocsBrowser,
      projectSlug: data.scope,
      storage,
      onRenameTab: (/** @type {string} */ id, /** @type {string} */ nextTitle) => {
        commandBus?.dispatch(WORKSPACE_COMMANDS.RENAME_RIGHT_TAB, { tabId: id, title: nextTitle });
      },
      onNotify: showTransientStatus,
    });
    registry.register(createRequirementBoardPaneDefinition({
      renderPane: () => (
        <ConnectedRequirementBoardPane
          workspaceStore={workspaceStore}
          {...panePropsRef.current}
        />
      ),
    }));
    return registry;
  }, [rightPanes, capabilities.canUseDocsBrowser, data.scope, storage, showTransientStatus, commandBus, workspaceStore, panePropsRef]);

  const resolveLeftTopSlots = (/** @type {string | undefined} */ activeTabKind) => {
    const registry = createLeftTopSlotRegistry(leftTopSlots?.entries?.() ?? []);
    const entry = createRequirementBoardSlotEntry({
      isPublicReview,
      hidden: reqBoard.hidden,
      hasContent: reqBoard.hasContent,
      active: activeTabKind === REQUIREMENT_BOARD_PANE_KIND,
      onOpen: () => {
        commandBus?.dispatch(WORKSPACE_COMMANDS.OPEN_RIGHT_TAB, { kind: REQUIREMENT_BOARD_PANE_KIND });
      },
      onHide: () => {
        reqBoard.setHidden(true);
        commandBus?.dispatch(WORKSPACE_COMMANDS.CLOSE_RIGHT_TABS_BY_KIND, REQUIREMENT_BOARD_PANE_KIND);
      },
    });
    if (entry && !registry.entries().some(item => item.id === entry.id)) {
      registry.register(entry);
    }
    return registry;
  };

  const { hidden: reqBoardHidden, setHidden: setReqBoardHidden } = reqBoard;
  const addablePaneItems = useMemo(() => {
    const base = resolveAddablePaneItems({ newMenu, rightPaneRegistry, canUseDocsBrowser: capabilities.canUseDocsBrowser });
    if (!isPublicReview && reqBoardHidden && !base.some(item => item.id === REQUIREMENT_BOARD_PANE_KIND)) {
      return [
        {
          ...REQUIREMENT_BOARD_MENU_ITEM,
          onSelect: () => {
            setReqBoardHidden(false);
            commandBus?.dispatch(WORKSPACE_COMMANDS.OPEN_RIGHT_TAB, { kind: REQUIREMENT_BOARD_PANE_KIND });
          },
        },
        ...base,
      ];
    }
    return base;
  }, [newMenu, rightPaneRegistry, capabilities.canUseDocsBrowser, isPublicReview, reqBoardHidden, setReqBoardHidden, commandBus]);

  return { reqBoard, rightPaneRegistry, resolveLeftTopSlots, addablePaneItems };
}
