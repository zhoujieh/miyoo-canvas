import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { ChatSendButton, IconButton, Popover, Text } from '../ui/controls';
import { Glyph } from '../ui/icons';
import { MiyooAvatar } from '../ui/miyoo-avatar';
import { VoicePill } from '../ui/voice-pill';
import { MOTION_DURATION, MOTION_EASE, SHARED_LAYOUT_SPRING, motion } from '../ui/motion';
import { isImeComposingKeyEvent } from '../review/annotation-input';
import { AgentPickerPanel } from './agent-picker-popover';
import { SlashCommandMenu, handleSlashKeyDown } from './slash-command-menu';
import {
  SLASH_ITEM_KINDS,
  applySlashSelection,
  clampActiveIndex,
  filterSlashItems,
  parseSlashTrigger,
} from './slash-command-model.mjs';

const EMPTY = Object.freeze([]);
export const CAPSULE_EXPANDED_WIDTH = 368;
export const CAPSULE_SINGLE_ROW_HEIGHT = 48;
export const CAPSULE_SINGLE_LINE_HEIGHT = 20;
export const CAPSULE_MAX_HEIGHT = 140;
export const CAPSULE_COLLAPSE_HYSTERESIS_RATIO = 0.78;
export const CAPSULE_COLLAPSE_HYSTERESIS_PX = 44;
export const SLASH_MENU_TOP_FLIP_THRESHOLD = 240;

const ICON_MORPH_SPRING = { type: 'spring', stiffness: 460, damping: 28, mass: 0.65 };
const BAR_REFLOW_SPRING = { type: 'spring', stiffness: 460, damping: 38, mass: 0.65 };
const HEIGHT_EASE_TRANSITION = { duration: 0.18, ease: MOTION_EASE.out };

let cachedMeasureCanvasCtx = null;

/**
 * 决定 `/` 斜杠命令菜单的弹出方向：胶囊靠近视口顶部（top < 240px）时自动翻转向下展开，避免被顶边裁切。
 */
export function resolveSlashMenuPlacement(rect, threshold = SLASH_MENU_TOP_FLIP_THRESHOLD) {
  if (rect && Number.isFinite(rect.top) && rect.top < threshold) {
    return 'bottom';
  }
  return 'top';
}

/**
 * 计算悬浮球 MiYoo IP 与胶囊左侧 `+` 号之间的双向形变方向（严格遵守 reduced-motion 静态降级）。
 */
export function resolveLeadingIconMorph({ fromStage = null, toStage = null, reduced = false } = {}) {
  if (reduced) return { active: false, direction: null };
  if (fromStage === 'pill' && toStage === 'composer') {
    return { active: true, direction: 'pill-to-plus' };
  }
  if (fromStage === 'composer' && toStage === 'pill') {
    return { active: true, direction: 'plus-to-pill' };
  }
  return { active: false, direction: null };
}

/**
 * 估算纯文本在给定字号下的单行渲染像素宽度（供无 Canvas 环境的 SSR / 单测滞回判定兜底）。
 */
export function estimateCapsuleTextWidthPx(text, fontSizePx = 14) {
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

function measureTextareaTextWidthPx(el, text) {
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
  return estimateCapsuleTextWidthPx(raw, fontSizePx);
}

/**
 * 测量单行极简胶囊 textarea 高度：
 * - 空文本 `!text` 时直接锁定单行高度 `CAPSULE_SINGLE_LINE_HEIGHT`，绝不读取 `scrollHeight`（防止 44px 展开首帧误撑高到 140px）；
 * - 非空文本时按当前实际宽度重测 `scrollHeight`，并在 `[CAPSULE_SINGLE_LINE_HEIGHT, CAPSULE_MAX_HEIGHT]` 间自然撑高。
 */
export function measureCapsuleTextareaHeight(el, text) {
  if (!el) return { height: CAPSULE_SINGLE_LINE_HEIGHT, multiline: false };
  const raw = typeof text === 'string' ? text : '';
  if (!raw) {
    el.style.height = `${CAPSULE_SINGLE_LINE_HEIGHT}px`;
    el.style.overflowY = 'hidden';
    return { height: CAPSULE_SINGLE_LINE_HEIGHT, multiline: false };
  }
  el.style.height = '0px';
  const scrollH = el.scrollHeight;
  const nextHeight = Math.max(CAPSULE_SINGLE_LINE_HEIGHT, Math.min(CAPSULE_MAX_HEIGHT, scrollH));
  el.style.height = `${nextHeight}px`;
  el.style.overflowY = scrollH > CAPSULE_MAX_HEIGHT ? 'auto' : 'hidden';
  const multiline = Boolean(raw.includes('\n') || nextHeight > CAPSULE_SINGLE_LINE_HEIGHT + 6);
  return { height: nextHeight, multiline };
}

/**
 * 单行 ⇄ 多行防震荡滞回求解器（纯函数）：
 * - 空文本立刻回到单行；含换行符或实测多行立即进入/保持多行；
 * - 已处于多行态且无换行、在全宽下仅占 1 行时，仅当文本宽度显著低于单行有效宽度阈值（min(78% 宽, 单行宽 - 44px)）才回退单行，
 *   彻底根治 Grid 变宽后 ResizeObserver 反复把刚展开的 2 行文本重算回 1 行造成的临界跳帧震荡。
 */
export function resolveCapsuleMultilineState({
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
  const effectiveTextWidth = Number.isFinite(textWidth) ? textWidth : estimateCapsuleTextWidthPx(raw, 14);
  return effectiveTextWidth > collapseThreshold;
}

/**
 * 随行 AI 阶段 ② 368px 舒适胶囊输入框：
 * - 单行高度 ~48px、14px/20px 字号（左：MiYoo IP 平滑形变的 `+` 会话/模型面板触发器；中：单行自动撑高输入框；右：语音 + 发送）；
 * - 引入基于真实/估算像素宽度的单行⇄多行滞回判定与同步首帧抑制，叠加外框平滑高度过渡，彻底零跳帧；
 * - 唯一提交动作：回车或点发送直发本场景热会话。
 */
export function CompanionCapsule({
  text = '',
  onChangeText,
  placeholder = '告诉 AI 怎么改，/ 选工具',
  submitting = false,
  canSubmit = false,
  styleSummary = null,
  styleDiffs = EMPTY,
  onUndoPendingStyles = null,
  selectedSkills = EMPTY,
  selectedMcps = EMPTY,
  selectedSlashIds = EMPTY,
  skills = EMPTY,
  mcps = EMPTY,
  agents = EMPTY,
  sceneSessions = EMPTY,
  targetAgent = null,
  launchState = null,
  sceneId = null,
  sceneTitle = '',
  storage = null,
  voice = null,
  promptVoicePhase = 'idle',
  activeDraftId = '',
  autoFocus = true,
  reduced = false,
  sharedLayout = false,
  morphFromPill = false,
  morphSeq = 0,
  agentPickerOpen = false,
  agentPickerView: agentPickerViewProp = null,
  onAgentPickerViewChange = null,
  onAgentPickerOpenChange = null,
  onSlashOpenChange = null,
  onMultilineChange = null,
  onComposingChange = null,
  onSelectSession = null,
  onConfirmLaunch = null,
  onExpandSession: _onExpandSession = null,
  onToggleSkill = null,
  onToggleMcp = null,
  onSelectSlashItem = null,
  onToggleVoice = null,
  onSubmit = null,
  onDismiss = null,
}) {
  const [internalPickerView, setInternalPickerView] = useState('sessions');
  const agentPickerView = agentPickerViewProp ?? internalPickerView;
  const setAgentPickerView = nextView => {
    setInternalPickerView(nextView);
    onAgentPickerViewChange?.(nextView);
  };
  const [caret, setCaret] = useState(0);
  const [dismissedSig, setDismissedSig] = useState('');
  const [activeIndex, setActiveIndex] = useState(0);
  const [multiline, setMultiline] = useState(() => typeof text === 'string' && text.includes('\n'));
  const [slashPlacement, setSlashPlacement] = useState('top');
  const [frameHeight, setFrameHeight] = useState(null);
  const [heightAnimating, setHeightAnimating] = useState(false);
  const [dismissedMorphSeq, setDismissedMorphSeq] = useState(-1);

  const capsuleRef = useRef(null);
  const innerRef = useRef(null);
  const inputRef = useRef(null);
  const openAtDownRef = useRef(false);
  const singleLineWidthRef = useRef(0);
  const frameHeightRef = useRef(null);
  const multilineRef = useRef(multiline);
  multilineRef.current = multiline;

  const showPillGhost = Boolean(morphFromPill && !reduced && morphSeq > dismissedMorphSeq);

  useLayoutEffect(() => {
    const el = inputRef.current;
    if (!el || !autoFocus || promptVoicePhase === 'recording') return;
    if (document.activeElement !== el) {
      el.focus?.({ preventScroll: true });
    }
  }, [activeDraftId, autoFocus, promptVoicePhase]);

  useLayoutEffect(() => {
    const el = inputRef.current;
    if (!el) return undefined;

    const syncHeight = () => {
      const prevMulti = multilineRef.current;
      if (!prevMulti && el.clientWidth > 60) {
        singleLineWidthRef.current = Math.max(60, el.clientWidth - 4);
      }
      const { multiline: measuredMulti } = measureCapsuleTextareaHeight(el, text);
      const hasNewline = typeof text === 'string' && text.includes('\n');
      const textWidth = text && !hasNewline ? measureTextareaTextWidthPx(el, text) : null;
      const nextMulti = resolveCapsuleMultilineState({
        prevMultiline: prevMulti,
        text,
        measuredMulti,
        singleLineWidth: singleLineWidthRef.current,
        textWidth,
      });

      // 从单行刚折行进入多行时，避免把窄栏下的临时 2 行高度带入即将变宽的多行首帧造成 110px → 86px 跳帧
      if (!prevMulti && nextMulti && !hasNewline) {
        el.style.height = `${CAPSULE_SINGLE_LINE_HEIGHT}px`;
      }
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
  }, [text, multiline, onMultilineChange]);

  // 监测内层自然高度并驱动外框平滑过渡，单行⇄多行及逐行撑高零跳帧
  useLayoutEffect(() => {
    const inner = innerRef.current;
    if (!inner || reduced) {
      frameHeightRef.current = null;
      setFrameHeight(null);
      setHeightAnimating(false);
      return undefined;
    }
    const syncFrame = () => {
      const nextH = Math.ceil(inner.getBoundingClientRect?.().height || inner.offsetHeight || 0);
      if (nextH > 0 && nextH !== frameHeightRef.current) {
        if (frameHeightRef.current !== null) setHeightAnimating(true);
        frameHeightRef.current = nextH;
        setFrameHeight(nextH);
      }
    };
    syncFrame();
    if (typeof ResizeObserver !== 'function') return undefined;
    const observer = new ResizeObserver(syncFrame);
    observer.observe(inner);
    return () => observer.disconnect();
  }, [reduced]);

  const slashTrigger = useMemo(() => parseSlashTrigger(text, caret), [text, caret]);
  const slashSig = slashTrigger ? `${slashTrigger.start}:${slashTrigger.query}` : '';
  const slashOpen = Boolean(slashTrigger && slashSig !== dismissedSig);
  const slashItems = useMemo(
    () => (slashOpen ? filterSlashItems({ skills, mcps, query: slashTrigger.query }) : EMPTY),
    [slashOpen, skills, mcps, slashTrigger?.query],
  );

  useEffect(() => {
    setActiveIndex(0);
  }, [slashSig]);

  useEffect(() => {
    onSlashOpenChange?.(slashOpen);
    return () => onSlashOpenChange?.(false);
  }, [slashOpen, onSlashOpenChange]);

  useLayoutEffect(() => {
    if (!slashOpen) return;
    const nextPlacement = resolveSlashMenuPlacement(capsuleRef.current?.getBoundingClientRect?.());
    setSlashPlacement(prev => (prev === nextPlacement ? prev : nextPlacement));
  }, [slashOpen, slashSig]);

  const handleChooseSlashItem = item => {
    if (!item) return;
    onSelectSlashItem?.(item);
    if (slashTrigger) {
      const { nextText, nextCaret } = applySlashSelection(text, slashTrigger, item);
      onChangeText?.(nextText);
      setCaret(nextCaret);
      setDismissedSig('');
      requestAnimationFrame(() => {
        const el = inputRef.current;
        if (el) {
          el.focus?.({ preventScroll: true });
          el.setSelectionRange?.(nextCaret, nextCaret);
        }
      });
    }
  };

  const handleKeyDown = event => {
    if (isImeComposingKeyEvent(event)) return;
    if (slashOpen) {
      const handled = handleSlashKeyDown(event, {
        items: slashItems,
        activeIndex: clampActiveIndex(activeIndex, slashItems.length),
        onMove: setActiveIndex,
        onSelect: handleChooseSlashItem,
        onClose: () => setDismissedSig(slashSig),
      });
      if (handled) {
        event.stopPropagation?.();
        return;
      }
    }
    if (event.key === 'Escape' && !event.shiftKey && !event.metaKey && !event.ctrlKey) {
      event.preventDefault();
      onDismiss?.();
      return;
    }
    if (event.key === 'Enter' && !event.shiftKey && !event.metaKey && !event.ctrlKey && !event.altKey) {
      event.preventDefault();
      if (canSubmit) {
        onSubmit?.(text);
      }
    }
  };

  const hasActiveTags = selectedSkills.length > 0 || selectedMcps.length > 0;
  const visibleStyleDiffs = Array.isArray(styleDiffs) ? styleDiffs.slice(0, 2) : EMPTY;
  const totalStyleDiffCount = Array.isArray(styleDiffs) ? styleDiffs.length : 0;
  const hasStyleBar = Boolean(visibleStyleDiffs.length > 0 || styleSummary);
  const hasContextBar = Boolean(hasStyleBar || hasActiveTags);
  const isMorphEntry = Boolean(morphFromPill && !reduced);
  const contentFadeTransition = reduced
    ? { duration: MOTION_DURATION.reduced }
    : sharedLayout
      ? { opacity: { delay: 0.05, duration: 0.14, ease: MOTION_EASE.out }, layout: SHARED_LAYOUT_SPRING }
      : { duration: MOTION_DURATION.fast, ease: MOTION_EASE.out };
  const morphRevealTransition = { delay: 0.04, duration: 0.15, ease: MOTION_EASE.out };
  const agentButtonTooltip = targetAgent
    ? `当前会话：${targetAgent.displayName || targetAgent.name || targetAgent.brandLabel || 'AI'}`
    : '选择会话与模型';

  const layoutSpring = reduced
    ? { duration: MOTION_DURATION.reduced }
    : { layout: BAR_REFLOW_SPRING };
  const layoutMode = reduced ? undefined : 'position';

  const triggerIconNode = (
    <span className="companion-trigger-morph-slot">
      {showPillGhost && (
        <motion.span
          key={`pill-ghost-${morphSeq}`}
          className="companion-trigger-morph-layer"
          data-testid="companion-morph-ghost-avatar"
          aria-hidden="true"
          initial={{ opacity: 1, scale: 1.08, rotate: 0 }}
          animate={{ opacity: 0, scale: 0.32, rotate: 90 }}
          transition={{ duration: 0.2, ease: MOTION_EASE.out }}
          onAnimationComplete={() => setDismissedMorphSeq(morphSeq)}
        >
          <MiyooAvatar size={22} breathing={false} />
        </motion.span>
      )}
      <motion.span
        key={isMorphEntry ? `plus-enter-${morphSeq}` : 'plus-steady'}
        className="companion-trigger-morph-layer"
        data-testid="companion-trigger-plus"
        initial={isMorphEntry ? { opacity: 0, scale: 0.32, rotate: -90 } : false}
        animate={{ opacity: 1, scale: 1, rotate: 0 }}
        transition={reduced ? { duration: 0 } : ICON_MORPH_SPRING}
      >
        <Glyph name="Plus" size={22} />
      </motion.span>
    </span>
  );

  return (
    <motion.div
      ref={capsuleRef}
      layout={sharedLayout && !reduced ? 'position' : undefined}
      className="companion-capsule"
      data-testid="companion-entry-composer"
      data-multiline={multiline ? 'true' : undefined}
      initial={reduced || isMorphEntry ? false : { opacity: 0 }}
      animate={{ opacity: 1 }}
      transition={contentFadeTransition}
      onCompositionStart={() => onComposingChange?.(true)}
      onCompositionEnd={() => onComposingChange?.(false)}
    >
      {slashOpen && (
        <div
          className="companion-slash-slot"
          data-testid="companion-composer-slash-slot"
          data-placement={slashPlacement}
        >
          <SlashCommandMenu
            items={slashItems}
            activeIndex={activeIndex}
            selectedIds={selectedSlashIds}
            query={slashTrigger?.query ?? ''}
            placement={slashPlacement}
            onHoverIndex={setActiveIndex}
            onSelect={handleChooseSlashItem}
            onClose={() => setDismissedSig(slashSig)}
          />
        </div>
      )}

      <motion.div
        className="companion-capsule-frame"
        data-height-animating={heightAnimating ? 'true' : undefined}
        initial={false}
        animate={!reduced && frameHeight ? { height: frameHeight } : undefined}
        transition={reduced ? { duration: 0 } : HEIGHT_EASE_TRANSITION}
        onAnimationComplete={() => setHeightAnimating(false)}
      >
        <div ref={innerRef} className="companion-capsule-inner">
          {hasContextBar && (
            <div className="companion-capsule-context">
              {hasStyleBar && (
                <div className="companion-style-summary-bar" data-testid="companion-style-summary">
                  <Glyph name="SlidersHorizontal" size={12} className="companion-style-summary-icon" />
                  <div className="companion-style-diff-list" data-testid="companion-style-diffs">
                    {visibleStyleDiffs.length > 0 ? (
                      <>
                        {visibleStyleDiffs.map((diff, idx) => (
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
                        {totalStyleDiffCount > 2 && (
                          <span className="companion-style-diff-more" data-testid="companion-style-diff-more">等 {totalStyleDiffCount} 项</span>
                        )}
                      </>
                    ) : (
                      <span className="companion-style-summary-fallback">{styleSummary}</span>
                    )}
                  </div>
                  {onUndoPendingStyles && (
                    <button
                      type="button"
                      className="companion-style-undo-btn"
                      data-testid="companion-style-undo"
                      aria-label="撤销本次样式修改并移除气泡"
                      title="撤销本次样式修改并移除气泡"
                      disabled={submitting}
                      onClick={event => {
                        event.stopPropagation();
                        void onUndoPendingStyles();
                      }}
                    >
                      <Glyph name="RotateCcw" size={12} />
                      <span>撤销</span>
                    </button>
                  )}
                </div>
              )}
              {hasActiveTags && (
                <div className="companion-active-chips" data-testid="companion-active-chips">
                  {selectedSkills.map(id => (
                    <button
                      key={`${SLASH_ITEM_KINDS.SKILL}:${id}`}
                      type="button"
                      className="companion-active-chip"
                      onClick={() => onToggleSkill?.(id)}
                      aria-label={`移除 Skill ${id}`}
                    >
                      <span>/{id}</span>
                      <Glyph name="X" size={11} />
                    </button>
                  ))}
                  {selectedMcps.map(id => (
                    <button
                      key={`${SLASH_ITEM_KINDS.MCP}:${id}`}
                      type="button"
                      className="companion-active-chip"
                      onClick={() => onToggleMcp?.(id)}
                      aria-label={`移除 MCP ${id}`}
                    >
                      <span>MCP: {id}</span>
                      <Glyph name="X" size={11} />
                    </button>
                  ))}
                </div>
              )}
            </div>
          )}

          <div
            className="companion-capsule-body"
            data-testid="companion-capsule-body"
            data-layout={multiline ? 'multiline' : 'single'}
          >
            <motion.div
              layout={layoutMode}
              transition={layoutSpring}
              className="companion-capsule-leading"
            >
              <Popover
                isOpen={agentPickerOpen}
                onOpenChange={nextOpen => onAgentPickerOpenChange?.(nextOpen)}
                placement="above"
                alignment="start"
                width={304}
                padding={0}
                className="companion-agent-popover"
                hasLightDismiss
                hasEscapeDismiss
                label="选择会话与模型"
                content={
                  <div
                    className="companion-agent-popover-body"
                    data-testid="companion-agent-popover"
                    onPointerDown={event => event.stopPropagation()}
                    onClick={event => event.stopPropagation()}
                  >
                    <AgentPickerPanel
                      view={agentPickerView}
                      onViewChange={setAgentPickerView}
                      launchState={launchState}
                      agents={sceneSessions.length ? sceneSessions : agents}
                      selectedAgentId={targetAgent?.agentId ?? null}
                      currentGroupId={sceneId}
                      currentGroupTitle={sceneTitle}
                      storage={storage}
                      confirmLabel="新建并设为当前"
                      onSelectSession={agent => {
                        onSelectSession?.(agent);
                        onAgentPickerOpenChange?.(false);
                      }}
                      onConfirmLaunch={onConfirmLaunch ? async cfg => {
                        const res = await onConfirmLaunch(cfg);
                        if (res?.ok) onAgentPickerOpenChange?.(false);
                        return res;
                      } : null}
                      onClose={() => onAgentPickerOpenChange?.(false)}
                    />
                  </div>
                }
              >
                {triggerProps => (
                  <IconButton
                    {...triggerProps}
                    size="md"
                    variant="ghost"
                    className="companion-agent-trigger companion-capsule-icon-btn"
                    label="选择会话与模型"
                    tooltip={agentButtonTooltip}
                    data-testid="companion-agent-trigger"
                    aria-expanded={agentPickerOpen}
                    icon={triggerIconNode}
                    onPointerDown={event => {
                      event.stopPropagation();
                      openAtDownRef.current = agentPickerOpen;
                    }}
                    onClick={event => {
                      event.stopPropagation();
                      const wasOpenOnPress = openAtDownRef.current;
                      openAtDownRef.current = false;
                      if (!wasOpenOnPress && !agentPickerOpen) {
                        onAgentPickerOpenChange?.(true);
                      }
                      triggerProps.onClick?.(event);
                    }}
                  />
                )}
              </Popover>
            </motion.div>

            <motion.div
              className="companion-capsule-field"
              initial={isMorphEntry ? { opacity: 0, x: -4 } : false}
              animate={{ opacity: 1, x: 0 }}
              transition={isMorphEntry ? morphRevealTransition : { duration: 0 }}
            >
              {promptVoicePhase === 'recording' ? (
                <VoicePill
                  className="companion-voice-pill"
                  testId="companion-voice-pill"
                  elapsedMs={voice?.state?.elapsedMs ?? 0}
                  levels={voice?.levels}
                  warned={Boolean(voice?.state?.warned)}
                  confirmCancel={Boolean(voice?.state?.confirmCancel)}
                  onStop={() => { void voice?.stopAndSummarize?.(); }}
                  onCancel={() => voice?.requestCancel?.()}
                  onConfirmCancel={() => voice?.confirmCancel?.()}
                  onKeepRecording={() => voice?.keepRecording?.()}
                  onCollapse={() => { void voice?.stopAndSummarize?.(); }}
                />
              ) : promptVoicePhase === 'summarizing' ? (
                <Text type="caption" color="secondary" className="companion-voice-summarizing" data-testid="companion-voice-summarizing">
                  正在转写语音…
                </Text>
              ) : (
                <textarea
                  ref={inputRef}
                  className="companion-capsule-input"
                  data-testid="companion-capsule-input"
                  rows={1}
                  maxLength={4000}
                  aria-label="告诉 MiYoo AI 想要做什么"
                  placeholder={placeholder}
                  disabled={submitting}
                  value={text}
                  onChange={event => {
                    const nextVal = event.target.value;
                    const nextCaret = event.target.selectionStart ?? nextVal.length;
                    onChangeText?.(nextVal);
                    setCaret(nextCaret);
                    setDismissedSig('');
                  }}
                  onSelect={event => {
                    const nextCaret = event.currentTarget.selectionStart;
                    if (Number.isFinite(nextCaret)) setCaret(nextCaret);
                  }}
                  onKeyDown={handleKeyDown}
                />
              )}
            </motion.div>

            <motion.div
              layout={layoutMode}
              initial={isMorphEntry ? { opacity: 0, x: 4 } : false}
              animate={{ opacity: 1, x: 0 }}
              transition={isMorphEntry ? { ...layoutSpring, opacity: morphRevealTransition, x: morphRevealTransition } : layoutSpring}
              className="companion-capsule-actions"
              data-testid="companion-capsule-actions"
            >
              {voice?.availability?.visible && promptVoicePhase !== 'recording' && (
                <IconButton
                  size="md"
                  variant="ghost"
                  className="companion-capsule-icon-btn"
                  label="中文语音输入"
                  tooltip="语音输入"
                  data-testid="companion-voice-trigger"
                  icon={<Glyph name="Mic" size={20} />}
                  isDisabled={submitting || promptVoicePhase === 'summarizing'}
                  onClick={onToggleVoice}
                />
              )}
              <ChatSendButton
                size="md"
                className="companion-send-btn"
                data-testid="companion-composer-send"
                sendIcon={<Glyph name="ArrowUp" size={18} />}
                isDisabled={!canSubmit}
                onSend={() => { onSubmit?.(text); }}
              />
            </motion.div>
          </div>
        </div>
      </motion.div>
    </motion.div>
  );
}
