import React from 'react';
import { Button, DropdownMenu, Icon, Kbd } from './ui/controls';
import { ShortcutTooltip } from './shortcut-tooltip';
import { ChevronDown, Focus, Hand, MessageSquarePlus, MessagesSquare, MousePointer2, PanelRight, Scan } from 'lucide-react';
import { ToolButton, ToolCapsule } from './ui';

const zoomOptions = [25, 50, 75, 100, 125, 150, 200];
const zoomCommands = [
  { id: 'zoom-in', label: '放大', keys: '⌘+plus' },
  { id: 'zoom-out', label: '缩小', keys: '⌘+-' },
  { id: 'zoom-fit', label: '显示全部', keys: '⌘+0' },
];

export function ZoomMenu({ percent, onZoom, onZoomCommand }) {
  return <DropdownMenu placement="above" alignment="center" presentation="popover"
    renderTrigger={trigger => <Button {...trigger} className="workspace-pill workspace-zoom" size="sm" variant="ghost"
      label="画布缩放" endContent={<Icon icon={ChevronDown} />}>{percent}%</Button>}
    items={[
      ...zoomCommands.map(({ id, label, keys }) => ({
        id, label, onClick: () => onZoomCommand(id), endContent: <Kbd keys={keys} />,
      })),
      { type: 'divider' },
      ...zoomOptions.map(option => ({
        id: String(option), label: `${option}%`, onClick: () => onZoom(option / 100),
        endContent: option === percent ? <Icon icon="check" /> : undefined,
      })),
    ]} />;
}

function ModeTool({ label, shortcut, selected, icon, onClick }) {
  return <ShortcutTooltip label={label} shortcut={shortcut} keepFocus>
    <ToolButton label={label} shortcut={shortcut} aria-keyshortcuts={shortcut} selected={selected} icon={icon} onClick={onClick} />
  </ShortcutTooltip>;
}

function AnnotationTool({ mode, mobile, onMode, onOpenReview }) {
  const active = mode === 'comment';
  if (mobile && !active) {
    return <DropdownMenu placement="start" alignment="center" presentation="popover"
      renderTrigger={trigger => <ToolButton {...trigger} label="标注" shortcut="C" icon={MessageSquarePlus} />}
      items={[
        { id: 'add-annotation', label: '添加标注', onClick: () => onMode('comment') },
        { id: 'view-review', label: '查看评审', onClick: onOpenReview },
      ]} />;
  }
  return <ModeTool label={mobile ? '退出标注' : '添加标注'} shortcut="C" selected={active} icon={MessageSquarePlus}
    onClick={() => onMode(active ? 'preview' : 'comment')} />;
}

export function CanvasToolbar({ onZoomCommand, onFocus, mode, onMode, mobile, inspectorOpen, onToggleInspector, onOpenReview }) {
  const inspectorLabel = mobile ? '打开检查器' : '属性 / 修改单';
  return <section className="canvas-controls" data-viewport-edge="right" data-canvas-controls="" aria-label="画布工具">
    <ToolCapsule groups={[{ id: 'mode', label: '模式', actions: <>
      <ModeTool label="预览 / 抓手" shortcut="Z" selected={mode === 'preview'} icon={Hand} onClick={() => onMode('preview')} />
      <ModeTool label="编辑元素" shortcut="V" selected={mode === 'edit'} icon={MousePointer2}
        onClick={() => onMode(mode === 'edit' ? 'preview' : 'edit')} />
      <AnnotationTool mode={mode} mobile={mobile} onMode={onMode} onOpenReview={onOpenReview} />
    </> }, { id: 'view', label: '视图', actions: <>
      <ToolButton label="显示全部" shortcut="⌘0" aria-keyshortcuts="Meta+0" icon={Scan} onClick={() => onZoomCommand('zoom-fit')} />
      <ToolButton label="聚焦当前页面" icon={Focus} disabled={!onFocus} onClick={onFocus} />
    </> }, { id: 'panel', label: '面板', actions: <>
      <ToolButton label={inspectorLabel} aria-expanded={inspectorOpen}
        aria-controls={mobile ? undefined : 'canvas-inspector'} icon={PanelRight} onClick={onToggleInspector} />
      {!mobile && <ToolButton label="查看评审" icon={MessagesSquare} onClick={onOpenReview} />}
    </> }]} />
  </section>;
}
