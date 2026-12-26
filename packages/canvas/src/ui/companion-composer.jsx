import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { ChatComposerDrawer, Token } from './controls';
import { Glyph } from './icons';
import { MOTION_DURATION, MOTION_EASE, motion } from './motion';

export const CAPSULE_SINGLE_LINE_HEIGHT = 20;
export const CAPSULE_MAX_HEIGHT = 140;
export const CAPSULE_COLLAPSE_HYSTERESIS_RATIO = 0.78;
export const CAPSULE_COLLAPSE_HYSTERESIS_PX = 44;
export const COMPANION_PANEL_RADIUS = 22;

export const PIN_EXPAND_SPRING = Object.freeze({
  type: 'spring',
  stiffness: 420,
  damping: 36,
  mass: 0.72,
});

export const PIN_STAGE_MORPH_SPRING = Object.freeze({
  duration: 0.22,
  ease: [0.22, 1, 0.36, 1],
});

export const PIN_RETRACT_TRANSITION = Object.freeze({
  duration: 0.19,
  ease: [0.32, 0.72, 0, 1],
});

const useIsomorphicLayoutEffect = typeof window !== 'undefined' ? useLayoutEffect : useEffect;
let cachedMeasureCanvasCtx = null;

/**
 * 估算纯文本在给定字号下的单行渲染像素宽度（供首帧同步多行初始化与无 Canvas 的 SSR / 单测滞回判定使用）。
 */
export function estimateComposerTextWidthPx(text, fontSizePx = 14) {
  const raw = typeof text === 'string' ? text : '';
  if (!raw) return 0;
  const size = Number.isFinite(fontSizePx) && fontSizePx > 0 ? fontSizePx : 14;
  let width = 0;
  for (const ch of raw) {
    const code = ch.codePointAt(0) ?? 0;
    if (ch === ' ' || ch === '\t') {
      width += size * 0.3;
    } else if (code > 0x2e7f) {
      width += size * 1.0;
    } else if ('ilI1.,:;\'|!'.includes(ch)) {
      width += size * 0.34;
    } else if (/[A-ZWM@#%&]/.test(ch)) {
      width += size * 0.64;
    } else {
      width += size * 0.56;
    }
  }
  return Math.round(width * 10) / 10;
}

export const estimateCapsuleTextWidthPx = estimateComposerTextWidthPx;

export function measureTextareaTextWidthPx(el, text) {
  const raw = typeof text === 'string' ? text : '';
  if (!raw) return 0;
  let fontSizePx = 14;
  try {
    if (typeof window !== 'undefined' && el && typeof window.getComputedStyle === 'function') {
      const style = window.getComputedStyle(el);
      const parsed = parseFloat(style.fontSize);
      if (Number.isFinite(parsed) && parsed > 0) fontSizePx = parsed;
      if (typeof document !== 'undefined') {
        if (!cachedMeasureCanvasCtx) {
          cachedMeasureCanvasCtx = document.createElement('canvas')?.getContext?.('2d') ?? null;
        }
        if (cachedMeasureCanvasCtx) {
          cachedMeasureCanvasCtx.font = style.font || `${style.fontWeight || '400'} ${fontSizePx}px ${style.fontFamily || 'sans-serif'}`;
          const measured = cachedMeasureCanvasCtx.measureText(raw).width;
          if (Number.isFinite(measured) && measured > 0) return measured;
        }
      }
    }
  } catch {
    // 非浏览器/测试环境回退至字符宽度估算
  }
  return estimateComposerTextWidthPx(raw, fontSizePx);
}

/**
 * 首帧同步判定输入框是否应直接以多行布局（操作栏独占底行）挂载：
 * 不仅识别显式换行符 `\n`，同时对无 `\n` 但超出单行可用宽度的长文本首帧立即切入多行态，杜绝首帧挤压或 `+` 错位。
 */
export function shouldInitialComposerMultiline(text, singleLineBudgetPx = 220) {
  const raw = typeof text === 'string' ? text : '';
  if (!raw) return false;
  if (raw.includes('\n')) return true;
  const budget = Number.isFinite(singleLineBudgetPx) && singleLineBudgetPx > 40 ? singleLineBudgetPx : 220;
  return estimateComposerTextWidthPx(raw, 14) > budget;
}

/**
 * 统一测量输入框 textarea 高度：
 * - 空文本 `!text` 时直接锁定单行高度，绝不读取 `scrollHeight`（防止展开首帧误撑高）；
 * - 非空文本时按当前实际宽度重测 `scrollHeight`，并在 `[singleLineHeight, maxHeight]` 间自然撑高。
 */
export function measureComposerTextareaHeight(
  el,
  text,
  { singleLineHeight = CAPSULE_SINGLE_LINE_HEIGHT, maxHeight = CAPSULE_MAX_HEIGHT } = {},
) {
  if (!el) return { height: singleLineHeight, multiline: false };
  const raw = typeof text === 'string' ? text : '';
  if (!raw) {
    el.style.height = `${singleLineHeight}px`;
    el.style.overflowY = 'hidden';
    return { height: singleLineHeight, multiline: false };
  }
  el.style.height = '0px';
  const scrollH = el.scrollHeight;
  const nextHeight = Math.max(singleLineHeight, Math.min(maxHeight, scrollH));
  el.style.height = `${nextHeight}px`;
  el.style.overflowY = scrollH > maxHeight ? 'auto' : 'hidden';
  const multiline = Boolean(raw.includes('\n') || scrollH > singleLineHeight + 6);
  return { height: nextHeight, multiline };
}

export function measureCapsuleTextareaHeight(el, text) {
  return measureComposerTextareaHeight(el, text, {
    singleLineHeight: CAPSULE_SINGLE_LINE_HEIGHT,
    maxHeight: CAPSULE_MAX_HEIGHT,
  });
}

/**
 * 单行 ⇄ 多行防震荡滞回求解器（纯函数）：
 * - 空文本立刻回到单行；含换行符或实测折行立即进入/保持多行；
 * - 已处于多行态且无换行、在全宽下仅占 1 行时，仅当文本宽度显著低于单行有效宽度阈值才回退单行，根治临界跳帧震荡。
 */
export function resolveComposerMultilineState({
  prevMultiline = false,
  text = '',
  measuredMulti = false,
  singleLineWidth = 0,
  textWidth = null,
} = {}) {
  const raw = typeof text === 'string' ? text : '';
  if (!raw) return false;
  if (raw.includes('\n')) return true;
  if (measuredMulti) return true;
  if (!prevMultiline) return false;
  const baseWidth = Number.isFinite(singleLineWidth) && singleLineWidth > 40 ? singleLineWidth : 220;
  const collapseThreshold = Math.max(
    0,
    Math.min(baseWidth * CAPSULE_COLLAPSE_HYSTERESIS_RATIO, baseWidth - CAPSULE_COLLAPSE_HYSTERESIS_PX),
  );
  const effectiveTextWidth = Number.isFinite(textWidth) ? textWidth : estimateComposerTextWidthPx(raw, 14);
  return effectiveTextWidth > collapseThreshold;
}

export const resolveCapsuleMultilineState = resolveComposerMultilineState;

/**
 * 共享多行测量 Hook（`CompanionCapsule` 与 `CompanionSessionCard` 统一复用同一套测量与滞回逻辑）。
 */
export function useComposerMultiline({
  inputRef,
  text = '',
  singleLineBudgetPx = 220,
  singleLineHeight = CAPSULE_SINGLE_LINE_HEIGHT,
  maxHeight = CAPSULE_MAX_HEIGHT,
  resetKey = '',
  onMultilineChange = null,
} = {}) {
  const [multiline, setMultiline] = useState(() => shouldInitialComposerMultiline(text, singleLineBudgetPx));
  const singleLineWidthRef = useRef(singleLineBudgetPx);
  const multilineRef = useRef(multiline);
  multilineRef.current = multiline;
  const prevResetKeyRef = useRef(resetKey);

  if (prevResetKeyRef.current !== resetKey) {
    prevResetKeyRef.current = resetKey;
    const initialMulti = shouldInitialComposerMultiline(text, singleLineBudgetPx);
    if (initialMulti !== multiline) {
      multilineRef.current = initialMulti;
      setMultiline(initialMulti);
    }
  }

  useIsomorphicLayoutEffect(() => {
    const el = inputRef?.current;
    if (!el) {
      const fallbackMulti = shouldInitialComposerMultiline(text, singleLineWidthRef.current);
      if (fallbackMulti !== multilineRef.current) {
        multilineRef.current = fallbackMulti;
        setMultiline(fallbackMulti);
        onMultilineChange?.(fallbackMulti);
      }
      return undefined;
    }

    const syncHeight = () => {
      const prevMulti = multilineRef.current;
      if (!prevMulti && el.clientWidth > 60) {
        singleLineWidthRef.current = Math.max(60, el.clientWidth - 4);
      }
      const { multiline: measuredMulti } = measureComposerTextareaHeight(el, text, {
        singleLineHeight,
        maxHeight,
      });
      const hasNewline = typeof text === 'string' && text.includes('\n');
      const textWidth = text && !hasNewline ? measureTextareaTextWidthPx(el, text) : null;
      const estimatedWrap = Boolean(
        text
        && !hasNewline
        && !prevMulti
        && !(el.clientWidth > 60)
        && shouldInitialComposerMultiline(text, singleLineBudgetPx),
      );
      const nextMulti = resolveComposerMultilineState({
        prevMultiline: prevMulti,
        text,
        measuredMulti: measuredMulti || estimatedWrap,
        singleLineWidth: singleLineWidthRef.current,
        textWidth,
      });
      if (nextMulti !== prevMulti) {
        multilineRef.current = nextMulti;
        setMultiline(nextMulti);
        onMultilineChange?.(nextMulti);
      }
    };

    syncHeight();
    if (!text || typeof ResizeObserver !== 'function') return undefined;
    let lastWidth = el.clientWidth;
    const observer = new ResizeObserver(() => {
      if (el.clientWidth !== lastWidth) {
        lastWidth = el.clientWidth;
        syncHeight();
      }
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [inputRef, text, multiline, singleLineBudgetPx, singleLineHeight, maxHeight, onMultilineChange]);

  return multiline;
}

/**
 * 全站统一双态 Composer 栅格原语：
 * - 单行态（`data-layout="single"`）：`[ 左侧触发/加号 ] [ 单行输入框 ] [ 右侧操作组 ]` 水平一行垂直居中；
 * - 多行态（`data-layout="multiline"`）：第一行输入框占满整行宽度，第二行操作栏独占一行（左 `+` 严格落左下角，右语音+发送严格落右下角）。
 */
export function renderCompanionComposerBody({
  className = '',
  testId,
  leadingTestId,
  fieldTestId,
  actionsTestId,
  multiline = false,
  layoutMode,
  layoutSpring,
  isMorphEntry = false,
  morphRevealTransition,
  leading = null,
  actions = null,
  children,
}) {
  return (
    <div
      className={['companion-composer-grid', className].filter(Boolean).join(' ')}
      data-testid={testId}
      data-layout={multiline ? 'multiline' : 'single'}
      data-multiline={multiline ? 'true' : undefined}
    >
      {leading ? (
        <motion.div
          layout={layoutMode}
          transition={layoutSpring}
          className="companion-capsule-leading"
          data-testid={leadingTestId}
        >
          {leading}
        </motion.div>
      ) : null}

      <motion.div
        className="companion-capsule-field"
        data-testid={fieldTestId}
        initial={isMorphEntry ? { opacity: 0, x: -4 } : false}
        animate={{ opacity: 1, x: 0 }}
        transition={isMorphEntry ? morphRevealTransition : { duration: 0 }}
      >
        {children}
      </motion.div>

      {actions ? (
        <motion.div
          layout={layoutMode}
          initial={isMorphEntry ? { opacity: 0, x: 4 } : false}
          animate={{ opacity: 1, x: 0 }}
          transition={isMorphEntry ? { ...layoutSpring, opacity: morphRevealTransition, x: morphRevealTransition } : layoutSpring}
          className="companion-capsule-actions"
          data-testid={actionsTestId}
        >
          {actions}
        </motion.div>
      ) : null}
    </div>
  );
}

export const CompanionComposerBody = renderCompanionComposerBody;

/**
 * 共享样式前后值明细与一键撤销上下文条（`CompanionCapsule` 与 `CompanionSessionCard` 复用）。
 */
export function renderCompanionStyleDiffBar({
  className = 'companion-style-summary-bar',
  testId = 'companion-style-summary',
  iconName = 'SlidersHorizontal',
  styleDiffs = [],
  summaryText = null,
  fallbackClassName = 'companion-style-summary-fallback',
  disabled = false,
  onUndo = null,
}) {
  const visibleDiffs = Array.isArray(styleDiffs) ? styleDiffs.slice(0, 2) : [];
  const totalCount = Array.isArray(styleDiffs) ? styleDiffs.length : 0;
  return (
    <div className={className} data-testid={testId}>
      <Glyph name={iconName} size={12} className="companion-style-summary-icon" />
      {visibleDiffs.length > 0 ? (
        <div className="companion-style-diff-list" data-testid="companion-style-diffs">
          {visibleDiffs.map((diff, idx) => (
            <span key={`${diff.label}-${idx}`} className="companion-style-diff-item" data-testid="companion-style-diff-item">
              <span className="companion-style-diff-label">{diff.label}:</span>
              {diff.before && (
                <>
                  <span className="companion-style-diff-before">{diff.before}</span>
                  <span className="companion-style-diff-arrow" aria-hidden="true">→</span>
                </>
              )}
              <span className="companion-style-diff-after">{diff.after}</span>
            </span>
          ))}
          {totalCount > 2 && (
            <span className="companion-style-diff-more" data-testid="companion-style-diff-more">等 {totalCount} 项</span>
          )}
        </div>
      ) : (
        <span className={fallbackClassName}>{summaryText}</span>
      )}
      {onUndo && (
        <button
          type="button"
          className="companion-style-undo-btn"
          data-testid="companion-style-undo"
          aria-label="撤销本次样式修改并移除气泡"
          title="撤销本次样式修改并移除气泡"
          disabled={disabled}
          onClick={event => {
            event.stopPropagation();
            void onUndo();
          }}
        >
          <Glyph name="RotateCcw" size={12} />
          <span>撤销</span>
        </button>
      )}
    </div>
  );
}

export const CompanionStyleDiffBar = renderCompanionStyleDiffBar;

/**
 * 共享已选 Skill / MCP 胶囊标签组（`CompanionCapsule` 与 `CompanionSessionCard` 复用）。
 */
export function renderCompanionActiveCapabilityChips({
  testId = 'companion-active-chips',
  selectedSkills = [],
  selectedMcps = [],
  onRemoveSkill = null,
  onRemoveMcp = null,
}) {
  if (!selectedSkills.length && !selectedMcps.length) return null;
  return (
    <div className="companion-active-chips" data-testid={testId}>
      {selectedSkills.map(id => (
        <button
          key={`skill:${id}`}
          type="button"
          className="companion-active-chip"
          onClick={() => onRemoveSkill?.(id)}
          aria-label={`移除 Skill ${id}`}
        >
          <span>/{id}</span>
          <Glyph name="X" size={11} />
        </button>
      ))}
      {selectedMcps.map(id => (
        <button
          key={`mcp:${id}`}
          type="button"
          className="companion-active-chip"
          onClick={() => onRemoveMcp?.(id)}
          aria-label={`移除 MCP ${id}`}
        >
          <span>MCP: {id}</span>
          <Glyph name="X" size={11} />
        </button>
      ))}
    </div>
  );
}

export const CompanionActiveCapabilityChips = renderCompanionActiveCapabilityChips;

/**
 * 随行 AI 胶囊与完整会话卡共用的原生 `ChatComposerDrawer` 上下文抽屉（基于 @astryxdesign/core `ChatComposerDrawer` + `Token`）。
 * 统一承载待发送样式改动明细/一键撤销与已选 Skill / MCP 标签，严禁在胶囊态另写手搓提示条。
 */
export function CompanionContextDrawer({
  testId = 'companion-context-drawer',
  className = 'csc-composer-drawer',
  styleDiffs = [],
  styleSummary = null,
  selectedSkills = [],
  selectedMcps = [],
  disabled = false,
  defaultIsCollapsed = true,
  onUndoPendingStyles = null,
  onRemoveSkill = null,
  onRemoveMcp = null,
  activeChipsTestId = 'companion-active-chips',
}) {
  const normalizedStyleDiffs = Array.isArray(styleDiffs) ? styleDiffs.filter(Boolean) : [];
  const hasStyleDiffs = normalizedStyleDiffs.length > 0;
  const hasStyleSummaryOnly = !hasStyleDiffs && Boolean(styleSummary);
  const hasStyleContext = hasStyleDiffs || hasStyleSummaryOnly;
  const hasSelectedCaps = selectedSkills.length > 0 || selectedMcps.length > 0;
  const contextItemCount = (hasStyleDiffs ? normalizedStyleDiffs.length : (hasStyleSummaryOnly ? 1 : 0))
    + selectedSkills.length
    + selectedMcps.length;
  if (contextItemCount === 0) return null;

  const categories = [
    hasStyleContext ? '项样式改动' : null,
    hasSelectedCaps ? '项已选能力' : null,
  ].filter(Boolean);
  const drawerLabel = categories.length === 1 ? categories[0] : '项上下文';

  return (
    <ChatComposerDrawer
      data-testid={testId}
      className={className}
      count={contextItemCount}
      label={drawerLabel}
      defaultIsCollapsed={defaultIsCollapsed}
    >
      {hasStyleDiffs && (
        <span className="csc-drawer-group" data-testid="companion-style-diffs">
          {normalizedStyleDiffs.map((diff, idx) => {
            const diffLabel = diff.before
              ? `${diff.label}: ${diff.before} → ${diff.after}`
              : `${diff.label}: ${diff.after}`;
            const singleRemovable = normalizedStyleDiffs.length === 1 && Boolean(onUndoPendingStyles);
            return (
              <Token
                key={`${diff.label}-${idx}`}
                size="sm"
                label={diffLabel}
                data-testid={singleRemovable ? 'companion-style-undo' : 'companion-style-diff-item'}
                isDisabled={disabled}
                onRemove={singleRemovable ? () => { void onUndoPendingStyles(); } : undefined}
              />
            );
          })}
          {normalizedStyleDiffs.length > 1 && onUndoPendingStyles && (
            <Token
              size="sm"
              label="撤销"
              data-testid="companion-style-undo"
              isDisabled={disabled}
              onClick={() => { void onUndoPendingStyles(); }}
            />
          )}
        </span>
      )}
      {hasStyleSummaryOnly && (
        <Token
          size="sm"
          label={styleSummary}
          data-testid={onUndoPendingStyles ? 'companion-style-undo' : undefined}
          isDisabled={disabled}
          onRemove={onUndoPendingStyles ? () => { void onUndoPendingStyles(); } : undefined}
        />
      )}
      {hasSelectedCaps && (
        <span className="csc-drawer-group" data-testid={activeChipsTestId}>
          {selectedSkills.map(id => (
            <Token
              key={`skill:${id}`}
              size="sm"
              label={`/${id}`}
              onRemove={onRemoveSkill ? () => onRemoveSkill(id) : undefined}
            />
          ))}
          {selectedMcps.map(id => (
            <Token
              key={`mcp:${id}`}
              size="sm"
              label={`MCP: ${id}`}
              onRemove={onRemoveMcp ? () => onRemoveMcp(id) : undefined}
            />
          ))}
        </span>
      )}
    </ChatComposerDrawer>
  );
}

/**
 * 实时测量形变表面内部自然高度（避免 Motion 在 `height: 'auto'` ⇄ `'auto'` 切换时丢失高度动画）。
 * - 仅在启用且非 `reduced` 模式下观测 `ResizeObserver`，SSR 或未挂载时返回 `null` 回退 `'auto'`。
 */
export function useMeasuredMorphHeight(ref, { enabled = true, depsKey = '' } = {}) {
  const [measuredHeight, setMeasuredHeight] = useState(null);
  const lastHeightRef = useRef(null);

  useIsomorphicLayoutEffect(() => {
    const el = ref?.current;
    if (!enabled || !el) {
      lastHeightRef.current = null;
      setMeasuredHeight(null);
      return undefined;
    }
    const syncHeight = () => {
      const next = Math.ceil(el.offsetHeight || el.getBoundingClientRect?.().height || 0);
      if (next > 0 && next !== lastHeightRef.current) {
        lastHeightRef.current = next;
        setMeasuredHeight(next);
      }
    };
    syncHeight();
    if (typeof ResizeObserver !== 'function') return undefined;
    const observer = new ResizeObserver(syncHeight);
    observer.observe(el);
    return () => observer.disconnect();
  }, [enabled, depsKey]);

  return measuredHeight;
}

/**
 * 头像钉圆形容器本体双向形变表面（作为 `AnimatePresence` 直接子节点）：
 * - Enter：从头像圆形精确屏幕矩形（`PIN_SIZE × PIN_SIZE`、`border-radius: 50%`）弹簧展开为 368px 胶囊或 420px 会话卡；
 * - Exit / Retract：平滑反向回缩至原始头像圆形尺寸、坐标与 `50%` 圆角后再卸载，无缝交还底层头像钉显示。
 */
export function renderPinMorphSurface({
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

  const shellVariants = reduced
    ? {
        enterStart: {
          opacity: 0,
          x: 0,
          y: 0,
          width: pinMorph.width,
          borderRadius: stableRadius,
          overflow: 'hidden',
        },
        collapsed: {
          opacity: 0,
          x: 0,
          y: 0,
          width: pinMorph.width,
          borderRadius: stableRadius,
          overflow: 'hidden',
          transition: { duration: MOTION_DURATION.reduced },
        },
        expanded: {
          opacity: 1,
          x: 0,
          y: 0,
          width: pinMorph.width,
          height: resolvedExpandedHeight,
          borderRadius: stableRadius,
          overflow: 'hidden',
          transition: { duration: MOTION_DURATION.reduced },
        },
      }
    : {
        enterStart: {
          opacity: 1,
          x: collapsedDeltaX,
          y: collapsedDeltaY,
          width: pinMorph.pinSize,
          height: pinMorph.pinSize,
          borderRadius: stableRadius,
          overflow: 'hidden',
        },
        collapsed: {
          opacity: 1,
          x: collapsedDeltaX,
          y: collapsedDeltaY,
          width: pinMorph.pinSize,
          height: pinMorph.pinSize,
          borderRadius: stableRadius,
          overflow: 'hidden',
          transition: PIN_RETRACT_TRANSITION,
        },
        expanded: {
          opacity: 1,
          x: 0,
          y: 0,
          width: pinMorph.width,
          height: resolvedExpandedHeight,
          borderRadius: stableRadius,
          overflow: 'hidden',
          transition: stageName === 'session-card' ? PIN_STAGE_MORPH_SPRING : PIN_EXPAND_SPRING,
        },
      };

  const contentVariants = reduced
    ? {
        enterStart: { opacity: 0 },
        collapsed: { opacity: 0, transition: { duration: MOTION_DURATION.reduced } },
        expanded: { opacity: 1, transition: { duration: MOTION_DURATION.reduced } },
      }
    : {
        enterStart: { opacity: 0 },
        collapsed: { opacity: 0, transition: { duration: 0.06, ease: MOTION_EASE.in } },
        expanded: { opacity: 1, transition: { duration: 0.12, ease: MOTION_EASE.out } },
      };

  const avatarVariants = reduced
    ? {
        enterStart: { opacity: 0 },
        collapsed: { opacity: 0 },
        expanded: { opacity: 0 },
      }
    : {
        enterStart: { opacity: 1, scale: 1 },
        collapsed: { opacity: 1, scale: 1, transition: { duration: 0.06, ease: MOTION_EASE.out } },
        expanded: { opacity: 0, scale: 0.88, transition: { duration: 0.08, ease: MOTION_EASE.out } },
      };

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

export const PinMorphSurface = renderPinMorphSurface;
