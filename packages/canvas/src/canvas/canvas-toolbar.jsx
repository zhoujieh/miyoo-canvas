import React, { createContext, useContext, useRef } from 'react';
import { motion, motionValue, useMotionValue, useReducedMotion, useSpring, useTransform } from 'motion/react';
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

// Magic UI Dock 同款邻近放大：基础尺寸为 --tool-button-size，最大放大 1.25 倍（32px → 40px），
// 影响半径 100px，弹簧参数与 Magic UI 一致；槽位向右对齐并向左放大，同时带动胶囊背景一并伸缩。
const dockDistance = 100;
const dockMagnification = 1.25;
const dockSpring = { mass: 0.1, stiffness: 150, damping: 12 };
const idlePointerY = motionValue(Infinity);
const DockContext = createContext(idlePointerY);

function DockSlot({ children, fluidBlock = false }) {
  const pointerY = useContext(DockContext);
  const ref = useRef(null);
  const distance = useTransform(pointerY, value => {
    const bounds = ref.current?.getBoundingClientRect();
    return bounds ? value - bounds.y - bounds.height / 2 : Infinity;
  });
  const magnification = useSpring(useTransform(distance, [-dockDistance, 0, dockDistance], [1, dockMagnification, 1]), dockSpring);
  const width = useTransform(magnification, value => `calc(var(--tool-button-size) * ${value})`);
  const height = useTransform(magnification, value => `calc(var(--tool-button-size) * ${value})`);
  return <motion.div ref={ref} className="canvas-dock-slot" data-fluid-block={fluidBlock || undefined}
    style={fluidBlock ? { width, minHeight: height } : { width, height }}>
    <motion.div className="canvas-dock-item" style={{ scale: magnification }}>{children}</motion.div>
  </motion.div>;
}

function ModeTool({ label, shortcut, ariaKeyShortcuts = shortcut, selected, icon, onClick }) {
  return <ShortcutTooltip label={label} shortcut={shortcut} placement="start">
    <ToolButton label={label} aria-keyshortcuts={ariaKeyShortcuts} selected={selected} icon={icon}
      onClick={onClick} />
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
  const pointerY = useMotionValue(Infinity);
  const reducedMotion = useReducedMotion();
  const handlePointerMove = event => {
    const coarse = typeof matchMedia === 'function' && matchMedia('(pointer: coarse)').matches;
    pointerY.set(reducedMotion || coarse || event.pointerType === 'touch' ? Infinity : event.clientY);
  };
  const groups = [
    ...(changeSheetTrigger ? [{ id: 'changes', label: '修改单与 Agent', actions: <DockSlot fluidBlock>{changeSheetTrigger}</DockSlot> }] : []),
    { id: 'mode', label: '模式', actions: <>
      <DockSlot><ModeTool label="预览 / 抓手" shortcut="␣" ariaKeyShortcuts="Space" selected={Boolean(spacePanning)}
        icon="Hand" onClick={() => onMode('preview')} /></DockSlot>
      <DockSlot><ModeTool label="属性编辑" shortcut="V" selected={!spacePanning && mode === 'edit'} icon="MousePointer2"
        onClick={() => onMode(mode === 'edit' ? 'preview' : 'edit')} /></DockSlot>
      <DockSlot><ModeTool label="文本" shortcut="T" selected={!spacePanning && mode === 'text'} icon="Type"
        onClick={() => onMode(mode === 'text' ? 'preview' : 'text')} /></DockSlot>
      <DockSlot><ModeTool label={mobile && mode === 'comment' ? '退出标注' : '添加标注'} shortcut="C"
        selected={!spacePanning && mode === 'comment'} icon="MessageSquarePlus"
        onClick={() => onMode(mode === 'comment' ? 'preview' : 'comment')} /></DockSlot>
    </> },
    { id: 'view', label: '视图', actions: <>
      <DockSlot>
        <ShortcutTooltip label="显示全部" shortcut={['⌘', '0']} placement="start">
          <ToolButton label="显示全部" aria-keyshortcuts="Meta+0" icon="Scan"
            onClick={() => onZoomCommand('zoom-fit')} />
        </ShortcutTooltip>
      </DockSlot>
      <DockSlot>
        <Tooltip focusTrigger="always" hasHoverIndication={false} placement="start" content="聚焦当前页面">
          <ToolButton label="聚焦当前页面" icon="Focus" disabled={!onFocus} onClick={onFocus} />
        </Tooltip>
      </DockSlot>
      <DockSlot>
        <ShortcutTooltip label={overlaysLabel} shortcut={['⌘', '.']} placement="start">
          <ToolButton label={overlaysLabel} aria-keyshortcuts="Meta+. Tab"
            icon={overlays ? 'Eye' : 'EyeOff'} selected={!overlays}
            onMouseDown={event => {
              if (document.activeElement?.matches('textarea, input, [contenteditable="true"]')) event.preventDefault();
            }} onClick={onToggleOverlays} />
        </ShortcutTooltip>
      </DockSlot>
    </> },
  ];
  return <section className="canvas-controls" data-viewport-edge="right" data-canvas-controls="" aria-label="画布工具"
    onPointerMove={handlePointerMove} onPointerLeave={() => pointerY.set(Infinity)}>
    <DockContext.Provider value={pointerY}>
      <ToolCapsule groups={groups} />
    </DockContext.Provider>
  </section>;
}
