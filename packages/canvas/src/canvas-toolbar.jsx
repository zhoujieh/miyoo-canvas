import React from 'react';
import { Button } from '@astryxdesign/core/Button';
import { Divider } from '@astryxdesign/core/Divider';
import { DropdownMenu } from '@astryxdesign/core/DropdownMenu';
import { Icon } from '@astryxdesign/core/Icon';
import { IconButton } from '@astryxdesign/core/IconButton';
import { Kbd } from '@astryxdesign/core/Kbd';
import { VStack } from '@astryxdesign/core/VStack';
import { ShortcutTooltip } from './shortcut-tooltip';
import { ChevronDown, Focus, Hand, MessageSquarePlus, MessagesSquare, MousePointer2, PanelRight, Scan } from 'lucide-react';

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
  return <ShortcutTooltip label={label} shortcut={shortcut}>
    <IconButton size="md" variant={selected ? 'secondary' : 'ghost'} label={label}
      aria-keyshortcuts={shortcut} aria-pressed={selected} icon={<Icon icon={icon} />} onClick={onClick} />
  </ShortcutTooltip>;
}

function AnnotationTool({ mode, mobile, onMode, onOpenReview }) {
  const active = mode === 'comment';
  if (mobile && !active) {
    return <DropdownMenu placement="start" alignment="center" presentation="popover"
      renderTrigger={trigger => <IconButton {...trigger} size="md" variant="ghost" label="标注"
        icon={<Icon icon={MessageSquarePlus} />} />}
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
  return <section className="canvas-controls workspace-pill" data-viewport-edge="right" data-canvas-controls="" aria-label="画布工具">
    <VStack gap={0.5} align="center" role="group" aria-label="画布工具">
      <ModeTool label="预览 / 抓手" shortcut="Z" selected={mode === 'preview'} icon={Hand} onClick={() => onMode('preview')} />
      <ModeTool label="编辑元素" shortcut="V" selected={mode === 'edit'} icon={MousePointer2}
        onClick={() => onMode(mode === 'edit' ? 'preview' : 'edit')} />
      <AnnotationTool mode={mode} mobile={mobile} onMode={onMode} onOpenReview={onOpenReview} />
      <Divider />
      <ShortcutTooltip label="显示全部" shortcut="⌘0"><IconButton size="md" variant="ghost" label="显示全部" aria-keyshortcuts="Meta+0" icon={<Icon icon={Scan} />} onClick={() => onZoomCommand('zoom-fit')} /></ShortcutTooltip>
      <IconButton size="md" variant="ghost" label="聚焦当前页面" tooltip="聚焦当前页面" icon={<Icon icon={Focus} />}
        isDisabled={!onFocus} onClick={onFocus} />
      <IconButton size="md" variant="ghost" label={inspectorLabel} tooltip={inspectorLabel} aria-expanded={inspectorOpen}
        aria-controls={mobile ? undefined : 'canvas-inspector'} icon={<Icon icon={PanelRight} />} onClick={onToggleInspector} />
      {!mobile && <IconButton size="md" variant="ghost" label="查看评审" tooltip="查看评审"
        icon={<Icon icon={MessagesSquare} />} onClick={onOpenReview} />}
    </VStack>
  </section>;
}
