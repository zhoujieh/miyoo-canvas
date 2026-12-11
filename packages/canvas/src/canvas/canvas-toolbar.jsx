import React from 'react';
import { Glyph } from '../ui/icons';
import { Button, DropdownMenu, KbdCombo } from '../ui/controls';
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

function ModeTool({ label, shortcut, selected, icon, onClick }) {
  return <ShortcutTooltip label={label} shortcut={shortcut} keepFocus>
    <ToolButton label={label} aria-keyshortcuts={shortcut} selected={selected} icon={icon} onClick={onClick} />
  </ShortcutTooltip>;
}

function AnnotationTool({ mode, mobile, onMode, onOpenReview }) {
  const active = mode === 'comment';
  if (mobile && !active) {
    return <DropdownMenu placement="start" alignment="center" presentation="popover"
      renderTrigger={trigger => <ToolButton {...trigger} label="标注" icon="MessageSquarePlus" />}
      items={[
        { id: 'add-annotation', label: '添加标注', onClick: () => onMode('comment') },
        { id: 'view-review', label: '查看评审', onClick: onOpenReview },
      ]} />;
  }
  return <ModeTool label={mobile ? '退出标注' : '添加标注'} shortcut="C" selected={active} icon="MessageSquarePlus"
    onClick={() => onMode(active ? 'preview' : 'comment')} />;
}

export function CanvasToolbar({ onZoomCommand, onFocus, mode, onMode, mobile, inspectorOpen, onToggleInspector, onOpenReview, overlays = true, onToggleOverlays }) {
  const inspectorLabel = mobile ? '打开检查器' : '属性 / 修改单';
  const overlaysLabel = mobile
    ? (overlays ? '隐藏连线和标注气泡' : '显示连线和标注气泡')
    : (overlays ? '隐藏侧栏和画布辅助内容' : '显示侧栏和画布辅助内容');
  return <section className="canvas-controls" data-viewport-edge="right" data-canvas-controls="" aria-label="画布工具">
    <ToolCapsule groups={[{ id: 'mode', label: '模式', actions: <>
      <ModeTool label="预览 / 抓手" shortcut="Z" selected={mode === 'preview'} icon="Hand" onClick={() => onMode('preview')} />
      <ModeTool label="编辑元素" shortcut="V" selected={mode === 'edit'} icon="MousePointer2"
        onClick={() => onMode(mode === 'edit' ? 'preview' : 'edit')} />
      <AnnotationTool mode={mode} mobile={mobile} onMode={onMode} onOpenReview={onOpenReview} />
    </> }, { id: 'view', label: '视图', actions: <>
      <ShortcutTooltip label="显示全部" shortcut={['⌘', '0']} keepFocus>
        <ToolButton label="显示全部" aria-keyshortcuts="Meta+0" icon="Scan" onClick={() => onZoomCommand('zoom-fit')} />
      </ShortcutTooltip>
      <ToolButton label="聚焦当前页面" icon="Focus" disabled={!onFocus} onClick={onFocus} />
      <ShortcutTooltip label={overlaysLabel} shortcut={['⌘', '.']} keepFocus>
        <ToolButton label={overlaysLabel} aria-keyshortcuts="Meta+. Tab"
          icon={overlays ? 'Eye' : 'EyeOff'} selected={!overlays} onClick={onToggleOverlays} />
      </ShortcutTooltip>
    </> }, { id: 'panel', label: '面板', actions: <>
      <ToolButton label={inspectorLabel} aria-expanded={inspectorOpen}
        aria-controls={mobile ? undefined : 'canvas-inspector'} icon="PanelRight" onClick={onToggleInspector} />
      {!mobile && <ToolButton label="查看评审" icon="MessagesSquare" onClick={onOpenReview} />}
    </> }]} />
  </section>;
}
