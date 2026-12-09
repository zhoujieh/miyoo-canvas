import React from 'react';
import { Card } from '@astryxdesign/core/Card';
import { Divider } from "@astryxdesign/core/Divider";
import { DropdownMenu } from '@astryxdesign/core/DropdownMenu';
import { HStack } from '@astryxdesign/core/HStack';
import { Icon } from '@astryxdesign/core/Icon';
import { IconButton } from '@astryxdesign/core/IconButton';
import { Kbd } from '@astryxdesign/core/Kbd';
import { ShortcutTooltip } from './shortcut-tooltip';
import { Eye, EyeOff, Focus, MessageSquarePlus, MousePointer2, PanelRight, Scan, ZoomIn } from 'lucide-react';

const zoomOptions = [25, 50, 75, 100, 125, 150, 200];
const zoomCommands = [
  { id: 'zoom-in', label: '放大', keys: '⌘+plus' },
  { id: 'zoom-out', label: '缩小', keys: '⌘+-' },
  { id: 'zoom-fit', label: '显示全部', keys: '⌘+0' },
];

function ZoomMenu({ percent, onZoom, onZoomCommand }) {
  return <DropdownMenu placement="above" alignment="center" presentation="popover"
    renderTrigger={trigger => <IconButton {...trigger} size="md" variant="ghost" label="画布缩放"
      tooltip="画布缩放" icon={<Icon icon={ZoomIn} />} />}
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

function AnnotationTool({ mode, mobile, onMode, onOpenReview }) {
  const active = mode === 'comment';
  if (mobile && !active) {
    return <DropdownMenu placement="above" alignment="center" presentation="popover"
      renderTrigger={trigger => <IconButton {...trigger} size="md" variant="ghost" label="标注"
        icon={<Icon icon={MessageSquarePlus} />} />}
      items={[
        { id: 'add-annotation', label: '添加标注', onClick: () => onMode('comment') },
        { id: 'view-review', label: '查看评审', onClick: onOpenReview },
      ]} />;
  }
  const label = mobile ? '退出标注' : '添加标注';
  return <ShortcutTooltip label={label} shortcut="C"><IconButton size="md" variant={active ? 'secondary' : 'ghost'}
    label={label} aria-keyshortcuts="C" aria-pressed={active} icon={<Icon icon={MessageSquarePlus} />}
    onClick={() => onMode(active ? 'preview' : 'comment')} /></ShortcutTooltip>;
}

export function CanvasToolbar({ zoom, onZoom, onZoomCommand, onFocus, overlays, onToggleOverlays, mode, onMode, onOpenInspector, onOpenReview }) {
  const overlayLabel = overlays ? "隐藏侧栏和画布辅助内容" : "显示侧栏和画布辅助内容";
  return <section className="canvas-controls" data-canvas-controls="" aria-label="画布工具">
    <Card padding={1} elevation="med">
      <HStack gap={0.5} align="center" role="group" aria-label="画布工具">
        <ShortcutTooltip label="编辑元素" shortcut="V"><IconButton size="md" variant={mode === 'edit' ? 'secondary' : 'ghost'}
          label="编辑元素" aria-keyshortcuts="V" aria-pressed={mode === 'edit'} icon={<Icon icon={MousePointer2} />}
          onClick={() => onMode(mode === 'edit' ? 'preview' : 'edit')} /></ShortcutTooltip>
        <AnnotationTool mode={mode} mobile={Boolean(onOpenInspector)} onMode={onMode} onOpenReview={onOpenReview} />
        <Divider orientation="vertical" />
        <ZoomMenu percent={Math.round(zoom * 100)} onZoom={onZoom} onZoomCommand={onZoomCommand} />
        <ShortcutTooltip label="显示全部" shortcut="⌘0"><IconButton size="md" variant="ghost" label="显示全部" aria-keyshortcuts="Meta+0" icon={<Icon icon={Scan} />} onClick={() => onZoomCommand("zoom-fit")} /></ShortcutTooltip>
        <IconButton size="md" variant="ghost" label="聚焦当前页面" tooltip="聚焦当前页面" icon={<Icon icon={Focus} />}
          isDisabled={!onFocus} onClick={onFocus} />
        {overlays != null && <ShortcutTooltip label={overlayLabel} shortcut="⌘. / Tab"><IconButton size="md" variant="ghost" label={overlayLabel}
          aria-keyshortcuts="Meta+. Tab" icon={<Icon icon={overlays ? EyeOff : Eye} />} onClick={onToggleOverlays} /></ShortcutTooltip>}
        {onOpenInspector && <IconButton size="md" variant="ghost" label="打开检查器" tooltip="打开检查器"
          icon={<Icon icon={PanelRight} />} onClick={onOpenInspector} />}
      </HStack>
    </Card>
  </section>;
}
