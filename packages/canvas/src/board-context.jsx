import React, { useEffect, useState } from 'react';
import { flushSync } from 'react-dom';
import { ContextMenu } from '@astryxdesign/core/ContextMenu';
import { Focus, SeparatorVertical, SeparatorHorizontal, EyeOff, Eye, X, Eraser } from 'lucide-react';
import { contextKind } from './canvas-guides.mjs';

export function BoardContext({ area, onFocusBoard, guides, children }) {
  const [menu, setMenu] = useState(null);
  useEffect(() => {
    const plane = area.current;
    const context = event => {
      if (event.defaultPrevented) return;
      const kind = contextKind(event.target);
      if (kind === 'native') {
        event.stopPropagation();
        return;
      }
      const guideId = event.target.closest('[data-guide-id]')?.dataset.guideId;
      const boardId = event.target.closest('[data-board]')?.dataset.board;
      flushSync(() => setMenu({ boardId, guideId, x: event.clientX, y: event.clientY }));
    };
    const keyboard = event => {
      if (event.key !== 'ContextMenu' && !(event.key === 'F10' && event.shiftKey)) return;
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
    { label: '添加竖向辅助线', icon: SeparatorVertical, onClick: () => add('x') },
    { label: '添加横向辅助线', icon: SeparatorHorizontal, onClick: () => add('y') },
    ...(guides.state.lines.length ? [
      { label: guides.state.visible ? '隐藏辅助线' : '显示辅助线', icon: guides.state.visible ? EyeOff : Eye, onClick: guides.toggle },
      { label: '清空辅助线', icon: Eraser, onClick: guides.clear },
    ] : []),
  ];
  const prefix = [];
  if (menu?.boardId) prefix.push({ label: '聚焦此画板', icon: Focus, onClick: () => onFocusBoard(menu.boardId) });
  if (menu?.guideId) prefix.push({ label: '删除此辅助线', icon: X, onClick: () => guides.remove(menu.guideId) });
  return <ContextMenu label="画板操作" menuWidth={180} size="sm"
    items={[...prefix, ...(prefix.length ? [{ type: 'divider' }] : []), ...guideItems]}>{children}</ContextMenu>;
}
