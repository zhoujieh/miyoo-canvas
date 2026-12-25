import React, { useEffect, useState, useSyncExternalStore } from 'react';
import { BRIDGE_COMMANDS } from '@miyoo/schema/bridge-messages';
import { isLiveWebLikeSource } from '@miyoo/schema/surface-model';
import { Glyph, MorphGlyph } from '../ui/icons';
import { flushSync } from 'react-dom';
import { ContextMenu } from '../ui/controls';
import { contextKind } from '../canvas/canvas-guides.mjs';
import { composingEvent } from '../review/review-tools';
import { CANVAS_BG_PRESETS } from '../workspace/canvas-background.mjs';
import { preferencesStore } from '../workspace/preferences.mjs';
import { consumeContextMenuExpandableElement } from '../flow/expand-board-model.mjs';
import { useBridgeUpdates } from './board-bridge';
import { openBoardInNewTab, resolveBoardOpenUrl } from './board-open-url.mjs';
import { notifyBoardReloadEpoch } from '../workspace/use-board-refresh';
import { buildScenarioDataPatch } from './board-scenario-section';

const subscribePreferences = listener => (preferencesStore ? preferencesStore.subscribe(listener) : () => {});
const getCanvasBg = () => (preferencesStore ? preferencesStore.getSnapshot().canvasBg : 'default');
const getServerCanvasBg = () => 'default';

function joinMenuGroups(groups) {
  const nonEmpty = groups.filter(group => Array.isArray(group) && group.length > 0);
  const out = [];
  for (let i = 0; i < nonEmpty.length; i++) {
    if (i > 0) out.push({ type: 'divider' });
    out.push(...nonEmpty[i]);
  }
  return out;
}

export function buildBoardContextItems({
  menu,
  frame,
  stack,
  openUrl,
  guides,
  canvasBg,
  refreshingScene = false,
  onRefreshScene,
  onFocusBoard,
  onExpandElement,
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
    const canExpandTarget = Boolean(
      menu?.expandableElement?.expandable
      && menu?.expandableElement?.selector
      && frame?.request
      && onExpandElement,
    );
    const expandGroup = canExpandTarget ? [{
      id: 'expand-board-element',
      label: '展开为新画板',
      icon: 'Sparkles',
      isDisabled: expandingElement,
      onClick: () => {
        void onExpandElement({
          frame,
          element: menu.expandableElement,
          selectedPage: {
            sceneId: menu.boardId,
            route: frame?.state?.route ?? sources?.get(menu.boardId)?.path ?? '/',
          },
        });
      },
    }] : [];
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
            ...identities.map(entry => ({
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
            ...mocks.map(entry => ({
              id: 'board-mock-' + entry.id,
              label: entry.name,
              endContent: activeMock === entry.id ? <Glyph name="Check" /> : undefined,
              onClick: () => onChangeScenario(menu.boardId, { mock: entry.id }),
            })),
          ],
        });
      }
    }
    const dangerGroup = onDeleteBoards ? [{
      id: 'board-delete',
      label: isMulti ? '删除所选画板' : '删除画板',
      icon: 'Trash2',
      onClick: () => onDeleteBoards(targetBoardIds),
    }] : [];
    groups = [expandGroup, navGroup, scenarioGroup, organizeGroup, guideItems, dangerGroup];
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
      ],
      guideItems,
      [
        {
          id: 'canvas-background',
          label: '画布背景',
          icon: 'Palette',
          items: CANVAS_BG_PRESETS.map(preset => ({
            id: 'canvas-bg-' + preset.id,
            label: preset.label,
            icon: <span className="canvas-bg-swatch" data-canvas-bg-swatch={preset.id} aria-hidden="true" />,
            endContent: canvasBg === preset.id ? <Glyph name="Check" /> : undefined,
            onClick: () => setCanvasBg(preset.id),
          })),
        },
      ],
    ];
  }

  return joinMenuGroups(groups).map(item =>
    typeof item.icon === 'string' ? { ...item, icon: <Glyph name={item.icon} /> } : item);
}

export function BoardContext({
  area,
  onFocusBoard,
  onRefreshScene,
  refreshingScene = false,
  onRefreshAll,
  onExpandElement,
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
  const [menu, setMenu] = useState(null);
  const canvasBg = useSyncExternalStore(subscribePreferences, getCanvasBg, getServerCanvasBg);
  useBridgeUpdates(bridges);
  useEffect(() => {
    const plane = area.current;
    const context = event => {
      if (event.defaultPrevented) return;
      const kind = contextKind(event.target);
      if (event.shiftKey || kind === 'native') {
        event.stopPropagation();
        return;
      }
      if (document.activeElement === document.body) plane.focus({ preventScroll: true });
      const guideId = event.target.closest('[data-guide-id]')?.dataset.guideId;
      const boardId = event.target.closest('[data-board]')?.dataset.board;
      const sectionId = !guideId && !boardId ? event.target.closest('[data-section]')?.dataset.section : undefined;
      const expandableElement = boardId && !guideId ? consumeContextMenuExpandableElement(event) : null;
      flushSync(() => setMenu({ boardId, guideId, sectionId, x: event.clientX, y: event.clientY, expandableElement }));
    };
    const keyboard = event => {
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
  const add = axis => {
    const rect = area.current.getBoundingClientRect();
    guides.add(axis, menu?.x ?? rect.left + rect.width / 2, menu?.y ?? rect.top + rect.height / 2);
  };
  const frame = bridges.get(menu?.boardId);
  const stack = bridges.getStack?.(menu?.boardId);
  const openUrl = menu?.boardId ? resolveBoardOpenUrl(sources?.get(menu.boardId), frame) : null;
  const navigate = action => {
    if (action === 'back') {
      bridges.back(menu.boardId);
      return;
    }
    if (action === 'reload') {
      const targetId = menu.boardId;
      void notifyBoardReloadEpoch(targetId, { isPublicReview: Boolean(bridges?.isPublicReview) }).finally(() => {
        bridges.invalidateSnapshots?.(targetId);
        if (frame?.ready) void frame.request(BRIDGE_COMMANDS.NAVIGATE, { action }).catch(() => {});
        else frame?.reload();
      });
      return;
    }
    if (frame?.ready) void frame.request(BRIDGE_COMMANDS.NAVIGATE, { action }).catch(() => {});
  };
  const reloadAll = () => {
    const boardIds = new Set([...(sources?.keys?.() ?? [])]);
    for (const [id] of bridges.entries()) boardIds.add(id);
    const isPublic = Boolean(bridges?.isPublicReview);
    void Promise.allSettled([...boardIds].map(id => notifyBoardReloadEpoch(id, { isPublicReview: isPublic }))).finally(() => {
      for (const [id, targetFrame] of bridges.entries()) {
        if (targetFrame?.ready) void targetFrame.request(BRIDGE_COMMANDS.NAVIGATE, { action: 'reload' }).catch(() => {});
        else targetFrame?.reload?.();
      }
      for (const id of boardIds) bridges.invalidateSnapshots?.(id);
      onRefreshAll?.();
    });
  };
  const boardItem = menu?.boardId ? (data?.canvas?.scenes?.find(scene => scene.id === menu.boardId) ?? null) : null;
  const onChangeScenario = canManageScenarios && propertyHistory && data?.etags?.canvas ? (targetId, change) => {
    if (propertyHistory.pending) return;
    const targetItem = data.canvas?.scenes?.find(scene => scene.id === targetId);
    if (!targetItem) return;
    const dataPatch = buildScenarioDataPatch(targetItem.data, change);
    if (!dataPatch) return;
    void propertyHistory.save({ scene: targetId }, { data: dataPatch }, { item: targetItem, etag: data.etags.canvas }).then(res => {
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
    refreshingScene,
    onRefreshScene,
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
    setCanvasBg: id => preferencesStore?.setCanvasBg(id),
  });
  return <ContextMenu label="画板操作" menuWidth={180} size="sm"
    onOpenChange={open => {
      if (!open) setMenu(prev => (prev?.expandableElement ? { ...prev, expandableElement: null } : prev));
    }}
    items={items}>{children}</ContextMenu>;
}
