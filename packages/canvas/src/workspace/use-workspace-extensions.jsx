// @ts-check
import React, { useCallback, useMemo, useState } from 'react';
import { useComponentLibraryWorkspace } from '../component-library/use-component-library-workspace';
import {
  REQUIREMENT_BOARD_MENU_ITEM,
  RequirementBoardPaneContainer,
  createRequirementBoardPaneDefinition,
  createRequirementBoardSlotEntry,
} from '../requirement-board/register-requirement-board';
import { REQUIREMENT_BOARD_PANE_KIND, safeReferenceUrl } from '../requirement-board/requirement-board-model.mjs';
import { useRequirementBoard } from '../requirement-board/use-requirement-board';
import { RUNNER_MENU_ITEM, createMultiDeviceRunnerSlotEntry } from '../runner/runner-entry';
import { discoverRunnerCapabilities, readRunnerHidden, writeRunnerHidden } from '../runner/runner-model.mjs';
import { createLeftTopSlotRegistry } from './workspace-registry.mjs';
import { createBuiltinRightPaneRegistry } from './workspace-shell';
import { WORKSPACE_COMMANDS } from './workspace-store.mjs';

/** @param {any} props */
function ConnectedRequirementBoardPane({ workspaceStore, commandBus, reqBoard, projectTitle, isPublicReview, canCollaborateAgent, storage, showTransientStatus, onLocateBoard, onOpenReference }) {
  const ctx = workspaceStore.getPaneContext?.(REQUIREMENT_BOARD_PANE_KIND) ?? workspaceStore.getReqBoardContext?.() ?? null;
  return (
    <RequirementBoardPaneContainer
      board={reqBoard.board} metrics={reqBoard.metrics} loading={reqBoard.loading} error={reqBoard.error}
      projectTitle={projectTitle} isPublicReview={isPublicReview} canCollaborateAgent={canCollaborateAgent}
      agents={ctx?.agents ?? []} targetAgent={ctx?.targetAgent ?? null} launchState={ctx?.launchState ?? null}
      sceneId={ctx?.current?.id ?? null} sceneTitle={ctx?.current?.title ?? ''} storage={storage}
      voice={ctx?.voice ?? null} promptVoiceResult={ctx?.promptVoiceResult ?? null} selectedBot={ctx?.selectedBot}
      commandBus={commandBus} onSelectBot={ctx?.onSelectBot} onSelectSession={ctx?.onSelectSession} onConfirmLaunch={ctx?.onConfirmLaunch}
      onSubmitPrompt={ctx?.onSubmitPrompt} onLocateBoard={onLocateBoard} onOpenReference={onOpenReference} onNotify={showTransientStatus}
    />
  );
}

/** @param {any} params */
function buildExtensionLeftTopSlots({ leftTopSlots, activeTabKind, isPublicReview, reqBoard, compLibWs, runnerSlotEntry, commandBus }) {
  const registry = createLeftTopSlotRegistry(leftTopSlots?.entries?.() ?? []);
  const reqEntry = createRequirementBoardSlotEntry({
    isPublicReview, hidden: reqBoard.hidden, hasContent: reqBoard.hasContent, active: activeTabKind === REQUIREMENT_BOARD_PANE_KIND,
    onOpen: () => commandBus?.dispatch(WORKSPACE_COMMANDS.OPEN_RIGHT_TAB, { kind: REQUIREMENT_BOARD_PANE_KIND }),
    onHide: () => { reqBoard.setHidden(true); commandBus?.dispatch(WORKSPACE_COMMANDS.CLOSE_RIGHT_TABS_BY_KIND, REQUIREMENT_BOARD_PANE_KIND); },
  });
  if (reqEntry && !registry.entries().some(item => item.id === reqEntry.id)) registry.register(reqEntry);
  const compEntry = compLibWs.createSlotEntry(activeTabKind);
  if (compEntry && !registry.entries().some(item => item.id === compEntry.id)) registry.register(compEntry);
  if (runnerSlotEntry && !registry.entries().some(item => item.id === runnerSlotEntry.id)) registry.register(runnerSlotEntry);
  return registry;
}

/** @param {any} params */
function buildExtensionAddableItems({ newMenu, rightPaneRegistry, isPublicReview, reqBoardHidden, setReqBoardHidden, commandBus, compLibRestoreItem, runnerRestoreItem }) {
  const fromMenu = newMenu?.paneItems?.() ?? [];
  const registeredIds = new Set(fromMenu.map((/** @type {any} */ item) => item.paneKind ?? item.kind ?? item.id));
  const fromPanes = rightPaneRegistry.addable()
    .filter((/** @type {any} */ type) => !registeredIds.has(type.kind))
    .map((/** @type {any} */ type) => ({ id: type.kind, kind: type.kind, paneKind: type.kind, label: type.label, icon: type.icon }));
  const base = [...fromMenu, ...fromPanes];
  /** @type {any[]} */
  const restores = [];
  if (!isPublicReview && reqBoardHidden && !base.some(item => item.id === REQUIREMENT_BOARD_PANE_KIND)) {
    restores.push({ ...REQUIREMENT_BOARD_MENU_ITEM, onSelect: () => { setReqBoardHidden(false); commandBus?.dispatch(WORKSPACE_COMMANDS.OPEN_RIGHT_TAB, { kind: REQUIREMENT_BOARD_PANE_KIND }); } });
  }
  if (compLibRestoreItem && !base.some(item => item.id === compLibRestoreItem.id)) restores.push(compLibRestoreItem);
  if (runnerRestoreItem && !base.some(item => item.id === runnerRestoreItem.id)) restores.push(runnerRestoreItem);
  return restores.length > 0 ? [...restores, ...base] : base;
}

/**
 * 统一装配工作台右栏扩展（RequirementBoard / ComponentLibrary）与左栏多端体验入口。
 * @param {any} params
 */
export function useWorkspaceExtensions({
  rightPanes, leftTopSlots, newMenu, capabilities, isPublicReview, data, storage, sessionStorage = null,
  requirementBoardEventKey = 0, componentLibraryEventKey = 0, componentLibraryRecommendation = null,
  showTransientStatus, projectTitle, workspaceStore, commandBus, onOpenRunner = null,
}) {
  const reqBoard = useRequirementBoard({ projectSlug: data.scope, storage, eventKey: requirementBoardEventKey, isPublicReview });
  const handleLocateBoard = useCallback((/** @type {string | null} */ sceneId, /** @type {string | null} */ boardId) => {
    commandBus?.dispatch(WORKSPACE_COMMANDS.LOCATE_REQUIREMENT_BOARD, { sceneId, boardId });
  }, [commandBus]);
  const handleOpenReference = useCallback((/** @type {string} */ rawUrl) => {
    const safeUrl = safeReferenceUrl(rawUrl);
    if (!safeUrl) { showTransientStatus?.('仅支持打开 http/https 链接'); return; }
    if (typeof window !== 'undefined') window.open(safeUrl, '_blank', 'noopener,noreferrer');
  }, [showTransientStatus]);

  const compLibWs = useComponentLibraryWorkspace({
    capabilities, isPublicReview, data, storage, sessionStorage,
    eventKey: componentLibraryEventKey, recommendationEvent: componentLibraryRecommendation,
    showTransientStatus, workspaceStore, commandBus, onOpenReference: handleOpenReference,
  });
  const reqPropsRef = useMemo(() => ({ current: /** @type {any} */ (null) }), []);
  reqPropsRef.current = {
    reqBoard, projectTitle, isPublicReview, canCollaborateAgent: capabilities.canCollaborateAgent,
    storage, showTransientStatus,
    onLocateBoard: handleLocateBoard, onOpenReference: handleOpenReference,
  };
  const rightPaneRegistry = useMemo(() => {
    const registry = createBuiltinRightPaneRegistry(rightPanes);
    registry.register(createRequirementBoardPaneDefinition({
      renderPane: () => <ConnectedRequirementBoardPane workspaceStore={workspaceStore} commandBus={commandBus} {...reqPropsRef.current} />,
    }));
    registry.register(compLibWs.paneDefinition);
    return registry;
  }, [rightPanes, commandBus, workspaceStore, reqPropsRef, compLibWs.paneDefinition]);

  const [runnerHidden, setRunnerHiddenState] = useState(() => readRunnerHidden(storage, data?.scope));
  const setRunnerHidden = useCallback((/** @type {boolean} */ nextHidden) => {
    setRunnerHiddenState(Boolean(nextHidden));
    writeRunnerHidden(storage, data?.scope, Boolean(nextHidden));
  }, [storage, data?.scope]);
  const runnerCaps = useMemo(
    () => discoverRunnerCapabilities({ data, isPublicReview }),
    [data, isPublicReview],
  );
  const runnerSlotEntry = useMemo(() => createMultiDeviceRunnerSlotEntry({
    isPublicReview,
    hidden: runnerHidden,
    hasContent: runnerCaps.hasAnyContent,
    onOpen: () => onOpenRunner?.(),
    onHide: () => setRunnerHidden(true),
  }), [isPublicReview, runnerHidden, runnerCaps.hasAnyContent, onOpenRunner, setRunnerHidden]);
  const runnerRestoreItem = useMemo(() => (
    !isPublicReview && runnerHidden && runnerCaps.hasAnyContent
      ? {
          ...RUNNER_MENU_ITEM,
          onSelect: () => {
            setRunnerHidden(false);
            onOpenRunner?.();
          },
        }
      : null
  ), [isPublicReview, runnerHidden, runnerCaps.hasAnyContent, setRunnerHidden, onOpenRunner]);

  const resolveLeftTopSlots = (/** @type {string | undefined} */ activeTabKind) => buildExtensionLeftTopSlots({
    leftTopSlots, activeTabKind, isPublicReview, reqBoard, compLibWs, runnerSlotEntry, commandBus,
  });
  const { hidden: reqBoardHidden, setHidden: setReqBoardHidden } = reqBoard;
  const compLibRestoreItem = compLibWs.restoreMenuItem;
  const addablePaneItems = useMemo(() => buildExtensionAddableItems({
    newMenu, rightPaneRegistry,
    isPublicReview, reqBoardHidden, setReqBoardHidden, commandBus, compLibRestoreItem, runnerRestoreItem,
  }), [newMenu, rightPaneRegistry, isPublicReview, reqBoardHidden, setReqBoardHidden, commandBus, compLibRestoreItem, runnerRestoreItem]);

  return { reqBoard, compLib: compLibWs.compLib, rightPaneRegistry, resolveLeftTopSlots, addablePaneItems };
}
