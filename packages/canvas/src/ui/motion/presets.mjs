// @ts-check
import {
  OVERLAY_ENTER_TRANSITION,
  OVERLAY_EXIT_TRANSITION,
  OVERLAY_MOTION_PRESETS,
} from '@zhoujieh/miyoo-design/motion';

export const MOTION_DURATION = /** @type {Record<string, any>} */ ({
  fast: 0.12,
  base: OVERLAY_ENTER_TRANSITION.duration,
  slow: 0.28,
  exit: OVERLAY_EXIT_TRANSITION.duration,
  reduced: 0.06,
});

export const MOTION_EASE = {
  out: /** @type {[number, number, number, number]} */ ([0.2, 0.8, 0.2, 1]),
  in: /** @type {[number, number, number, number]} */ ([0.4, 0, 1, 1]),
  inOut: /** @type {[number, number, number, number]} */ ([0.4, 0, 0.2, 1]),
};

const ANCHORED_OFFSET = OVERLAY_MOTION_PRESETS.anchored.initial.y;
const ANCHORED_SCALE = OVERLAY_MOTION_PRESETS.anchored.initial.scale;
const DOCKED_OFFSET_X = OVERLAY_MOTION_PRESETS.dockedPanel.initial.x;
const DOCKED_SCALE = OVERLAY_MOTION_PRESETS.dockedPanel.initial.scale;
const MODAL_OFFSET_Y = OVERLAY_MOTION_PRESETS.modalDialog.initial.y;
const MODAL_SCALE = OVERLAY_MOTION_PRESETS.modalDialog.initial.scale;
const DRAWER_EDGE_X = OVERLAY_MOTION_PRESETS.edgeDrawer.initial.x;

export const MOTION_PRESETS = {
  dialog: { from: { y: MODAL_OFFSET_Y, scale: MODAL_SCALE }, to: { y: 0, scale: 1 } },
  drawerEnd: { from: { x: DRAWER_EDGE_X }, to: { x: '0%' } },
  drawerStart: { from: { x: '-110%' }, to: { x: '0%' } },
  panelLeft: { from: { x: '-110%' }, to: { x: '0%' } },
  panelRight: { from: { x: DOCKED_OFFSET_X, y: 0, scale: DOCKED_SCALE }, to: { x: 0, y: 0, scale: 1 } },
  panelFloating: { from: { x: DOCKED_OFFSET_X, y: 0, scale: DOCKED_SCALE }, to: { x: 0, y: 0, scale: 1 } },
  sheet: { from: { x: DOCKED_OFFSET_X, y: 0, scale: DOCKED_SCALE }, to: { x: 0, y: 0, scale: 1 } },
  menuAbove: { from: { y: ANCHORED_OFFSET, scale: ANCHORED_SCALE }, to: { y: 0, scale: 1 } },
  menuAboveStart: { from: { y: ANCHORED_OFFSET, scale: ANCHORED_SCALE }, to: { y: 0, scale: 1 } },
  menuStart: { from: { x: ANCHORED_OFFSET, scale: ANCHORED_SCALE }, to: { x: 0, scale: 1 } },
  menuEnd: { from: { x: -ANCHORED_OFFSET, scale: ANCHORED_SCALE }, to: { x: 0, scale: 1 } },
  menuBelow: { from: { y: -ANCHORED_OFFSET, scale: ANCHORED_SCALE }, to: { y: 0, scale: 1 } },
  menuBelowStart: { from: { y: -ANCHORED_OFFSET, scale: ANCHORED_SCALE }, to: { y: 0, scale: 1 } },
  tooltip: { from: { y: 2, scale: 0.98 }, to: { y: 0, scale: 1 } },
};

/**
 * 统一浮层/面板入退场过渡：入场首帧 opacity: 1 直出、仅位移/微缩（180ms ease-out），
 * 退场同步淡出（120ms ease-in）；减敏模式关闭位移与微缩，退化为短淡入淡出。
 */
export function getOverlayTransition(/** @type {any} */ open, /** @type {any} */ { reduced = false, pace = 'base' } = {}) {
  if (reduced) {
    return { duration: MOTION_DURATION.reduced, ease: open ? MOTION_EASE.out : MOTION_EASE.in };
  }
  if (open) {
    return {
      default: { duration: MOTION_DURATION[pace] ?? MOTION_DURATION.base, ease: MOTION_EASE.out },
      opacity: { duration: 0 },
    };
  }
  return { duration: MOTION_DURATION.exit, ease: MOTION_EASE.in };
}

/**
 * 生成由 ui/motion 接管的面板 motion.* props（不抢定位 translate 与拖拽改宽）。
 */
export function getPanelMotionProps(/** @type {any} */ open, /** @type {any} */ { reduced = false, preset = MOTION_PRESETS.panelRight, pace = 'base' } = {}) {
  const enter = { opacity: 1, ...preset.to };
  const exit = reduced ? { opacity: 0, ...preset.to } : { opacity: 0, ...preset.from };
  return {
    initial: false,
    animate: open ? enter : exit,
    transition: getOverlayTransition(open, { reduced, pace }),
  };
}
