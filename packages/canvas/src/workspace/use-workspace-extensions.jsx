// @ts-check
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { sseTopicHub } from '../canvas/canvas-data';
import { createStore, useStoreSelector } from '../lib/create-store.mjs';
import { safeReferenceUrl } from '../requirement-board/requirement-board-model.mjs';
import { ContextMenu as RawContextMenu, SideNavItem as RawSideNavItem, Tooltip as RawTooltip } from '../ui/workspace-controls';
import { Glyph as RawGlyph } from '../ui/icons';
import { builtinExtensionRegistry } from './builtin-extensions.mjs';
import {
  buildExtensionRestoreMenuItem,
  dispatchExtensionHideCleanup,
  dispatchExtensionOpen,
  readExtensionHidden,
  shouldShowExtensionLeftEntry,
  shouldShowExtensionRestoreItem,
  writeExtensionHidden,
} from './extension-descriptor.mjs';
import { createLeftTopSlotRegistry } from './workspace-registry.mjs';
import { createBuiltinRightPaneRegistry } from './workspace-shell';
import { WORKSPACE_COMMANDS } from './workspace-store.mjs';

const ContextMenu = /** @type {import('react').ComponentType<any>} */ (RawContextMenu);
const SideNavItem = /** @type {import('react').ComponentType<any>} */ (RawSideNavItem);
const Tooltip = /** @type {import('react').ComponentType<any>} */ (RawTooltip);
const Glyph = /** @type {import('react').ComponentType<any>} */ (RawGlyph);

/**
 * 通用扩展左栏入口底座（统一处理展开态、48px 窄条折叠 Tooltip、激活态与本地模式右键隐藏）
 * @param {{
 *   descriptor: import('./extension-descriptor.mjs').WorkspaceExtensionDescriptor,
 *   collapsed?: boolean,
 *   isPublicReview?: boolean,
 *   isActive?: boolean,
 *   onOpen?: (() => void) | null,
 *   onHide?: (() => void) | null,
 * }} props
 */
export function ExtensionLeftNavEntry({
  descriptor,
  collapsed = false,
  isPublicReview = false,
  isActive = false,
  onOpen = null,
  onHide = null,
}) {
  const slot = descriptor.leftTopSlot;
  const entryClass = slot?.entryClass || `ext-${descriptor.id}-entry`;
  const wrapClass = slot?.wrapClass || `ext-${descriptor.id}-entry-wrap`;
  const item = (
    <SideNavItem
      className={[entryClass, collapsed && `${entryClass}-rail`].filter(Boolean).join(' ')}
      data-testid={slot?.testId || `left-nav-${descriptor.id}-btn`}
      data-active={isActive ? 'true' : undefined}
      isSelected={isActive}
      icon={<Glyph name={descriptor.icon} size={16} />}
      label={descriptor.label}
      onClick={() => onOpen?.()}
    />
  );
  const wrapped = collapsed
    ? (
      <Tooltip content={descriptor.label} placement="after" alignment="center" hasHoverIndication={false}>
        {item}
      </Tooltip>
    )
    : item;
  if (isPublicReview || typeof onHide !== 'function') return wrapped;
  return (
    <ContextMenu
      items={[{
        id: slot?.hideItemId || `hide-${descriptor.id}`,
        label: slot?.hideLabel || `隐藏${descriptor.label}`,
        icon: <Glyph name="EyeOff" size={14} />,
        onClick: () => onHide(),
      }]}
    >
      <div className={collapsed ? `${wrapClass} ${wrapClass}--rail` : wrapClass}>
        {wrapped}
      </div>
    </ContextMenu>
  );
}

/** @param {{ descriptor: any, runtimeStore: any, envRef: { current: any }, active: boolean, paneActive: boolean, tab: any }} props */
function ConnectedExtensionRightPane({ descriptor, runtimeStore, envRef, active, paneActive, tab }) {
  const payload = useStoreSelector(runtimeStore, (/** @type {any} */ s) => s.payloadById[descriptor.id] ?? null);
  return descriptor.rightPane.render({ tab, active, paneActive, payload, env: envRef.current });
}

/** @param {{ descriptor: any, runtimeStore: any, env: any }} props */
function ExtensionRuntimeMount({ descriptor, runtimeStore, env }) {
  const Runtime = descriptor.Runtime;
  const handleUpdate = useCallback((/** @type {{ hasContent?: boolean, payload?: any }} */ patch) => {
    runtimeStore.setState((/** @type {any} */ prev) => {
      const nextHasContent = typeof patch.hasContent === 'boolean'
        ? (prev.hasContentById[descriptor.id] === patch.hasContent
          ? prev.hasContentById
          : { ...prev.hasContentById, [descriptor.id]: patch.hasContent })
        : prev.hasContentById;
      const nextPayload = 'payload' in patch
        ? (Object.is(prev.payloadById[descriptor.id], patch.payload)
          ? prev.payloadById
          : { ...prev.payloadById, [descriptor.id]: patch.payload })
        : prev.payloadById;
      if (nextHasContent === prev.hasContentById && nextPayload === prev.payloadById) return prev;
      return { ...prev, hasContentById: nextHasContent, payloadById: nextPayload };
    });
  }, [descriptor.id, runtimeStore]);
  return Runtime ? <Runtime env={env} onUpdate={handleUpdate} /> : null;
}

/**
 * 兼容旧版单测直接向 `<Workspace>` 传入事件 props 的转发桥（常规运行时均为默认值，零触发）
 * @param {{ topicHub: any, requirementBoardEventKey?: number, componentLibraryEventKey?: number, componentLibraryRecommendation?: any }} params
 */
function useLegacySsePropBridge({
  topicHub,
  requirementBoardEventKey = 0,
  componentLibraryEventKey = 0,
  componentLibraryRecommendation = null,
}) {
  const prevRef = useRef({ reqKey: 0, compKey: 0, compRec: /** @type {any} */ (null) });
  useEffect(() => {
    const prev = prevRef.current;
    if (requirementBoardEventKey > 0 && requirementBoardEventKey !== prev.reqKey) {
      topicHub?.emit?.('requirement-board', { kind: 'refresh', key: requirementBoardEventKey });
    }
    if (componentLibraryEventKey > 0 && componentLibraryEventKey !== prev.compKey) {
      topicHub?.emit?.('component-library', { kind: 'refresh', key: componentLibraryEventKey });
    }
    if (componentLibraryRecommendation && componentLibraryRecommendation !== prev.compRec) {
      topicHub?.emit?.('component-library', { kind: 'recommendation', recommendation: componentLibraryRecommendation });
    }
    prevRef.current = { reqKey: requirementBoardEventKey, compKey: componentLibraryEventKey, compRec: componentLibraryRecommendation };
  }, [topicHub, requirementBoardEventKey, componentLibraryEventKey, componentLibraryRecommendation]);
}

/** @param {{ descriptors: any[], activeOverlayId: string | null, runtimeStore: any, env: any, commandBus: any, placement?: 'viewport' | 'stage', includeRuntimes?: boolean }} props */
function ExtensionOverlayHost({ descriptors, activeOverlayId, runtimeStore, env, commandBus, placement = 'viewport', includeRuntimes = true }) {
  return (
    <>
      {includeRuntimes && descriptors.map(descriptor => (descriptor.Runtime
        ? <ExtensionRuntimeMount key={`rt:${descriptor.id}`} descriptor={descriptor} runtimeStore={runtimeStore} env={env} />
        : null))}
      {descriptors.map(descriptor => {
        if (!descriptor.overlay) return null;
        const overlayPlacement = descriptor.overlay.placement === 'stage' ? 'stage' : 'viewport';
        if (overlayPlacement !== placement) return null;
        const overlayId = descriptor.overlay.id;
        const open = activeOverlayId === overlayId;
        if (!open) return null;
        const payload = runtimeStore.getState().payloadById[descriptor.id] ?? null;
        return (
          <React.Fragment key={`ov:${overlayId}`}>
            {descriptor.overlay.render({
              open,
              onClose: () => commandBus?.dispatch(WORKSPACE_COMMANDS.CLOSE_OVERLAY, overlayId),
              payload,
              env,
            })}
          </React.Fragment>
        );
      })}
    </>
  );
}

/** @param {any} rightPanes @param {any[]} descriptors @param {any} runtimeStore @param {{ current: any }} envRef */
function buildExtensionRightPaneRegistry(rightPanes, descriptors, runtimeStore, envRef) {
  const registry = createBuiltinRightPaneRegistry(rightPanes);
  for (const descriptor of descriptors) {
    if (!descriptor.rightPane || registry.get(descriptor.rightPane.kind)) continue;
    registry.register({
      kind: descriptor.rightPane.kind,
      label: descriptor.label,
      icon: descriptor.icon,
      singleton: descriptor.rightPane.singleton,
      addable: descriptor.rightPane.addable,
      defaultWidth: descriptor.rightPane.defaultWidth,
      minWidth: descriptor.rightPane.minWidth,
      maxWidth: descriptor.rightPane.maxWidth,
      render: (/** @type {{ tab: any, active: boolean, paneActive?: boolean }} */ { tab, active, paneActive }) => (
        <ConnectedExtensionRightPane
          descriptor={descriptor}
          runtimeStore={runtimeStore}
          envRef={envRef}
          tab={tab}
          active={Boolean(active)}
          paneActive={paneActive ?? Boolean(active)}
        />
      ),
    });
  }
  return registry;
}

/** @param {any} params */
function buildExtensionLeftTopSlots({ leftTopSlots, descriptors, isPublicReview, hiddenById, activeOverlayId, resolveHasContent, onOpen, onHide }) {
  const registry = createLeftTopSlotRegistry(leftTopSlots?.entries?.() ?? []);
  const existingIds = new Set(registry.entries().map(item => item.id));
  for (const descriptor of descriptors) {
    if (existingIds.has(descriptor.id)) continue;
    const hasContent = resolveHasContent(descriptor);
    const hidden = Boolean(hiddenById[descriptor.id]);
    if (!shouldShowExtensionLeftEntry(descriptor, { isPublicReview, hidden, hasContent })) continue;
    const isActive = Boolean(descriptor.overlay && activeOverlayId === descriptor.overlay.id);
    registry.register({
      id: descriptor.id,
      order: descriptor.order,
      showInPublicReview: isPublicReview && hasContent,
      render: (/** @type {{ collapsed: boolean }} */ { collapsed }) => (
        <ExtensionLeftNavEntry
          descriptor={descriptor}
          collapsed={collapsed}
          isPublicReview={isPublicReview}
          isActive={isActive}
          onOpen={() => onOpen(descriptor)}
          onHide={isPublicReview ? null : () => onHide(descriptor)}
        />
      ),
    });
  }
  return registry;
}

/** @param {any} params */
function buildAddableItems({ newMenu, rightPaneRegistry, descriptors, isPublicReview, hiddenById, hasContentOf, onRestore }) {
  const fromMenu = newMenu?.paneItems?.() ?? [];
  const registeredIds = new Set(fromMenu.map((/** @type {any} */ item) => item.paneKind ?? item.kind ?? item.id));
  const fromPanes = rightPaneRegistry.addable()
    .filter((/** @type {any} */ type) => !registeredIds.has(type.kind))
    .map((/** @type {any} */ type) => ({ id: type.kind, kind: type.kind, paneKind: type.kind, label: type.label, icon: type.icon }));
  const base = [...fromMenu, ...fromPanes];
  /** @type {any[]} */
  const restores = [];
  for (const descriptor of descriptors) {
    const hasContent = hasContentOf(descriptor);
    const hidden = Boolean(hiddenById[descriptor.id]);
    if (shouldShowExtensionRestoreItem(descriptor, { isPublicReview, hidden, hasContent }) && !base.some(item => item.id === descriptor.id)) {
      restores.push(buildExtensionRestoreMenuItem(descriptor, { onRestore: () => onRestore(descriptor) }));
    }
  }
  return restores.length > 0 ? [...restores, ...base] : base;
}

/**
 * 声明式工作台扩展装配底座：统一驱动自注册描述符的左栏入口、按 scope 隐藏与恢复菜单、右栏 `{ tab, active, paneActive }` 注入与全屏遮罩
 * @param {any} params
 */
export function useWorkspaceExtensions({
  rightPanes, leftTopSlots, newMenu, capabilities, isPublicReview, data, model = null, previews = null,
  storage, sessionStorage = null,
  requirementBoardEventKey = 0, componentLibraryEventKey = 0, componentLibraryRecommendation = null,
  showTransientStatus, projectTitle, workspaceStore, commandBus,
  extensionRegistry = builtinExtensionRegistry, topicHub = sseTopicHub,
}) {
  const scope = data?.scope ?? 'default';
  const descriptors = useMemo(() => extensionRegistry.list(), [extensionRegistry]);
  useLegacySsePropBridge({ topicHub, requirementBoardEventKey, componentLibraryEventKey, componentLibraryRecommendation });

  const [runtimeStore] = useState(() => createStore(() => ({
    hasContentById: /** @type {Record<string, boolean>} */ ({}),
    payloadById: /** @type {Record<string, any>} */ ({}),
  })));
  const hasContentById = useStoreSelector(runtimeStore, s => s.hasContentById);

  const [hiddenById, setHiddenById] = useState(() => Object.fromEntries(
    descriptors.map((/** @type {any} */ d) => [d.id, readExtensionHidden(storage, d, scope)]),
  ));
  useEffect(() => {
    setHiddenById(Object.fromEntries(descriptors.map((/** @type {any} */ d) => [d.id, readExtensionHidden(storage, d, scope)])));
  }, [descriptors, storage, scope]);

  const setExtensionHidden = useCallback((/** @type {any} */ descriptor, /** @type {boolean} */ nextHidden) => {
    const val = Boolean(nextHidden);
    setHiddenById(prev => (prev[descriptor.id] === val ? prev : { ...prev, [descriptor.id]: val }));
    writeExtensionHidden(storage, descriptor, scope, val);
  }, [storage, scope]);

  const handleLocateBoard = useCallback((/** @type {string | null} */ sceneId, /** @type {string | null} */ boardId) => {
    commandBus?.dispatch(WORKSPACE_COMMANDS.LOCATE_BOARD, { sceneId, boardId });
  }, [commandBus]);
  const handleOpenReference = useCallback((/** @type {string} */ rawUrl) => {
    const safeUrl = safeReferenceUrl(rawUrl);
    if (!safeUrl) { showTransientStatus?.('仅支持打开 http/https 链接'); return; }
    if (typeof window !== 'undefined') window.open(safeUrl, '_blank', 'noopener,noreferrer');
  }, [showTransientStatus]);

  const env = useMemo(() => ({
    scope, data, model, previews, capabilities, isPublicReview,
    storage, sessionStorage, projectTitle, showTransientStatus,
    workspaceStore, commandBus, topicHub,
    onLocateBoard: handleLocateBoard, onOpenReference: handleOpenReference,
  }), [
    scope, data, model, previews, capabilities, isPublicReview,
    storage, sessionStorage, projectTitle, showTransientStatus,
    workspaceStore, commandBus, topicHub, handleLocateBoard, handleOpenReference,
  ]);
  const envRef = useRef(env);
  envRef.current = env;

  const rightPaneRegistry = useMemo(
    () => buildExtensionRightPaneRegistry(rightPanes, descriptors, runtimeStore, envRef),
    [rightPanes, descriptors, runtimeStore],
  );
  const resolveHasContent = useCallback((/** @type {any} */ descriptor) => (
    descriptor.deriveHasContent ? Boolean(descriptor.deriveHasContent(env)) : Boolean(hasContentById[descriptor.id])
  ), [env, hasContentById]);
  const handleOpenExtension = useCallback((/** @type {any} */ descriptor) => {
    const curOverlayId = workspaceStore?.getState?.().activeOverlayId ?? null;
    if (!descriptor.rightPane && descriptor.overlay && curOverlayId === descriptor.overlay.id) {
      commandBus?.dispatch(WORKSPACE_COMMANDS.CLOSE_OVERLAY, descriptor.overlay.id);
      return;
    }
    dispatchExtensionOpen(descriptor, commandBus);
  }, [commandBus, workspaceStore]);
  const handleHideExtension = useCallback((/** @type {any} */ descriptor) => {
    setExtensionHidden(descriptor, true);
    dispatchExtensionHideCleanup(descriptor, commandBus);
  }, [setExtensionHidden, commandBus]);
  const handleRestoreExtension = useCallback((/** @type {any} */ descriptor) => {
    setExtensionHidden(descriptor, false);
    dispatchExtensionOpen(descriptor, commandBus);
  }, [setExtensionHidden, commandBus]);

  const activeOverlayId = useStoreSelector(
    workspaceStore ?? { getState: () => ({ activeOverlayId: null }), subscribe: () => () => {} },
    (/** @type {any} */ s) => s?.activeOverlayId ?? null,
  );
  const resolveLeftTopSlots = useCallback((/** @type {string | undefined} */ _activeTabKind) => (
    buildExtensionLeftTopSlots({
      leftTopSlots, descriptors, isPublicReview, hiddenById, activeOverlayId,
      resolveHasContent, onOpen: handleOpenExtension, onHide: handleHideExtension,
    })
  ), [leftTopSlots, descriptors, resolveHasContent, hiddenById, activeOverlayId, isPublicReview, handleOpenExtension, handleHideExtension]);

  const addablePaneItems = useMemo(() => buildAddableItems({
    newMenu, rightPaneRegistry, descriptors, isPublicReview, hiddenById,
    hasContentOf: resolveHasContent, onRestore: handleRestoreExtension,
  }), [newMenu, rightPaneRegistry, descriptors, isPublicReview, hiddenById, resolveHasContent, handleRestoreExtension]);

  const hasStageOverlay = Boolean(
    activeOverlayId && descriptors.some((/** @type {any} */ d) => d.overlay?.id === activeOverlayId && d.overlay.placement === 'stage'),
  );
  const overlaysNode = (
    <ExtensionOverlayHost
      descriptors={descriptors}
      activeOverlayId={activeOverlayId}
      runtimeStore={runtimeStore}
      env={env}
      commandBus={commandBus}
      placement="viewport"
      includeRuntimes
    />
  );
  const stageOverlaysNode = hasStageOverlay ? (
    <ExtensionOverlayHost
      descriptors={descriptors}
      activeOverlayId={activeOverlayId}
      runtimeStore={runtimeStore}
      env={env}
      commandBus={commandBus}
      placement="stage"
      includeRuntimes={false}
    />
  ) : null;

  return {
    rightPaneRegistry, resolveLeftTopSlots, addablePaneItems,
    activeOverlayId, hasActiveOverlay: Boolean(activeOverlayId), hasStageOverlay,
    overlaysNode, stageOverlaysNode, runtimeStore,
  };
}
