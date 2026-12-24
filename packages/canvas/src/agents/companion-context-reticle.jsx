import React, { useMemo } from 'react';
import { AnimatePresence, MOTION_DURATION, MOTION_EASE, motion } from '../ui/motion';
import { COMPANION_ANCHOR_KINDS, COMPANION_STATES } from './companion-entry-model.mjs';

export const RETICLE_OUTSET_PX = 4;
export const RETICLE_SPRING = Object.freeze({
  type: 'spring',
  stiffness: 420,
  damping: 30,
  mass: 0.72,
});

export const RETICLE_ELIGIBLE_PHASES = Object.freeze([
  COMPANION_STATES.HOVER_ARMING,
  COMPANION_STATES.COMPOSER,
  COMPANION_STATES.SESSION_CARD,
]);

export const RETICLE_ELIGIBLE_ANCHOR_KINDS = Object.freeze([
  COMPANION_ANCHOR_KINDS.BOARD,
  COMPANION_ANCHOR_KINDS.BOARDS,
  COMPANION_ANCHOR_KINDS.SECTION,
  COMPANION_ANCHOR_KINDS.ELEMENT,
]);

const ELIGIBLE_PHASE_SET = new Set(RETICLE_ELIGIBLE_PHASES);
const ELIGIBLE_ANCHOR_SET = new Set(RETICLE_ELIGIBLE_ANCHOR_KINDS);

function normalizeRect(rect) {
  if (!rect || typeof rect !== 'object') return null;
  const left = Number(rect.left ?? rect.x);
  const top = Number(rect.top ?? rect.y);
  const width = Number(rect.width ?? rect.w ?? (Number(rect.right) - left));
  const height = Number(rect.height ?? rect.h ?? (Number(rect.bottom) - top));
  if (![left, top, width, height].every(Number.isFinite) || width <= 0 || height <= 0) return null;
  return { left, top, width, height, right: left + width, bottom: top + height };
}

/**
 * 方案 A：解析当前 AI 上下文四角取景框的目标几何与从悬浮球中心飞出的 4 个角标矢量。
 * - 仅在 `HOVER_ARMING` / `COMPOSER` / `SESSION_CARD` 且锚点属于 `BOARD` / `BOARDS` / `SECTION` / `ELEMENT` 时返回几何；
 * - 绝不替代画板既有紫色虚线检视框或选中实线框，也不接管系统原生光标；
 * - 外扩 `RETICLE_OUTSET_PX`（4px）呼吸留白，不遮挡目标内容。
 */
export function resolveCompanionContextReticle({ state = null, pillCenter = null, reduced = false } = {}) {
  if (!state || state.gestureSuppressed || !ELIGIBLE_PHASE_SET.has(state.phase)) return null;
  const anchor = state.anchor;
  if (!anchor || !ELIGIBLE_ANCHOR_SET.has(anchor.kind)) return null;

  const rawRect = anchor.kind === COMPANION_ANCHOR_KINDS.ELEMENT
    ? ((!anchor.elementOutOfView ? normalizeRect(anchor.rect) : null) ?? normalizeRect(anchor.boardRect))
    : (normalizeRect(anchor.rect) ?? normalizeRect(anchor.boardRect));
  if (!rawRect) return null;

  const left = Math.round(rawRect.left - RETICLE_OUTSET_PX);
  const top = Math.round(rawRect.top - RETICLE_OUTSET_PX);
  const width = Math.round(rawRect.width + RETICLE_OUTSET_PX * 2);
  const height = Math.round(rawRect.height + RETICLE_OUTSET_PX * 2);
  const right = left + width;
  const bottom = top + height;
  const cornerSize = Math.max(10, Math.min(18, Math.round(Math.min(width, height) * 0.25)));

  const hasOrigin = Boolean(pillCenter && Number.isFinite(pillCenter.x) && Number.isFinite(pillCenter.y));
  const originX = hasOrigin ? pillCenter.x : (left + width / 2);
  const originY = hasOrigin ? pillCenter.y : (top + height / 2);

  const cornerDefs = [
    { id: 'tl', relX: 0, relY: 0, absX: left + cornerSize / 2, absY: top + cornerSize / 2, path: `M 1 ${cornerSize - 1} L 1 4 Q 1 1 4 1 L ${cornerSize - 1} 1` },
    { id: 'tr', relX: width - cornerSize, relY: 0, absX: right - cornerSize / 2, absY: top + cornerSize / 2, path: `M 1 1 L ${cornerSize - 4} 1 Q ${cornerSize - 1} 1 ${cornerSize - 1} 4 L ${cornerSize - 1} ${cornerSize - 1}` },
    { id: 'bl', relX: 0, relY: height - cornerSize, absX: left + cornerSize / 2, absY: bottom - cornerSize / 2, path: `M 1 1 L 1 ${cornerSize - 4} Q 1 ${cornerSize - 1} 4 ${cornerSize - 1} L ${cornerSize - 1} ${cornerSize - 1}` },
    { id: 'br', relX: width - cornerSize, relY: height - cornerSize, absX: right - cornerSize / 2, absY: bottom - cornerSize / 2, path: `M 1 ${cornerSize - 1} L ${cornerSize - 4} ${cornerSize - 1} Q ${cornerSize - 1} ${cornerSize - 1} ${cornerSize - 1} ${cornerSize - 4} L ${cornerSize - 1} 1` },
  ];

  const corners = cornerDefs.map(corner => {
    if (reduced) {
      return {
        ...corner,
        fromX: 0,
        fromY: 0,
        initial: { opacity: 0, x: 0, y: 0, scale: 1 },
        animate: { opacity: 1, x: 0, y: 0, scale: 1 },
        exit: { opacity: 0, x: 0, y: 0, scale: 1, transition: { duration: MOTION_DURATION.reduced, ease: MOTION_EASE.in } },
        transition: { duration: MOTION_DURATION.reduced, ease: MOTION_EASE.out },
      };
    }
    const fromX = Math.round(originX - corner.absX);
    const fromY = Math.round(originY - corner.absY);
    return {
      ...corner,
      fromX,
      fromY,
      initial: { opacity: 0, x: fromX, y: fromY, scale: 0.45 },
      animate: { opacity: 1, x: 0, y: 0, scale: 1 },
      exit: {
        opacity: 0,
        x: Math.round(fromX * 0.35),
        y: Math.round(fromY * 0.35),
        scale: 0.65,
        transition: { duration: 0.14, ease: MOTION_EASE.in },
      },
      transition: RETICLE_SPRING,
    };
  });

  return {
    targetKind: anchor.kind,
    rect: { left, top, width, height, right, bottom },
    cornerSize,
    origin: { x: Math.round(originX), y: Math.round(originY) },
    corners,
  };
}

/**
 * 方案 A：AI 上下文四角取景框弹簧吸附层（独立小组件，绝不常驻、不接管原生光标）。
 */
export function CompanionContextReticle({ state, pillCenter = null, reduced = false }) {
  const reticle = useMemo(
    () => resolveCompanionContextReticle({ state, pillCenter, reduced }),
    [state, pillCenter?.x, pillCenter?.y, reduced],
  );

  return (
    <AnimatePresence>
      {reticle && (
        <motion.div
          key="companion-context-reticle"
          className="companion-context-reticle"
          data-testid="companion-context-reticle"
          data-target-kind={reticle.targetKind}
          aria-hidden="true"
          initial={{ opacity: 1 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0, transition: { duration: reduced ? MOTION_DURATION.reduced : 0.14, ease: MOTION_EASE.in } }}
          style={{
            left: `${reticle.rect.left}px`,
            top: `${reticle.rect.top}px`,
            width: `${reticle.rect.width}px`,
            height: `${reticle.rect.height}px`,
          }}
        >
          {reticle.corners.map(corner => (
            <motion.svg
              key={corner.id}
              className="companion-reticle-corner"
              data-corner={corner.id}
              width={reticle.cornerSize}
              height={reticle.cornerSize}
              viewBox={`0 0 ${reticle.cornerSize} ${reticle.cornerSize}`}
              initial={corner.initial}
              animate={corner.animate}
              exit={corner.exit}
              transition={corner.transition}
              style={{
                left: `${corner.relX}px`,
                top: `${corner.relY}px`,
              }}
            >
              <path d={corner.path} />
            </motion.svg>
          ))}
        </motion.div>
      )}
    </AnimatePresence>
  );
}
