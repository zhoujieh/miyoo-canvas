// @ts-check
import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { MOTION_DURATION, MOTION_EASE, motion } from './motion';

export const COMPANION_PANEL_RADIUS = 22;

export const PIN_EXPAND_SPRING = Object.freeze({
  type: 'spring',
  stiffness: 420,
  damping: 36,
  mass: 0.72,
});

export const PIN_STAGE_MORPH_SPRING = Object.freeze({
  duration: 0.22,
  ease: /** @type {[number, number, number, number]} */ ([0.22, 1, 0.36, 1]),
});

export const PIN_RETRACT_TRANSITION = Object.freeze({
  duration: 0.19,
  ease: /** @type {[number, number, number, number]} */ ([0.32, 0.72, 0, 1]),
});

export const useIsomorphicLayoutEffect = typeof window !== 'undefined' ? useLayoutEffect : useEffect;

/**
 * 读取根节点当前生效的 `--ui-font-scale` 数值（SSR/非浏览器环境回退至 1）。
 */
export function readUiFontScale() {
  if (typeof document === 'undefined' || typeof window === 'undefined' || typeof window.getComputedStyle !== 'function') {
    return 1;
  }
  const raw = window.getComputedStyle(document.documentElement).getPropertyValue('--ui-font-scale');
  const parsed = parseFloat(raw);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 1;
}

/**
 * 订阅根节点 `data-font-size` 切换并返回当前 `--ui-font-scale`，
 * 保障大号/超大字号实时切换时胶囊圆角同步重算。
 */
export function useUiFontScale() {
  const [fontScale, setFontScale] = useState(readUiFontScale);
  useIsomorphicLayoutEffect(() => {
    setFontScale(readUiFontScale());
    if (typeof document === 'undefined' || typeof MutationObserver !== 'function') return undefined;
    const observer = new MutationObserver(() => {
      setFontScale(readUiFontScale());
    });
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-font-size'] });
    return () => observer.disconnect();
  }, []);
  return fontScale;
}

/**
 * 计算单行极简输入胶囊在当前字号/实测高度下的精确半高全圆角；
 * 多行态、展开上下文抽屉/报错或会话卡态统一回退至面板圆角（22px）。
 * 避免向 Framer Motion 传入 9999px 造成形变过渡前 95% 无视觉变化再突跳。
 * @param {{ isComposer?: boolean, multiline?: boolean, hasContextBar?: boolean, measuredHeight?: number | null, fontScale?: number }} [options]
 */
export function resolveCompanionSurfaceRadius({
  isComposer = false,
  multiline = false,
  hasContextBar = false,
  measuredHeight = null,
  fontScale = 1,
} = {}) {
  if (!isComposer || multiline || hasContextBar) return COMPANION_PANEL_RADIUS;
  const scale = Number.isFinite(fontScale) && fontScale > 0 ? fontScale : 1;
  const height = typeof measuredHeight === 'number' && Number.isFinite(measuredHeight) && measuredHeight > 0
    ? measuredHeight
    : Math.round(48 * scale);
  return Math.max(COMPANION_PANEL_RADIUS, Math.ceil(height / 2));
}

/**
 * 实时测量形变表面内部自然高度（避免 Motion 在 `height: 'auto'` ⇄ `'auto'` 切换时丢失高度动画）。
 * - 仅在启用且非 `reduced` 模式下观测 `ResizeObserver`，SSR 或未挂载时返回 `null` 回退 `'auto'`。
 */
export function useMeasuredMorphHeight(/** @type {any} */ ref, /** @type {any} */ { enabled = true, depsKey = '' } = {}) {
  const [measured, setMeasured] = useState(/** @type {{ depsKey: string, height: number | null }} */ ({ depsKey: '', height: null }));
  const lastHeightRef = useRef(/** @type {{ depsKey: string, height: number | null }} */ ({ depsKey: '', height: null }));

  useIsomorphicLayoutEffect(() => {
    const el = ref?.current;
    if (!enabled || !el) {
      lastHeightRef.current = { depsKey, height: null };
      setMeasured({ depsKey, height: null });
      return undefined;
    }
    const syncHeight = () => {
      const next = Math.ceil(el.offsetHeight || el.getBoundingClientRect?.().height || 0);
      if (next > 0 && (lastHeightRef.current.depsKey !== depsKey || next !== lastHeightRef.current.height)) {
        lastHeightRef.current = { depsKey, height: next };
        setMeasured({ depsKey, height: next });
      }
    };
    syncHeight();
    if (typeof ResizeObserver !== 'function') return undefined;
    const observer = new ResizeObserver(syncHeight);
    observer.observe(el);
    return () => observer.disconnect();
  }, [enabled, depsKey]);

  return enabled && measured.depsKey === depsKey ? measured.height : null;
}

/** @param {any} params */
function buildPinMorphVariants({ reduced, pinMorph, stableRadius, resolvedExpandedHeight, collapsedDeltaX, collapsedDeltaY, stageName }) {
  if (reduced) {
    return {
      shellVariants: {
        enterStart: { opacity: 0, x: 0, y: 0, width: pinMorph.width, borderRadius: stableRadius, overflow: 'hidden' },
        collapsed: { opacity: 0, x: 0, y: 0, width: pinMorph.width, borderRadius: stableRadius, overflow: 'hidden', transition: { duration: MOTION_DURATION.reduced } },
        expanded: { opacity: 1, x: 0, y: 0, width: pinMorph.width, height: resolvedExpandedHeight, borderRadius: stableRadius, overflow: 'hidden', transition: { duration: MOTION_DURATION.reduced } },
      },
      contentVariants: {
        enterStart: { opacity: 0 },
        collapsed: { opacity: 0, transition: { duration: MOTION_DURATION.reduced } },
        expanded: { opacity: 1, transition: { duration: MOTION_DURATION.reduced } },
      },
      avatarVariants: {
        enterStart: { opacity: 0 },
        collapsed: { opacity: 0 },
        expanded: { opacity: 0 },
      },
    };
  }
  return {
    shellVariants: {
      enterStart: { opacity: 1, x: collapsedDeltaX, y: collapsedDeltaY, width: pinMorph.pinSize, height: pinMorph.pinSize, borderRadius: stableRadius, overflow: 'hidden' },
      collapsed: { opacity: 1, x: collapsedDeltaX, y: collapsedDeltaY, width: pinMorph.pinSize, height: pinMorph.pinSize, borderRadius: stableRadius, overflow: 'hidden', transition: PIN_RETRACT_TRANSITION },
      expanded: { opacity: 1, x: 0, y: 0, width: pinMorph.width, height: resolvedExpandedHeight, borderRadius: stableRadius, overflow: 'hidden', transition: stageName === 'session-card' ? PIN_STAGE_MORPH_SPRING : PIN_EXPAND_SPRING },
    },
    contentVariants: {
      enterStart: { opacity: 0 },
      collapsed: { opacity: 0, transition: { duration: 0.06, ease: MOTION_EASE.in } },
      expanded: { opacity: 1, transition: { duration: 0.12, ease: MOTION_EASE.out } },
    },
    avatarVariants: {
      enterStart: { opacity: 1, scale: 1 },
      collapsed: { opacity: 1, scale: 1, transition: { duration: 0.06, ease: MOTION_EASE.out } },
      expanded: { opacity: 0, scale: 0.88, transition: { duration: 0.08, ease: MOTION_EASE.out } },
    },
  };
}

/**
 * 头像钉圆形容器本体双向形变表面（作为 `AnimatePresence` 直接子节点）：
 * - Enter：从头像圆形精确屏幕矩形（`PIN_SIZE × PIN_SIZE`、`border-radius: 50%`）弹簧展开为 368px 胶囊或 420px 会话卡；
 * - Exit / Retract：平滑反向回缩至原始头像圆形尺寸、坐标与 `50%` 圆角后再卸载，无缝交还底层头像钉显示。
 */
export function renderPinMorphSurface(/** @type {any} */ {
  surfaceKey,
  portalRef,
  innerRef = null,
  phase,
  stageName,
  pinMorph,
  targetRadius,
  targetHeight = null,
  reduced = false,
  hasAsk = false,
  multiline = false,
  morphing = true,
  ringNode = null,
  avatarNode = null,
  onMorphStart,
  onMorphComplete,
  onPointerEnter,
  onPointerLeave,
  onPointerDown,
  onPointerDownCapture,
  children,
}) {
  const resolvedExpandedHeight = Number.isFinite(targetHeight) && targetHeight > 0 ? targetHeight : 'auto';
  const stableRadius = Math.max(
    pinMorph.pinRadius,
    Number.isFinite(targetRadius) && targetRadius > 0 ? targetRadius : COMPANION_PANEL_RADIUS,
  );
  const anchorRight = pinMorph.expandDir === 'left' && Number.isFinite(pinMorph.right);
  const collapsedDeltaX = anchorRight
    ? (pinMorph.right - (Number.isFinite(pinMorph.collapsedRight) ? pinMorph.collapsedRight : pinMorph.right))
    : (pinMorph.pinLeft - pinMorph.left);
  const collapsedDeltaY = pinMorph.anchorEdge === 'bottom'
    ? (pinMorph.bottom - pinMorph.collapsedBottom)
    : (pinMorph.collapsedTop - pinMorph.top);

  const { shellVariants, contentVariants, avatarVariants } = buildPinMorphVariants({
    reduced, pinMorph, stableRadius, resolvedExpandedHeight, collapsedDeltaX, collapsedDeltaY, stageName,
  });

  const surfaceStyle = {
    left: anchorRight ? 'auto' : `${pinMorph.left}px`,
    right: anchorRight ? `${pinMorph.right}px` : 'auto',
    top: pinMorph.anchorEdge === 'top' && pinMorph.top !== null ? `${pinMorph.top}px` : 'auto',
    bottom: pinMorph.anchorEdge === 'bottom' && pinMorph.bottom !== null ? `${pinMorph.bottom}px` : 'auto',
    transformOrigin: pinMorph.transformOrigin,
    '--companion-max-h': `${pinMorph.maxHeight}px`,
  };

  return (
    <motion.div
      key={surfaceKey}
      ref={portalRef}
      className="companion-entry-portal companion-entry-portal--pin-morph companion-morph-surface companion-morph-surface--pin ui-glass"
      data-testid="companion-entry-portal"
      data-companion-phase={phase}
      data-companion-stage={stageName}
      data-companion-side={pinMorph.side}
      data-expand-dir={pinMorph.expandDir}
      data-anchor-edge={pinMorph.anchorEdge}
      data-stage={stageName}
      data-morphing={morphing ? 'true' : undefined}
      data-multiline={multiline ? 'true' : undefined}
      data-has-ask={hasAsk || undefined}
      initial="enterStart"
      animate="expanded"
      exit="collapsed"
      variants={shellVariants}
      onAnimationStart={onMorphStart}
      onAnimationComplete={onMorphComplete}
      style={surfaceStyle}
      onPointerEnter={onPointerEnter}
      onPointerLeave={onPointerLeave}
      onPointerDown={onPointerDown}
      onPointerDownCapture={onPointerDownCapture}
    >
      {ringNode}
      {avatarNode ? (
        <motion.span
          className="companion-pin-morph-avatar"
          data-testid="companion-pin-morph-avatar"
          aria-hidden="true"
          variants={avatarVariants}
        >
          {avatarNode}
        </motion.span>
      ) : null}
      <motion.div
        ref={innerRef}
        className="companion-pin-morph-inner"
        data-testid="companion-morph-surface"
        data-stage={stageName}
        data-anchor-edge={pinMorph.anchorEdge}
        variants={contentVariants}
        style={{ width: `${pinMorph.width}px` }}
      >
        {children}
      </motion.div>
    </motion.div>
  );
}

/** @public */
export const PinMorphSurface = renderPinMorphSurface;
