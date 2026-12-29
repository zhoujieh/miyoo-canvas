// @ts-check
import React, { createContext, useContext, useRef } from 'react';
import { motion, motionValue, useMotionValue, useReducedMotion, useSpring, useTransform } from 'motion/react';
import { Tooltip } from '../ui/controls';
import { ShortcutTooltip } from '../workspace/shortcut-tooltip';
import { ToolButton, ToolCapsule } from '../ui';

// Magic UI Dock 同款邻近放大：基础尺寸为 --tool-button-size，图标最大放大 1.38 倍（32px → ~44px），
// 背景槽位宽度仅做 1.15 倍克制伸缩（32px → ~37px）以减小悬停时胶囊背景宽度变化，影响半径 104px。
const dockDistance = 104;
/** @public */
export const dockMagnification = 1.38;
/** @public */
export const dockWidthMagnification = 1.15;
const dockOffsetLeft = -3;
const dockSpring = { mass: 0.1, stiffness: 240, damping: 14 };
const idlePointerY = motionValue(Infinity);
const DockContext = createContext(idlePointerY);

function DockSlot(/** @type {any} */ { children, fluidBlock = false }) {
  const pointerY = useContext(DockContext);
  const ref = useRef(/** @type {any} */ (null));
  const distance = useTransform(pointerY, (/** @type {any} */ value) => {
    const bounds = ref.current?.getBoundingClientRect();
    return bounds ? value - bounds.y - bounds.height / 2 : Infinity;
  });
  const magnification = useSpring(useTransform(distance, [-dockDistance, 0, dockDistance], [1, dockMagnification, 1]), dockSpring);
  const widthScale = useTransform(magnification, [1, dockMagnification], [1, dockWidthMagnification]);
  const width = useTransform(widthScale, (/** @type {any} */ value) => `calc(var(--tool-button-size) * ${value})`);
  const height = useTransform(magnification, (/** @type {any} */ value) => `calc(var(--tool-button-size) * ${value})`);
  const x = useTransform(magnification, [1, dockMagnification], [0, dockOffsetLeft]);
  return <motion.div ref={ref} className="canvas-dock-slot" data-fluid-block={fluidBlock || undefined}
    style={fluidBlock ? { width, minHeight: height } : { width, height }}>
    <motion.div className="canvas-dock-item" style={{ scale: magnification, x }}>{children}</motion.div>
  </motion.div>;
}

function ModeTool(/** @type {any} */ { label, shortcut, ariaKeyShortcuts = shortcut, selected, icon, onClick }) {
  return <ShortcutTooltip label={label} shortcut={shortcut} placement="start">
    {React.createElement(/** @type {any} */ (ToolButton), { label, 'aria-keyshortcuts': ariaKeyShortcuts, selected, icon, onClick })}
  </ShortcutTooltip>;
}

export function CanvasToolbar(/** @type {any} */ {
  onZoomCommand,
  onFocus,
  mode,
  onMode,
  spacePanning = false,
  mobile,
  overlays = true,
  onToggleOverlays,
  onCreateGroup = null,
  onAutoArrange = null,
  hasBoardSelection: _hasBoardSelection = false,
  autoArrangeLabel = '自动整理',
  agentTrigger = null,
  changeSheetTrigger = null,
  canEditCanvas = true,
  canWriteAnnotation = true,
}) {
  const overlaysLabel = mobile
    ? (overlays ? '隐藏连线和标注气泡' : '显示连线和标注气泡')
    : (overlays ? '隐藏侧栏和画布辅助内容' : '显示侧栏和画布辅助内容');
  const dockRef = useRef(/** @type {any} */ (null));
  const pointerY = useMotionValue(Infinity);
  const reducedMotion = useReducedMotion();
  const handlePointerMove = (/** @type {any} */ event) => {
    const dockNode = dockRef.current;
    if (dockNode && event.target instanceof Node && !dockNode.contains(event.target)) {
      pointerY.set(Infinity);
      return;
    }
    const coarse = typeof matchMedia === 'function' && matchMedia('(pointer: coarse)').matches;
    pointerY.set(reducedMotion || coarse || event.pointerType === 'touch' ? Infinity : event.clientY);
  };
  const hasTopGroup = Boolean(agentTrigger || changeSheetTrigger);
  const hasCreateGroup = Boolean(canEditCanvas || onCreateGroup);
  const groups = [
    ...(hasTopGroup ? [{
      id: 'changes',
      label: 'Agent 与修改单',
      actions: <>
        {agentTrigger ? <DockSlot>{agentTrigger}</DockSlot> : null}
        {changeSheetTrigger ? <DockSlot>{changeSheetTrigger}</DockSlot> : null}
      </>,
    }] : []),
    { id: 'mode', label: '模式', actions: <>
      <DockSlot><ModeTool label="预览 / 抓手" shortcut="␣" ariaKeyShortcuts="Space" selected={Boolean(spacePanning)}
        icon="Hand" onClick={() => onMode('preview')} /></DockSlot>
      {canEditCanvas && <DockSlot><ModeTool label="属性编辑" shortcut="V" selected={!spacePanning && mode === 'edit'} icon="MousePointer2"
        onClick={() => onMode(mode === 'edit' ? 'preview' : 'edit')} /></DockSlot>}
      {canWriteAnnotation && <DockSlot><ModeTool label={mobile && mode === 'comment' ? '退出标注' : '添加标注'} shortcut="C"
        selected={!spacePanning && mode === 'comment'} icon="MessageSquarePlus"
        onClick={() => onMode(mode === 'comment' ? 'preview' : 'comment')} /></DockSlot>}
    </> },
    ...(hasCreateGroup ? [{ id: 'create', label: '元素', actions: <>
      {canEditCanvas && <DockSlot><ModeTool label="文本" shortcut="T" selected={!spacePanning && mode === 'text'} icon="Type"
        onClick={() => onMode(mode === 'text' ? 'preview' : 'text')} /></DockSlot>}
      {onCreateGroup && <DockSlot><ShortcutTooltip label={mode === 'section' ? '退出绘制分组' : '绘制分组'}
        shortcut={['⇧', 'S']} placement="start">
        {React.createElement(/** @type {any} */ (ToolButton), {
          label: mode === 'section' ? '退出绘制分组' : '绘制分组',
          'aria-keyshortcuts': 'Shift+S', selected: !spacePanning && mode === 'section',
          icon: 'SquareDashed', 'data-testid': 'toolbar-create-group', onClick: onCreateGroup,
        })}
      </ShortcutTooltip></DockSlot>}
    </> }] : []),
    { id: 'view', label: '视图', actions: <>
      {onAutoArrange && <DockSlot>
        <Tooltip focusTrigger="always" hasHoverIndication={false} placement="start" content={autoArrangeLabel}>
          {React.createElement(/** @type {any} */ (ToolButton), {
            label: autoArrangeLabel, icon: 'LayoutGrid', 'data-testid': 'toolbar-auto-arrange', onClick: onAutoArrange,
          })}
        </Tooltip>
      </DockSlot>}
      <DockSlot>
        <ShortcutTooltip label="显示全部" shortcut={['⌘', '0']} placement="start">
          {React.createElement(/** @type {any} */ (ToolButton), {
            label: '显示全部', 'aria-keyshortcuts': 'Meta+0', icon: 'Scan', onClick: () => onZoomCommand('zoom-fit'),
          })}
        </ShortcutTooltip>
      </DockSlot>
      <DockSlot>
        <Tooltip focusTrigger="always" hasHoverIndication={false} placement="start" content="聚焦当前页面">
          {React.createElement(/** @type {any} */ (ToolButton), {
            label: '聚焦当前页面', icon: 'Focus', disabled: !onFocus, onClick: onFocus,
          })}
        </Tooltip>
      </DockSlot>
      <DockSlot>
        <ShortcutTooltip label={overlaysLabel} shortcut={['⌘', '.']} placement="start">
          {React.createElement(/** @type {any} */ (ToolButton), {
            label: overlaysLabel, 'aria-keyshortcuts': 'Meta+. Tab',
            icon: overlays ? 'Eye' : 'EyeOff', morph: 'visibility', selected: !overlays,
            onMouseDown: (/** @type {any} */ event) => {
              if (document.activeElement?.matches('textarea, input, [contenteditable="true"]')) event.preventDefault();
            }, onClick: onToggleOverlays,
          })}
        </ShortcutTooltip>
      </DockSlot>
    </> },
  ];
  return <section ref={dockRef} className="canvas-controls" data-viewport-edge="right" data-canvas-controls="" aria-label="画布工具"
    onPointerMove={handlePointerMove} onPointerLeave={() => pointerY.set(Infinity)}>
    <DockContext.Provider value={pointerY}>
      <ToolCapsule groups={groups} />
    </DockContext.Provider>
  </section>;
}
