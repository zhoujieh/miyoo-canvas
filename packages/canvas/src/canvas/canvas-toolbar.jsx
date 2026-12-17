import React from 'react';
import { Glyph } from '../ui/icons';
import { Button, DropdownMenu, KbdCombo } from '../ui/controls';
import { Tooltip } from '../ui/controls';
import { ShortcutTooltip } from '../workspace/shortcut-tooltip';
import { ToolButton, ToolCapsule } from '../ui';

const zoomOptions = [25, 50, 75, 100, 125, 150, 200];
const zoomCommands = [
  { id: 'zoom-in', label: '放大', keys: ['⌘', '+'] },
  { id: 'zoom-out', label: '缩小', keys: ['⌘', '−'] },
  { id: 'zoom-fit', label: '显示全部', keys: ['⌘', '0'] },
];

export function ZoomMenu({ percent, onZoom, onZoomCommand }) {
  return <DropdownMenu placement="above" alignment="center" presentation="popover"
    renderTrigger={trigger => <Button {...trigger} className="workspace-pill workspace-zoom" size="sm" variant="ghost"
      label="画布缩放" endContent={<Glyph name="ChevronDown" />}>{percent}%</Button>}
    items={[
      ...zoomCommands.map(({ id, label, keys }) => ({
        id, label, onClick: () => onZoomCommand(id), endContent: <KbdCombo keys={keys} />,
      })),
      { type: 'divider' },
      ...zoomOptions.map(option => ({
        id: String(option), label: `${option}%`, onClick: () => onZoom(option / 100),
        endContent: option === percent ? <Glyph name="Check" /> : undefined,
      })),
    ]} />;
}

function ModeTool({ label, shortcut, ariaKeyShortcuts = shortcut, selected, icon, pathAnimate, onClick }) {
  return <ShortcutTooltip label={label} shortcut={shortcut} placement="start">
    <ToolButton label={label} aria-keyshortcuts={ariaKeyShortcuts} selected={selected} icon={icon}
      pathAnimate={pathAnimate} onClick={onClick} />
  </ShortcutTooltip>;
}

export function CanvasToolbar({
  onZoomCommand,
  onFocus,
  mode,
  onMode,
  spacePanning = false,
  mobile,
  overlays = true,
  onToggleOverlays,
  changeSheetTrigger = null,
}) {
  const overlaysLabel = mobile
    ? (overlays ? '隐藏连线和标注气泡' : '显示连线和标注气泡')
    : (overlays ? '隐藏侧栏和画布辅助内容' : '显示侧栏和画布辅助内容');
  const groups = [
    ...(changeSheetTrigger ? [{ id: 'changes', label: '修改单与 Agent', actions: changeSheetTrigger }] : []),
    { id: 'mode', label: '模式', actions: <>
      <ModeTool label="预览 / 抓手" shortcut="␣" ariaKeyShortcuts="Space" selected={Boolean(spacePanning)}
        icon="Hand" pathAnimate onClick={() => onMode('preview')} />
      <ModeTool label="属性编辑" shortcut="V" selected={!spacePanning && mode === 'edit'} icon="MousePointer2"
        pathAnimate onClick={() => onMode(mode === 'edit' ? 'preview' : 'edit')} />
      <ModeTool label="文本" shortcut="T" selected={!spacePanning && mode === 'text'} icon="Type"
        pathAnimate onClick={() => onMode(mode === 'text' ? 'preview' : 'text')} />
      <ModeTool label={mobile && mode === 'comment' ? '退出标注' : '添加标注'} shortcut="C"
        selected={!spacePanning && mode === 'comment'} icon="MessageSquarePlus" pathAnimate
        onClick={() => onMode(mode === 'comment' ? 'preview' : 'comment')} />
    </> },
    { id: 'view', label: '视图', actions: <>
      <ShortcutTooltip label="显示全部" shortcut={['⌘', '0']} placement="start">
        <ToolButton label="显示全部" aria-keyshortcuts="Meta+0" icon="Scan" pathAnimate
          onClick={() => onZoomCommand('zoom-fit')} />
      </ShortcutTooltip>
      <Tooltip focusTrigger="always" hasHoverIndication={false} placement="start" content="聚焦当前页面">
        <ToolButton label="聚焦当前页面" icon="Focus" pathAnimate disabled={!onFocus} onClick={onFocus} />
      </Tooltip>
      <ShortcutTooltip label={overlaysLabel} shortcut={['⌘', '.']} placement="start">
        <ToolButton label={overlaysLabel} aria-keyshortcuts="Meta+. Tab"
          icon={overlays ? 'Eye' : 'EyeOff'} morph pathAnimate selected={!overlays}
          onMouseDown={event => {
            if (document.activeElement?.matches('textarea, input, [contenteditable="true"]')) event.preventDefault();
          }} onClick={onToggleOverlays} />
      </ShortcutTooltip>
    </> },
  ];
  return <section className="canvas-controls" data-viewport-edge="right" data-canvas-controls="" aria-label="画布工具">
    <ToolCapsule groups={groups} />
  </section>;
}
