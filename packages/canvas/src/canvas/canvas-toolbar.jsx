// @ts-check
import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useSyncExternalStore } from 'react';
import { motion, motionValue, useMotionValue, useReducedMotion, useSpring, useTransform } from 'motion/react';
import { Glyph } from '../ui/icons';
import { ContextMenu as RawContextMenu, Tooltip } from '../ui/workspace-controls';
import { ShortcutTooltip } from '../workspace/shortcut-tooltip';
import { ToolButton, ToolCapsule } from '../ui/workspace-ui';
import { preferencesStore } from '../workspace/preferences.mjs';

const ContextMenu = /** @type {import('react').ComponentType<any>} */ (RawContextMenu);

// Magic UI Dock 同款邻近放大：基础尺寸为 --tool-button-size，图标最大放大 1.38 倍（32px → ~44px），
// 背景槽位副轴尺寸仅做 1.15 倍克制伸缩（32px → ~37px）以减小悬停时胶囊厚度变化，影响半径 104px。
const dockDistance = 104;
/** @public */
export const dockMagnification = 1.38;
/** @public */
export const dockWidthMagnification = 1.15;
const dockOffsetLift = -3;
const dockSpring = { mass: 0.1, stiffness: 240, damping: 14 };
const idlePointer = motionValue(Infinity);
const DockContext = createContext({ pointer: idlePointer, axis: 'y' });
const defaultToolbarPrefs = Object.freeze({ toolbarPosition: 'right', toolbarDockMagnify: true });
const subscribePreferences = (/** @type {() => void} */ listener) => (preferencesStore ? preferencesStore.subscribe(listener) : () => {});
const getPreferencesSnapshot = () => (preferencesStore ? preferencesStore.getSnapshot() : defaultToolbarPrefs);
const getServerPreferencesSnapshot = () => defaultToolbarPrefs;

function DockSlot(/** @type {any} */ { children, fluidBlock = false }) {
  const { pointer, axis } = useContext(DockContext);
  const ref = useRef(/** @type {any} */ (null));
  const isHorizontal = axis === 'x';
  const distance = useTransform(pointer, (/** @type {any} */ value) => {
    const bounds = ref.current?.getBoundingClientRect();
    if (!bounds) return Infinity;
    return isHorizontal
      ? value - bounds.x - bounds.width / 2
      : value - bounds.y - bounds.height / 2;
  });
  const magnification = useSpring(useTransform(distance, [-dockDistance, 0, dockDistance], [1, dockMagnification, 1]), dockSpring);
  const crossScale = useTransform(magnification, [1, dockMagnification], [1, dockWidthMagnification]);
  const primarySize = useTransform(magnification, (/** @type {any} */ value) => `calc(var(--tool-button-size) * ${value})`);
  const crossSize = useTransform(crossScale, (/** @type {any} */ value) => `calc(var(--tool-button-size) * ${value})`);
  const lift = useTransform(magnification, [1, dockMagnification], [0, dockOffsetLift]);
  const zero = useTransform(magnification, () => 0);
  const slotStyle = isHorizontal
    ? (fluidBlock ? { minWidth: primarySize, height: crossSize } : { width: primarySize, height: crossSize })
    : (fluidBlock ? { width: crossSize, minHeight: primarySize } : { width: crossSize, height: primarySize });
  const itemStyle = isHorizontal
    ? { scale: magnification, x: zero, y: lift }
    : { scale: magnification, x: lift, y: zero };
  return <motion.div ref={ref} className="canvas-dock-slot" data-fluid-block={fluidBlock || undefined} style={slotStyle}>
    <motion.div className="canvas-dock-item" style={itemStyle}>{children}</motion.div>
  </motion.div>;
}

function ModeTool(/** @type {any} */ { label, shortcut, ariaKeyShortcuts = shortcut, placement = 'start', selected, icon, onClick }) {
  return <ShortcutTooltip label={label} shortcut={shortcut} placement={placement}>
    {React.createElement(/** @type {any} */ (ToolButton), { label, 'aria-keyshortcuts': ariaKeyShortcuts, selected, icon, onClick })}
  </ShortcutTooltip>;
}

function buildToolbarMenuItems(/** @type {any} */ {
  isBottom, magnify, overlays, setToolbarPosition, setToolbarDockMagnify, onToggleOverlays, onOpenCanvasSettings,
}) {
  return [
    {
      id: 'toolbar-position-right',
      label: '停靠在右侧',
      endContent: !isBottom ? <Glyph name="Check" size={14} /> : undefined,
      onClick: () => setToolbarPosition('right'),
    },
    {
      id: 'toolbar-position-bottom',
      label: '停靠在底部',
      endContent: isBottom ? <Glyph name="Check" size={14} /> : undefined,
      onClick: () => setToolbarPosition('bottom'),
    },
    { type: 'divider' },
    {
      id: 'toolbar-dock-magnify',
      label: '悬停放大效果',
      endContent: magnify ? <Glyph name="Check" size={14} /> : undefined,
      onClick: () => setToolbarDockMagnify(!magnify),
    },
    {
      id: 'toolbar-hide-overlays',
      label: '隐藏连线与浮层',
      endContent: !overlays ? <Glyph name="Check" size={14} /> : undefined,
      onClick: () => onToggleOverlays?.(),
    },
    ...(typeof onOpenCanvasSettings === 'function' ? [
      { type: 'divider' },
      {
        id: 'toolbar-more-canvas-settings',
        label: '更多画布设置…',
        onClick: onOpenCanvasSettings,
      },
    ] : []),
  ];
}

function buildToolbarGroups(/** @type {any} */ {
  agentTrigger, changeSheetTrigger, onUndoAgent, undoAgentPending, canEditCanvas, canWriteAnnotation, onCreateGroup, onAutoArrange, autoArrangeLabel,
  spacePanning, mode, mobile, onMode, onZoomCommand, onFocus, overlays, overlaysLabel, onToggleOverlays, tooltipPlacement,
}) {
  const hasTopGroup = Boolean(agentTrigger || changeSheetTrigger || onUndoAgent);
  const hasCreateGroup = Boolean(canEditCanvas || onCreateGroup);
  return [
    ...(hasTopGroup ? [{
      id: 'changes',
      label: 'Agent 与修改单',
      actions: <>
        {agentTrigger ? <DockSlot>{agentTrigger}</DockSlot> : null}
        {changeSheetTrigger ? <DockSlot>{changeSheetTrigger}</DockSlot> : null}
        {onUndoAgent ? <DockSlot>
          <Tooltip focusTrigger="always" hasHoverIndication={false} placement={tooltipPlacement} content="撤销 AI 改动">
            <ToolButton label="撤销 AI 改动" icon="Undo2" disabled={Boolean(undoAgentPending)}
              data-testid="toolbar-undo-agent" onClick={onUndoAgent} />
          </Tooltip>
        </DockSlot> : null}
      </>,
    }] : []),
    { id: 'mode', label: '模式', actions: <>
      <DockSlot><ModeTool label="预览 / 抓手" shortcut="␣" ariaKeyShortcuts="Space" placement={tooltipPlacement} selected={Boolean(spacePanning)}
        icon="Hand" onClick={() => onMode('preview')} /></DockSlot>
      {canEditCanvas && <DockSlot><ModeTool label="属性编辑" shortcut="V" placement={tooltipPlacement} selected={!spacePanning && mode === 'edit'} icon="MousePointer2"
        onClick={() => onMode(mode === 'edit' ? 'preview' : 'edit')} /></DockSlot>}
      {canWriteAnnotation && <DockSlot><ModeTool label={mobile && mode === 'comment' ? '退出标注' : '添加标注'} shortcut="C" placement={tooltipPlacement}
        selected={!spacePanning && mode === 'comment'} icon="MessageSquarePlus"
        onClick={() => onMode(mode === 'comment' ? 'preview' : 'comment')} /></DockSlot>}
    </> },
    ...(hasCreateGroup ? [{ id: 'create', label: '元素', actions: <>
      {canEditCanvas && <DockSlot><ModeTool label="新建画板" shortcut="A" placement={tooltipPlacement} selected={!spacePanning && mode === 'frame'} icon="Frame"
        onClick={() => onMode(mode === 'frame' ? 'preview' : 'frame')} /></DockSlot>}
      {canEditCanvas && <DockSlot><ModeTool label="文本" shortcut="T" placement={tooltipPlacement} selected={!spacePanning && mode === 'text'} icon="Type"
        onClick={() => onMode(mode === 'text' ? 'preview' : 'text')} /></DockSlot>}
      {onCreateGroup && <DockSlot><ShortcutTooltip label={mode === 'section' ? '退出绘制分组' : '绘制分组'}
        shortcut={['⇧', 'S']} placement={tooltipPlacement}>
        {React.createElement(/** @type {any} */ (ToolButton), {
          label: mode === 'section' ? '退出绘制分组' : '绘制分组',
          'aria-keyshortcuts': 'Shift+S', selected: !spacePanning && mode === 'section',
          icon: 'SquareDashed', 'data-testid': 'toolbar-create-group', onClick: onCreateGroup,
        })}
      </ShortcutTooltip></DockSlot>}
    </> }] : []),
    { id: 'view', label: '视图', actions: <>
      {onAutoArrange && <DockSlot>
        <Tooltip focusTrigger="always" hasHoverIndication={false} placement={tooltipPlacement} content={autoArrangeLabel}>
          {React.createElement(/** @type {any} */ (ToolButton), {
            label: autoArrangeLabel, icon: 'LayoutGrid', 'data-testid': 'toolbar-auto-arrange', onClick: onAutoArrange,
          })}
        </Tooltip>
      </DockSlot>}
      <DockSlot>
        <ShortcutTooltip label="显示全部" shortcut={['⌘', '0']} placement={tooltipPlacement}>
          {React.createElement(/** @type {any} */ (ToolButton), {
            label: '显示全部', 'aria-keyshortcuts': 'Meta+0', icon: 'Scan', onClick: () => onZoomCommand('zoom-fit'),
          })}
        </ShortcutTooltip>
      </DockSlot>
      <DockSlot>
        <Tooltip focusTrigger="always" hasHoverIndication={false} placement={tooltipPlacement} content="聚焦当前页面">
          {React.createElement(/** @type {any} */ (ToolButton), {
            label: '聚焦当前页面', icon: 'Focus', disabled: !onFocus, onClick: onFocus,
          })}
        </Tooltip>
      </DockSlot>
      <DockSlot>
        <ShortcutTooltip label={overlaysLabel} shortcut={['⌘', '.']} placement={tooltipPlacement}>
          {React.createElement(/** @type {any} */ (ToolButton), {
            label: overlaysLabel, 'aria-keyshortcuts': 'Meta+.',
            icon: overlays ? 'Eye' : 'EyeOff', morph: 'visibility', selected: !overlays,
            onMouseDown: (/** @type {any} */ event) => {
              if (document.activeElement?.matches('textarea, input, [contenteditable="true"]')) event.preventDefault();
            }, onClick: onToggleOverlays,
          })}
        </ShortcutTooltip>
      </DockSlot>
    </> },
  ];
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
  onUndoAgent = null,
  undoAgentPending = false,
  canEditCanvas = true,
  canWriteAnnotation = true,
  toolbarPosition: toolbarPositionProp = undefined,
  toolbarDockMagnify: toolbarDockMagnifyProp = undefined,
  onToolbarPositionChange = null,
  onToolbarDockMagnifyChange = null,
  onOpenCanvasSettings = null,
}) {
  const prefs = useSyncExternalStore(subscribePreferences, getPreferencesSnapshot, getServerPreferencesSnapshot);
  const position = (toolbarPositionProp ?? prefs?.toolbarPosition) === 'bottom' ? 'bottom' : 'right';
  const magnify = (toolbarDockMagnifyProp ?? prefs?.toolbarDockMagnify) !== false;
  const isBottom = position === 'bottom';
  const tooltipPlacement = isBottom ? 'above' : 'start';
  const setToolbarPosition = useCallback((/** @type {'right' | 'bottom'} */ next) => {
    if (typeof onToolbarPositionChange === 'function') onToolbarPositionChange(next);
    else preferencesStore?.setToolbarPosition(next);
  }, [onToolbarPositionChange]);
  const setToolbarDockMagnify = useCallback((/** @type {boolean} */ next) => {
    if (typeof onToolbarDockMagnifyChange === 'function') onToolbarDockMagnifyChange(next);
    else preferencesStore?.setToolbarDockMagnify(next);
  }, [onToolbarDockMagnifyChange]);
  const overlaysLabel = overlays ? '隐藏连线、气泡和 Agent 动效' : '显示连线、气泡和 Agent 动效';
  const dockRef = useRef(/** @type {any} */ (null));
  const pointer = useMotionValue(Infinity);
  const reducedMotion = useReducedMotion();
  useEffect(() => {
    pointer.set(Infinity);
  }, [position, magnify, pointer]);
  const handlePointerMove = (/** @type {any} */ event) => {
    const dockNode = dockRef.current;
    if (!magnify || (dockNode && event.target instanceof Node && !dockNode.contains(event.target))) {
      pointer.set(Infinity);
      return;
    }
    const coarse = typeof matchMedia === 'function' && matchMedia('(pointer: coarse)').matches;
    pointer.set(reducedMotion || coarse || event.pointerType === 'touch' ? Infinity : (isBottom ? event.clientX : event.clientY));
  };
  const dockContextValue = useMemo(() => ({ pointer, axis: isBottom ? 'x' : 'y' }), [pointer, isBottom]);
  const menuItems = useMemo(() => buildToolbarMenuItems({
    isBottom, magnify, overlays, setToolbarPosition, setToolbarDockMagnify, onToggleOverlays, onOpenCanvasSettings,
  }), [isBottom, magnify, overlays, setToolbarPosition, setToolbarDockMagnify, onToggleOverlays, onOpenCanvasSettings]);
  const groups = buildToolbarGroups({
    agentTrigger, changeSheetTrigger, onUndoAgent, undoAgentPending, canEditCanvas, canWriteAnnotation, onCreateGroup, onAutoArrange, autoArrangeLabel,
    spacePanning, mode, mobile, onMode, onZoomCommand, onFocus, overlays, overlaysLabel, onToggleOverlays, tooltipPlacement,
  });
  return <section ref={dockRef} className="canvas-controls" data-viewport-edge={isBottom ? 'bottom' : 'right'}
    data-toolbar-position={position} data-dock-magnify={magnify ? 'on' : 'off'} data-canvas-controls="" aria-label="画布工具"
    onPointerMove={handlePointerMove} onPointerLeave={() => pointer.set(Infinity)}>
    <ContextMenu label="画布工具设置" menuWidth={184} size="sm" items={menuItems}
      onOpenChange={(/** @type {boolean} */ open) => { if (open) pointer.set(Infinity); }}>
      <DockContext.Provider value={dockContextValue}>
        <ToolCapsule groups={groups} />
      </DockContext.Provider>
    </ContextMenu>
  </section>;
}
