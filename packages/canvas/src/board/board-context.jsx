// @ts-check
import React, { useEffect, useState, useSyncExternalStore } from 'react';
import { BRIDGE_COMMANDS } from '@miyoo/schema/bridge-messages';
import { disposeQuietly } from '@miyoo/schema/errors';
import { isLiveWebLikeSource } from '@miyoo/schema/surface-model';
import { Glyph as _Glyph, MorphGlyph as _MorphGlyph } from '../ui/icons';
import { flushSync } from 'react-dom';
import { ContextMenu as _ContextMenu } from '../ui/workspace-controls';
import { contextKind } from '../canvas/canvas-guides.mjs';
import { composingEvent } from '../review/review-shortcuts.mjs';
import { getCanvasBgPresetsForMode, resolveCanvasBgForMode } from '../workspace/canvas-background.mjs';
import { preferencesStore } from '../workspace/preferences.mjs';
import { themeStore } from '../workspace/theme.mjs';
import { consumeContextMenuExpandableElement } from '../flow/expand-board-model.mjs';
import { useBridgeUpdates } from './board-bridge';
import { openBoardInNewTab, resolveBoardOpenUrl } from './board-open-url.mjs';
import { notifyBoardReloadEpoch } from '../workspace/use-board-refresh';
import { buildScenarioDataPatch } from './board-scenario-model.mjs';
import { projectUrl, withPageTokenHeaders } from '../canvas/project-path.mjs';
import {
  NATIVE_LIVE_RELOAD_EVENT,
  NATIVE_LIVE_TREE_UPDATED_EVENT,
  NATIVE_SIM_CHANGED_EVENT,
  getLatestLiveUiTree,
  setLatestLiveUiTree,
} from './native-live-model.mjs';
import { buildSurfaceNodePayload, createSurfaceTreeSession, hitTestSurfacePoint } from '../review/surface-tree-overlay-model.mjs';

const Glyph = /** @type {any} */ (_Glyph);
const MorphGlyph = /** @type {any} */ (_MorphGlyph);
const ContextMenu = /** @type {any} */ (_ContextMenu);

function postNativeLiveAction(/** @type {any} */ body) {
  return fetch(projectUrl('/api/native-live'), {
    method: 'POST',
    headers: withPageTokenHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify(body),
  });
}

function postNativeSimulatorAction(/** @type {any} */ body) {
  return fetch(projectUrl('/api/native-simulators/action'), {
    method: 'POST',
    headers: withPageTokenHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify(body),
  });
}

function emitWindowEvent(/** @type {any} */ name, /** @type {any} */ detail) {
  if (typeof window === 'undefined' || typeof window.dispatchEvent !== 'function' || typeof CustomEvent !== 'function') return;
  window.dispatchEvent(new CustomEvent(name, { detail }));
}

function hitTestNativeContextTarget(/** @type {any} */ boardItem, /** @type {any} */ event, /** @type {any} */ boardEl) {
  if (!boardItem || boardItem?.source?.kind !== 'native-app' || !boardEl) return null;
  const host = boardEl.querySelector?.('.device-native-live, .device-screen, .board-image') ?? boardEl;
  const rect = host.getBoundingClientRect?.();
  if (!rect || !(rect.width > 0) || !(rect.height > 0)) return null;
  const nx = Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width));
  const ny = Math.max(0, Math.min(1, (event.clientY - rect.top) / rect.height));
  const uiTree = getLatestLiveUiTree(boardItem.id) ?? boardItem?.source?.uiTree ?? null;
  const vp = boardItem.device?.w > 0 && boardItem.device?.h > 0
    ? { w: boardItem.device.w, h: boardItem.device.h }
    : { w: boardItem.w || 393, h: boardItem.h || 852 };
  const route = boardItem.source?.route || boardItem.source?.scheme || boardItem.source?.bundleId || '/';
  let hitPayload = null;
  if (uiTree) {
    const session = createSurfaceTreeSession(boardItem, { uiTree, viewport: vp });
    if (session) {
      const hit = hitTestSurfacePoint(session, nx * session.viewport.w, ny * session.viewport.h);
      if (hit?.node) {
        hitPayload = buildSurfaceNodePayload(session, hit.node, {
          boardId: boardItem.id,
          sceneTitle: boardItem.title,
          route,
          pointPx: { x: nx * session.viewport.w, y: ny * session.viewport.h },
        });
      }
    }
  }
  return { nx, ny, route, viewport: vp, hit: hitPayload };
}

const subscribePreferences = (/** @type {any} */ listener) => (preferencesStore ? preferencesStore.subscribe(listener) : () => {});
const getCanvasBg = () => (preferencesStore ? preferencesStore.getSnapshot().canvasBg : 'default');
const getServerCanvasBg = () => 'default';
const subscribeTheme = (/** @type {any} */ listener) => (themeStore ? themeStore.subscribe(listener) : () => {});
const getThemeMode = () => (themeStore ? themeStore.getSnapshot().mode : 'light');
const getServerThemeMode = () => 'light';

function joinMenuGroups(/** @type {any} */ groups) {
  const nonEmpty = groups.filter((/** @type {any} */ group) => Array.isArray(group) && group.length > 0);
  const out = [];
  for (let i = 0; i < nonEmpty.length; i++) {
    if (i > 0) out.push({ type: 'divider' });
    out.push(...nonEmpty[i]);
  }
  return out;
}

export function buildBoardContextItems(/** @type {any} */ {
  menu,
  frame,
  stack,
  openUrl,
  guides,
  canvasBg,
  themeMode = 'light',
  refreshingScene = false,
  onRefreshScene,
  onOpenExternal = null,
  onFocusBoard,
  onExpandElement,
  onExpandBranches = null,
  expandingElement = false,
  onCreateGroup,
  onAutoArrange,
  onDeleteBoards,
  onInspectSection,
  onDissolveSection,
  onDeleteSection,
  selectedBoardIds = [],
  selectedBoardCount = 0,
  sources,
  boardItem = null,
  identities = [],
  mocks = [],
  onChangeScenario,
  navigate,
  reloadAll,
  addGuide,
  setCanvasBg,
}) {
  const guideItems = [
    { label: '添加竖向辅助线', icon: 'SeparatorVertical', onClick: () => addGuide('x') },
    { label: '添加横向辅助线', icon: 'SeparatorHorizontal', onClick: () => addGuide('y') },
    ...(guides.state.lines.length ? [
      { id: 'guide-visibility', label: guides.state.visible ? '隐藏辅助线' : '显示辅助线',
        icon: <MorphGlyph kind="visibility" name={guides.state.visible ? 'EyeOff' : 'Eye'} />, onClick: guides.toggle },
      { label: '清空辅助线', icon: 'Eraser', onClick: guides.clear },
    ] : []),
  ];
  const stackBackDisabled = stack?.stackActive ? stack.depth <= 1 && !frame?.resumedRoute : !frame?.ready;
  let groups;

  if (menu?.guideId) {
    groups = [
      [{ label: '删除此辅助线', icon: 'X', onClick: () => guides.remove(menu.guideId) }],
      guideItems,
    ];
  } else if (menu?.sectionId) {
    groups = [
      ...(onInspectSection ? [[
        { id: 'section-inspect', label: '分组信息', icon: 'Info', onClick: () => onInspectSection(menu.sectionId, { keepOpen: true, focusTitle: true }) },
      ]] : []),
      [
        ...(onAutoArrange ? [{ id: 'section-auto-arrange', label: '自动整理分组', icon: 'LayoutGrid', onClick: () => onAutoArrange({ kind: 'section', sectionId: menu.sectionId }) }] : []),
        ...(onDissolveSection ? [{ id: 'section-dissolve', label: '解散分组', icon: 'SquareDashed', onClick: () => onDissolveSection(menu.sectionId) }] : []),
      ],
      guideItems,
      ...(onDeleteSection ? [[
        { id: 'section-delete', label: '删除分组', icon: 'Trash2', onClick: () => onDeleteSection(menu.sectionId) },
      ]] : []),
    ];
  } else if (menu?.boardId) {
    const inMultiSelection = selectedBoardIds.length >= 2 && selectedBoardIds.includes(menu.boardId);
    const isMulti = inMultiSelection || (selectedBoardIds.length === 0 && selectedBoardCount >= 2);
    const targetBoardIds = inMultiSelection ? selectedBoardIds : [menu.boardId];
    const isNativeBoard = boardItem?.source?.kind === 'native-app';
    const organizeGroup = [
      ...(onCreateGroup ? [{
        id: 'board-create-group',
        label: '创建分组',
        icon: 'SquareDashed',
        onClick: () => onCreateGroup({ boardIds: targetBoardIds }),
      }] : []),
      ...(isMulti && onAutoArrange ? [{
        id: 'board-auto-arrange',
        label: '自动整理所选画板',
        icon: 'LayoutGrid',
        onClick: () => onAutoArrange({ kind: 'selection' }),
      }] : []),
    ];
    const dangerGroup = onDeleteBoards ? [{
      id: 'board-delete',
      label: isMulti ? '删除所选画板' : '删除画板',
      icon: 'Trash2',
      onClick: () => onDeleteBoards(targetBoardIds),
    }] : [];
    if (isNativeBoard) {
      const platform = String(boardItem.source?.platform || 'ios').toLowerCase();
      const nativeHit = menu?.nativeTarget?.hit ?? null;
      const nativeRoute = menu?.nativeTarget?.route
        || boardItem.source?.route
        || boardItem.source?.scheme
        || boardItem.source?.bundleId
        || '/';
      const nativeViewport = menu?.nativeTarget?.viewport ?? {
        w: boardItem.device?.w ?? boardItem.w ?? 393,
        h: boardItem.device?.h ?? boardItem.h ?? 852,
      };
      const nativeExpandGroup = onExpandElement ? [{
        id: 'expand-board-element',
        label: '展开为新画板',
        icon: 'Sparkles',
        isDisabled: expandingElement,
        onClick: () => {
          const element = nativeHit ? {
            selector: nativeHit.selector,
            text: nativeHit.text || nativeHit.role || '',
            tag: nativeHit.role || 'view',
            rect: nativeHit.rect,
            surfaceKind: 'native-app',
          } : {
            selector: `[data-board="${menu.boardId}"]`,
            text: boardItem.title || nativeRoute,
            tag: 'native-screen',
            surfaceKind: 'native-app',
          };
          void onExpandElement({
            native: true,
            element,
            viewport: nativeViewport,
            selectedPage: { sceneId: menu.boardId, route: nativeRoute },
          });
        },
      }] : [];
      const nativeActionsGroup = [
        {
          id: 'native-force-reload',
          label: '重启并直达当前页',
          icon: 'RotateCcw',
          onClick: () => {
            const detail = { boardId: menu.boardId, forceReload: true, handled: false };
            emitWindowEvent(NATIVE_LIVE_RELOAD_EVENT, detail);
            if (!detail.handled) {
              void disposeQuietly(postNativeLiveAction({ action: 'attach', boardId: menu.boardId, forceReload: true })
                .then(() => emitWindowEvent(NATIVE_SIM_CHANGED_EVENT, { platform, phase: 'live' })));
            }
          },
        },
        {
          id: 'native-sync-tree',
          label: '刷新实时控件树',
          icon: 'RefreshCw',
          onClick: () => {
            void disposeQuietly(postNativeLiveAction({ action: 'sync_tree', boardId: menu.boardId })
              .then((/** @type {any} */ res) => (res?.ok ? res.json() : null))
              .then((/** @type {any} */ payload) => {
                if (payload?.uiTree) {
                  setLatestLiveUiTree(menu.boardId, payload.uiTree);
                  emitWindowEvent(NATIVE_LIVE_TREE_UPDATED_EVENT, { boardId: menu.boardId, uiTree: payload.uiTree });
                }
              }));
          },
        },
        ...(platform === 'ios' ? [{
          id: 'native-open-window',
          label: '打开模拟器窗口',
          icon: 'ExternalLink',
          onClick: () => {
            void disposeQuietly(postNativeSimulatorAction({ platform: 'ios', action: 'open-window' }));
          },
        }] : []),
        {
          id: 'native-stop-simulator',
          label: '停止模拟器',
          icon: 'Square',
          onClick: () => {
            void disposeQuietly(postNativeSimulatorAction({ platform, action: 'stop' })
              .then(() => emitWindowEvent(NATIVE_SIM_CHANGED_EVENT, { platform, action: 'stop', phase: 'idle' })));
          },
        },
      ];
      const commonGroup = [
        { id: 'board-focus', label: '聚焦此画板', icon: 'Focus', onClick: () => onFocusBoard(menu.boardId) },
        ...organizeGroup,
      ];
      groups = [nativeExpandGroup, nativeActionsGroup, commonGroup, guideItems, dangerGroup];
    } else {
      const canExpandTarget = Boolean(
        menu?.expandableElement?.expandable
        && menu?.expandableElement?.selector
        && frame?.request
        && onExpandElement,
      );
      const expandTargetPayload = canExpandTarget ? {
        frame,
        element: menu.expandableElement,
        selectedPage: {
          sceneId: menu.boardId,
          route: frame?.state?.route ?? sources?.get(menu.boardId)?.path ?? '/',
        },
      } : null;
      const expandGroup = canExpandTarget ? [
        {
          id: 'expand-board-element',
          label: '展开为新画板',
          icon: 'Sparkles',
          isDisabled: expandingElement,
          onClick: () => { void onExpandElement(expandTargetPayload); },
        },
        ...(onExpandBranches ? [{
          id: 'expand-board-branches',
          label: '展开全部条件分支',
          icon: 'GitBranch',
          isDisabled: expandingElement,
          onClick: () => { void onExpandBranches(expandTargetPayload); },
        }] : []),
      ] : [];
      const navGroup = [
        { label: '返回上一页', icon: 'ArrowLeft', isDisabled: stackBackDisabled, onClick: () => navigate('back') },
        { label: '前进', icon: 'ArrowRight', isDisabled: !frame?.ready, onClick: () => navigate('forward') },
        { label: '刷新当前画板', icon: 'RefreshCw', isDisabled: !frame && !sources?.get(menu.boardId), onClick: () => navigate('reload') },
        { label: '聚焦此画板', icon: 'Focus', onClick: () => onFocusBoard(menu.boardId) },
        {
          label: '在新标签页打开页面',
          icon: 'ExternalLink',
          isDisabled: !openUrl,
          onClick: () => { if (openUrl) openBoardInNewTab(openUrl); },
        },
      ];
      const scenarioGroup = [];
      if (!isMulti && onChangeScenario && isLiveWebLikeSource(boardItem?.source) && sources?.get(menu.boardId)?.bridgeOrigin) {
        const activeIdentity = boardItem.data?.identity || null;
        const activeMock = boardItem.data?.mock || null;
        if (identities.length > 0 || activeIdentity) {
          scenarioGroup.push({
            id: 'board-switch-identity',
            label: '切换身份',
            icon: 'User',
            items: [
              {
                id: 'board-identity-default',
                label: '默认身份',
                endContent: !activeIdentity ? <Glyph name="Check" /> : undefined,
                onClick: () => onChangeScenario(menu.boardId, { identity: null }),
              },
              ...identities.map((/** @type {any} */ entry) => ({
                id: 'board-identity-' + entry.id,
                label: entry.configured ? entry.name : `${entry.name}（未配凭据）`,
                endContent: activeIdentity === entry.id ? <Glyph name="Check" /> : undefined,
                onClick: () => onChangeScenario(menu.boardId, { identity: entry.id }),
              })),
            ],
          });
        }
        if (mocks.length > 0 || activeMock) {
          scenarioGroup.push({
            id: 'board-switch-mock',
            label: '接口模拟',
            icon: 'Activity',
            items: [
              {
                id: 'board-mock-none',
                label: '无（真实接口）',
                endContent: !activeMock ? <Glyph name="Check" /> : undefined,
                onClick: () => onChangeScenario(menu.boardId, { mock: null }),
              },
              ...mocks.map((/** @type {any} */ entry) => ({
                id: 'board-mock-' + entry.id,
                label: entry.name,
                endContent: activeMock === entry.id ? <Glyph name="Check" /> : undefined,
                onClick: () => onChangeScenario(menu.boardId, { mock: entry.id }),
              })),
            ],
          });
        }
      }
      groups = [expandGroup, navGroup, scenarioGroup, organizeGroup, guideItems, dangerGroup];
    }
  } else {
    groups = [
      [
        ...(onCreateGroup ? [{
          id: 'canvas-create-group',
          label: '新建分组',
          icon: 'SquareDashed',
          onClick: () => onCreateGroup({ clientX: menu?.x, clientY: menu?.y }),
        }] : []),
        ...(onAutoArrange ? [{
          id: 'canvas-auto-arrange',
          label: '自动整理',
          icon: 'LayoutGrid',
          onClick: () => onAutoArrange({ kind: 'scene' }),
        }] : []),
      ],
      [
        {
          id: 'canvas-refresh-scene',
          label: refreshingScene ? '正在刷新当前场景…' : '刷新当前场景画板',
          icon: 'RefreshCw',
          isDisabled: refreshingScene || !onRefreshScene,
          onClick: () => { void onRefreshScene?.(); },
        },
        {
          id: 'canvas-refresh-all',
          label: '全局刷新',
          icon: 'RefreshCw',
          onClick: reloadAll,
        },
        ...(onOpenExternal ? [{
          id: 'canvas-open-external',
          label: '在系统浏览器打开',
          icon: 'Globe',
          onClick: () => { void onOpenExternal(); },
        }] : [{
          id: 'canvas-open-new-tab',
          label: '在新标签页打开画布',
          icon: 'ExternalLink',
          onClick: () => { window.open(window.location.href, '_blank', 'noopener,noreferrer'); },
        }]),
      ],
      guideItems,
      [
        {
          id: 'canvas-background',
          label: '画布背景',
          icon: 'Palette',
          items: getCanvasBgPresetsForMode(themeMode).map((/** @type {any} */ preset) => ({
            id: 'canvas-bg-' + preset.id,
            label: preset.label,
            icon: <span className="canvas-bg-swatch" data-canvas-bg-swatch={preset.id} aria-hidden="true" />,
            endContent: resolveCanvasBgForMode(canvasBg, themeMode) === preset.id ? <Glyph name="Check" /> : undefined,
            onClick: () => setCanvasBg(preset.id),
          })),
        },
      ],
    ];
  }

  return joinMenuGroups(groups).map((/** @type {any} */ item) =>
    typeof item.icon === 'string' ? { ...item, icon: <Glyph name={item.icon} /> } : item);
}

export function BoardContext(/** @type {any} */ {
  area,
  onFocusBoard,
  onRefreshScene,
  refreshingScene = false,
  onRefreshAll,
  onOpenExternal = null,
  onExpandElement,
  onExpandBranches: _onExpandBranches = null,
  expandingElement = false,
  onCreateGroup,
  onAutoArrange,
  onDeleteBoards,
  onInspectSection,
  onDissolveSection,
  onDeleteSection,
  selectedBoardIds = [],
  selectedBoardCount = 0,
  guides,
  bridges,
  sources,
  data,
  runtime,
  propertyHistory,
  canManageScenarios = true,
  children,
}) {
  const [menu, setMenu] = useState(/** @type {any} */ (null));
  const canvasBg = useSyncExternalStore(subscribePreferences, getCanvasBg, getServerCanvasBg);
  const dataRef = React.useRef(data);
  dataRef.current = data;
  const themeMode = useSyncExternalStore(subscribeTheme, getThemeMode, getServerThemeMode);
  useBridgeUpdates(bridges);
  useEffect(() => {
    const plane = area.current;
    const context = (/** @type {any} */ event) => {
      if (event.defaultPrevented) return;
      const kind = contextKind(event.target);
      if (event.shiftKey || kind === 'native') {
        if (event.shiftKey || !event.target.closest?.('.canvas-controls')) event.stopPropagation();
        return;
      }
      if (document.activeElement === document.body) plane.focus({ preventScroll: true });
      const guideId = event.target.closest('[data-guide-id]')?.dataset.guideId;
      const boardEl = event.target.closest('[data-board]');
      const boardId = boardEl?.dataset.board;
      const sectionId = !guideId && !boardId ? event.target.closest('[data-section]')?.dataset.section : undefined;
      const expandableElement = boardId && !guideId ? consumeContextMenuExpandableElement(event) : null;
      const targetBoardItem = boardId && !guideId
        ? (dataRef.current?.canvas?.scenes?.find((/** @type {any} */ scene) => scene.id === boardId) ?? null)
        : null;
      const nativeTarget = targetBoardItem?.source?.kind === 'native-app'
        ? hitTestNativeContextTarget(targetBoardItem, event, boardEl)
        : null;
      flushSync(() => setMenu({ boardId, guideId, sectionId, x: event.clientX, y: event.clientY, expandableElement, nativeTarget }));
    };
    const keyboard = (/** @type {any} */ event) => {
      if (event.defaultPrevented || composingEvent(event) || contextKind(event.target) === 'native' ||
          (event.key !== 'ContextMenu' && !(event.key === 'F10' && event.shiftKey))) return;
      const rect = event.target.getBoundingClientRect();
      event.preventDefault();
      event.stopPropagation();
      event.target.dispatchEvent(new MouseEvent('contextmenu', {
        bubbles: true, cancelable: true, clientX: rect.left, clientY: rect.bottom, button: 2,
      }));
    };
    plane.addEventListener('contextmenu', context, true);
    plane.addEventListener('keydown', keyboard, true);
    return () => {
      plane.removeEventListener('contextmenu', context, true);
      plane.removeEventListener('keydown', keyboard, true);
    };
  }, [area]);
  const add = (/** @type {any} */ axis) => {
    const rect = area.current.getBoundingClientRect();
    guides.add(axis, menu?.x ?? rect.left + rect.width / 2, menu?.y ?? rect.top + rect.height / 2);
  };
  const frame = bridges.get(menu?.boardId);
  const stack = bridges.getStack?.(menu?.boardId);
  const openUrl = menu?.boardId ? resolveBoardOpenUrl(sources?.get(menu.boardId), frame) : null;
  const navigate = (/** @type {any} */ action) => {
    if (action === 'back') {
      bridges.back(menu.boardId);
      return;
    }
    if (action === 'reload') {
      const targetId = menu.boardId;
      void notifyBoardReloadEpoch(targetId, { isPublicReview: Boolean(bridges?.isPublicReview) }).finally(() => {
        bridges.invalidateSnapshots?.(targetId);
        if (frame?.ready) void disposeQuietly(frame.request(BRIDGE_COMMANDS.NAVIGATE, { action }));
        else frame?.reload();
      });
      return;
    }
    if (frame?.ready) void disposeQuietly(frame.request(BRIDGE_COMMANDS.NAVIGATE, { action }));
  };
  const reloadAll = () => {
    const boardIds = new Set([...(sources?.keys?.() ?? [])]);
    for (const [id] of bridges.entries()) boardIds.add(id);
    const isPublic = Boolean(bridges?.isPublicReview);
    void Promise.allSettled([...boardIds].map((/** @type {any} */ id) => notifyBoardReloadEpoch(id, { isPublicReview: isPublic }))).finally(() => {
      for (const [_id, targetFrame] of bridges.entries()) {
        if (targetFrame?.ready) void disposeQuietly(targetFrame.request(BRIDGE_COMMANDS.NAVIGATE, { action: 'reload' }));
        else targetFrame?.reload?.();
      }
      for (const id of boardIds) bridges.invalidateSnapshots?.(id);
      onRefreshAll?.();
    });
  };
  const boardItem = menu?.boardId ? (data?.canvas?.scenes?.find((/** @type {any} */ scene) => scene.id === menu.boardId) ?? null) : null;
  const onChangeScenario = canManageScenarios && propertyHistory && data?.etags?.canvas ? (/** @type {any} */ targetId, /** @type {any} */ change) => {
    if (propertyHistory.pending) return;
    const targetItem = data.canvas?.scenes?.find((/** @type {any} */ scene) => scene.id === targetId);
    if (!targetItem) return;
    const dataPatch = buildScenarioDataPatch(targetItem.data, change);
    if (!dataPatch) return;
    void propertyHistory.save({ scene: targetId }, { data: dataPatch }, { item: targetItem, etag: data.etags.canvas }).then((/** @type {any} */ res) => {
      if (!res?.ok) propertyHistory.report(res);
    });
  } : null;
  const items = buildBoardContextItems({
    menu,
    frame,
    stack,
    openUrl,
    guides,
    canvasBg,
    themeMode,
    refreshingScene,
    onRefreshScene,
    onOpenExternal,
    onFocusBoard,
    onExpandElement,
    expandingElement,
    onCreateGroup,
    onAutoArrange,
    onDeleteBoards,
    onInspectSection,
    onDissolveSection,
    onDeleteSection,
    selectedBoardIds,
    selectedBoardCount,
    sources,
    boardItem,
    identities: runtime?.identities ?? [],
    mocks: runtime?.mocks ?? [],
    onChangeScenario,
    navigate,
    reloadAll,
    addGuide: add,
    setCanvasBg: (/** @type {any} */ id) => preferencesStore?.setCanvasBg(id),
  });
  return <ContextMenu label="画板操作" menuWidth={180} size="sm"
    onOpenChange={(/** @type {any} */ open) => {
      if (!open) setMenu((/** @type {any} */ prev) => (prev?.expandableElement || prev?.nativeTarget ? { ...prev, expandableElement: null, nativeTarget: null } : prev));
    }}
    items={items}>{children}</ContextMenu>;
}
