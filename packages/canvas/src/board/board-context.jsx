import React, { useEffect, useState, useSyncExternalStore } from 'react';
import { BRIDGE_COMMANDS } from '@miyoo/schema/bridge-messages';
import { Glyph, MorphGlyph } from '../ui/icons';
import { flushSync } from 'react-dom';
import { ContextMenu } from '../ui/controls';
import { contextKind } from '../canvas/canvas-guides.mjs';
import { composingEvent } from '../review/review-tools';
import { CANVAS_BG_PRESETS } from '../workspace/canvas-background.mjs';
import { preferencesStore } from '../workspace/preferences.mjs';
import { useBridgeUpdates } from './board-bridge';
import { openBoardInNewTab, resolveBoardOpenUrl } from './board-open-url.mjs';

const subscribePreferences = listener => (preferencesStore ? preferencesStore.subscribe(listener) : () => {});
const getCanvasBg = () => (preferencesStore ? preferencesStore.getSnapshot().canvasBg : 'default');
const getServerCanvasBg = () => 'default';

export function BoardContext({ area, onFocusBoard, onRefreshScene, refreshingScene = false, onRefreshAll, guides, bridges, sources, children }) {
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
      flushSync(() => setMenu({ boardId, guideId, x: event.clientX, y: event.clientY }));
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
  const guideItems = [
    { label: '添加竖向辅助线', icon: 'SeparatorVertical', onClick: () => add('x') },
    { label: '添加横向辅助线', icon: 'SeparatorHorizontal', onClick: () => add('y') },
    ...(guides.state.lines.length ? [
      { id: 'guide-visibility', label: guides.state.visible ? '隐藏辅助线' : '显示辅助线',
        icon: <MorphGlyph kind="visibility" name={guides.state.visible ? 'EyeOff' : 'Eye'} />, onClick: guides.toggle },
      { label: '清空辅助线', icon: 'Eraser', onClick: guides.clear },
    ] : []),
  ];
  const prefix = [];
  const frame = bridges.get(menu?.boardId);
  const stack = bridges.getStack?.(menu?.boardId);
  const stackBackDisabled = stack?.stackActive ? stack.depth <= 1 && !frame?.resumedRoute : !frame?.ready;
  const openUrl = menu?.boardId ? resolveBoardOpenUrl(sources?.get(menu.boardId), frame) : null;
  const navigate = action => {
    if (action === 'back') {
      bridges.back(menu.boardId);
      return;
    }
    if (action === 'reload') bridges.invalidateSnapshots?.(menu.boardId);
    if (frame?.ready) void frame.request(BRIDGE_COMMANDS.NAVIGATE, { action }).catch(() => {});
    else if (action === 'reload') frame?.reload();
  };
  if (menu?.guideId) prefix.push({ label: '删除此辅助线', icon: 'X', onClick: () => guides.remove(menu.guideId) });
  else if (menu?.boardId) prefix.push(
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
  );
  const reloadAll = () => {
    const boardIds = new Set([...(sources?.keys?.() ?? [])]);
    for (const [id, targetFrame] of bridges.entries()) {
      boardIds.add(id);
      if (targetFrame?.ready) void targetFrame.request(BRIDGE_COMMANDS.NAVIGATE, { action: 'reload' }).catch(() => {});
      else targetFrame?.reload?.();
    }
    for (const id of boardIds) bridges.invalidateSnapshots?.(id);
    onRefreshAll?.();
  };
  const canvasItems = !menu?.boardId && !menu?.guideId ? [{
    type: 'divider',
  }, {
    id: 'canvas-refresh-scene',
    label: refreshingScene ? '正在刷新当前场景…' : '刷新当前场景画板',
    icon: 'RefreshCw',
    isDisabled: refreshingScene || !onRefreshScene,
    onClick: () => { void onRefreshScene?.(); },
  }, {
    id: 'canvas-refresh-all',
    label: '全局刷新',
    icon: 'RefreshCw',
    onClick: reloadAll,
  }, {
    id: 'canvas-background',
    label: '画布背景',
    icon: 'Palette',
    items: CANVAS_BG_PRESETS.map(preset => ({
      id: 'canvas-bg-' + preset.id,
      label: preset.label,
      icon: <span className="canvas-bg-swatch" data-canvas-bg-swatch={preset.id} aria-hidden="true" />,
      endContent: canvasBg === preset.id ? <Glyph name="Check" /> : undefined,
      onClick: () => preferencesStore?.setCanvasBg(preset.id),
    })),
  }] : [];
  const items = [...prefix, ...(prefix.length ? [{ type: 'divider' }] : []), ...guideItems, ...canvasItems].map(item =>
    typeof item.icon === 'string' ? { ...item, icon: <Glyph name={item.icon} /> } : item);
  return <ContextMenu label="画板操作" menuWidth={180} size="sm"
    items={items}>{children}</ContextMenu>;
}
