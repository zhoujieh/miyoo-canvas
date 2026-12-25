import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { ChatSendButton, IconButton, Text } from '../ui/controls';
import { Glyph } from '../ui/icons';
import { MiyooAvatar } from '../ui/miyoo-avatar';
import { VoicePill } from '../ui/voice-pill';
import {
  CAPSULE_COLLAPSE_HYSTERESIS_PX,
  CAPSULE_COLLAPSE_HYSTERESIS_RATIO,
  CAPSULE_MAX_HEIGHT,
  CAPSULE_SINGLE_LINE_HEIGHT,
  estimateCapsuleTextWidthPx,
  measureCapsuleTextareaHeight,
  renderCompanionActiveCapabilityChips,
  renderCompanionComposerBody,
  renderCompanionStyleDiffBar,
  resolveCapsuleMultilineState,
  shouldInitialComposerMultiline,
  useComposerMultiline,
} from '../ui/companion-composer';
import { MOTION_DURATION, MOTION_EASE, SHARED_LAYOUT_SPRING, motion } from '../ui/motion';
import { isImeComposingKeyEvent } from '../review/annotation-input';
import { AgentPickerPopover } from './agent-picker-popover';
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
export const CAPSULE_SINGLE_ROW_HEIGHT = 44;
export const SLASH_MENU_TOP_FLIP_THRESHOLD = 240;

export {
  CAPSULE_COLLAPSE_HYSTERESIS_PX,
  CAPSULE_COLLAPSE_HYSTERESIS_RATIO,
  CAPSULE_MAX_HEIGHT,
  CAPSULE_SINGLE_LINE_HEIGHT,
  estimateCapsuleTextWidthPx,
  measureCapsuleTextareaHeight,
  resolveCapsuleMultilineState,
  shouldInitialComposerMultiline,
};

const ICON_MORPH_SPRING = { type: 'spring', stiffness: 460, damping: 28, mass: 0.65 };
const BAR_REFLOW_SPRING = { type: 'spring', stiffness: 460, damping: 38, mass: 0.65 };
const HEIGHT_EASE_TRANSITION = { duration: 0.18, ease: MOTION_EASE.out };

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
 * 随行 AI 阶段 ② 368px 舒适胶囊输入框（与头像钉 Hover 原地形变胶囊统一）：
 * - 单行态：`[ (头像展开) + ] [ 单行输入框 ] [ (删除) 语音 发送 ]` 水平一行垂直居中；
 * - 多行态（含无 `\n` 长文本自动折行及首帧回填）：第一行输入框全宽独占，第二行操作栏独占一行（左 `+` 左下角，右操作组右下角）。
 */
export function CompanionCapsule({
  text = '',
  onChangeText,
  placeholder = '告诉 AI 怎么改，/ 选工具',
  submitting = false,
  canSubmit = false,
  pinContext = null,
  pinAvatarNode = null,
  styleSummary = null,
  styleDiffs = EMPTY,
  onUndoPendingStyles = null,
  onDeleteDraft = null,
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
  onInputFocusChange = null,
  onSelectSession = null,
  onConfirmLaunch = null,
  onExpandSession = null,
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
  const [slashPlacement, setSlashPlacement] = useState('top');
  const [frameHeight, setFrameHeight] = useState(null);
  const [heightAnimating, setHeightAnimating] = useState(false);
  const [dismissedMorphSeq, setDismissedMorphSeq] = useState(-1);

  const capsuleRef = useRef(null);
  const innerRef = useRef(null);
  const inputRef = useRef(null);
  const frameHeightRef = useRef(null);

  const hasVoiceTrigger = Boolean(voice?.availability?.visible && promptVoicePhase !== 'recording');
  const singleLineBudgetPx = Math.max(
    116,
    276
      - (onExpandSession ? 32 : 0)
      - (hasVoiceTrigger ? 32 : 0)
      - (onDeleteDraft ? 32 : 0),
  );

  const multiline = useComposerMultiline({
    inputRef,
    text,
    singleLineBudgetPx,
    singleLineHeight: CAPSULE_SINGLE_LINE_HEIGHT,
    maxHeight: CAPSULE_MAX_HEIGHT,
    resetKey: activeDraftId,
    onMultilineChange,
  });

  useEffect(() => {
    onMultilineChange?.(multiline);
  }, [multiline, onMultilineChange]);

  const hasActiveTags = selectedSkills.length > 0 || selectedMcps.length > 0;
  const visibleStyleDiffs = Array.isArray(styleDiffs) ? styleDiffs.slice(0, 2) : EMPTY;
  const totalStyleDiffCount = Array.isArray(styleDiffs) ? styleDiffs.length : 0;
  const hasStyleBar = Boolean(visibleStyleDiffs.length > 0 || styleSummary);
  const hasPinContext = Boolean(pinContext && !hasStyleBar);
  const hasContextBar = Boolean(hasPinContext || hasStyleBar || hasActiveTags);
  const isSingleRowSteady = !multiline && !hasContextBar;

  const showPillGhost = Boolean(morphFromPill && !reduced && morphSeq > dismissedMorphSeq);

  useLayoutEffect(() => {
    const el = inputRef.current;
    if (!el || !autoFocus || promptVoicePhase === 'recording') return;
    if (typeof document !== 'undefined' && document.activeElement !== el) {
      el.focus?.({ preventScroll: true });
    }
  }, [activeDraftId, autoFocus, promptVoicePhase]);

  useLayoutEffect(() => {
    const inner = innerRef.current;
    if (!inner || reduced) {
      frameHeightRef.current = null;
      setFrameHeight(null);
      setHeightAnimating(false);
      return undefined;
    }
    const syncFrame = () => {
      const nextH = Math.ceil(inner.offsetHeight || 0);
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
  }, [reduced, multiline, hasContextBar]);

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
        <Glyph name="Plus" size={18} />
      </motion.span>
    </span>
  );

  const leadingNodes = (
    <>
      {onExpandSession && (
        pinAvatarNode ? (
          <button
            type="button"
            className="companion-pin-avatar-trigger"
            data-testid="companion-pin-expand-chat"
            aria-label="查看完整对话"
            title="查看完整对话"
            onPointerDown={event => event.stopPropagation()}
            onClick={event => {
              event.stopPropagation();
              onExpandSession();
            }}
          >
            {pinAvatarNode}
          </button>
        ) : (
          <IconButton
            size="sm"
            variant="ghost"
            className="companion-capsule-icon-btn"
            label="查看完整对话"
            tooltip="查看完整对话"
            data-testid="companion-pin-expand-chat"
            icon={<Glyph name="MessagesSquare" size={16} />}
            onPointerDown={event => event.stopPropagation()}
            onClick={event => {
              event.stopPropagation();
              onExpandSession();
            }}
          />
        )
      )}
      <IconButton
        size="sm"
        variant="ghost"
        className="companion-agent-trigger companion-capsule-icon-btn"
        label="选择会话与模型"
        tooltip={agentButtonTooltip}
        data-testid="companion-agent-trigger"
        aria-haspopup="dialog"
        aria-expanded={agentPickerOpen}
        icon={triggerIconNode}
        onPointerDown={event => {
          event.stopPropagation();
        }}
        onClick={event => {
          event.stopPropagation();
          onAgentPickerOpenChange?.(!agentPickerOpen);
        }}
      />
    </>
  );

  const actionNodes = (
    <>
      {onDeleteDraft && (
        <IconButton
          size="sm"
          variant="ghost"
          className="companion-capsule-icon-btn companion-delete-draft-btn"
          label="删除草稿气泡"
          tooltip="删除草稿气泡"
          data-testid="companion-delete-draft"
          icon={<Glyph name="Trash2" size={16} />}
          isDisabled={submitting}
          onPointerDown={event => event.stopPropagation()}
          onClick={event => {
            event.stopPropagation();
            void onDeleteDraft();
          }}
        />
      )}
      {hasVoiceTrigger && (
        <IconButton
          size="sm"
          variant="ghost"
          className="companion-capsule-icon-btn"
          label="中文语音输入"
          tooltip="语音输入"
          data-testid="companion-voice-trigger"
          icon={<Glyph name="Mic" size={18} />}
          isDisabled={submitting || promptVoicePhase === 'summarizing'}
          onClick={onToggleVoice}
        />
      )}
      <ChatSendButton
        size="sm"
        className="companion-send-btn"
        data-testid="companion-composer-send"
        sendIcon={<Glyph name="ArrowUp" size={18} />}
        isDisabled={!canSubmit}
        onSend={() => { onSubmit?.(text); }}
      />
    </>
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
        <SlashCommandMenu
          anchorRef={capsuleRef}
          items={slashItems}
          activeIndex={activeIndex}
          selectedIds={selectedSlashIds}
          query={slashTrigger?.query ?? ''}
          placement={slashPlacement}
          onHoverIndex={setActiveIndex}
          onSelect={handleChooseSlashItem}
          onClose={() => setDismissedSig(slashSig)}
        />
      )}

      <AgentPickerPopover
        open={agentPickerOpen}
        anchorRef={capsuleRef}
        placement="above"
        alignment="start"
        testId="companion-agent-popover"
        popoverClassName="companion-agent-popover"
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

      <motion.div
        className="companion-capsule-frame"
        data-height-animating={heightAnimating ? 'true' : undefined}
        initial={false}
        animate={reduced ? undefined : (isSingleRowSteady && !heightAnimating ? { height: 'auto' } : (frameHeight ? { height: frameHeight } : undefined))}
        transition={reduced ? { duration: 0 } : HEIGHT_EASE_TRANSITION}
        onAnimationComplete={() => setHeightAnimating(false)}
      >
        <div ref={innerRef} className="companion-capsule-inner">
          {hasContextBar && (
            <div className="companion-capsule-context">
              {hasPinContext && (
                <button
                  type="button"
                  className="companion-pin-context-bar"
                  data-testid="companion-pin-context"
                  data-matrix-state={pinContext.state}
                  data-tone={pinContext.tone}
                  onClick={event => {
                    event.stopPropagation();
                    onExpandSession?.();
                  }}
                >
                  <span className="companion-pin-context-head">
                    <span className="companion-pin-context-badge" data-tone={pinContext.tone} data-testid="companion-pin-context-badge">
                      {pinContext.badge}
                    </span>
                    <span className="companion-pin-context-headline" data-testid="companion-pin-context-headline">
                      {pinContext.headline}
                    </span>
                    {onExpandSession && <Glyph name="ChevronRight" size={13} className="companion-pin-context-chevron" />}
                  </span>
                  {pinContext.subtext ? (
                    <span className="companion-pin-context-subtext" data-testid="companion-pin-context-subtext">
                      {pinContext.subtext}
                    </span>
                  ) : null}
                </button>
              )}
              {hasStyleBar && renderCompanionStyleDiffBar({
                styleDiffs,
                summaryText: styleSummary,
                disabled: submitting,
                onUndo: onUndoPendingStyles,
              })}
              {hasActiveTags && renderCompanionActiveCapabilityChips({
                testId: 'companion-active-chips',
                selectedSkills,
                selectedMcps,
                onRemoveSkill: onToggleSkill,
                onRemoveMcp: onToggleMcp,
              })}
            </div>
          )}

          {renderCompanionComposerBody({
            className: 'companion-capsule-body',
            testId: 'companion-capsule-body',
            actionsTestId: 'companion-capsule-actions',
            multiline,
            layoutMode,
            layoutSpring,
            isMorphEntry,
            morphRevealTransition,
            leading: leadingNodes,
            actions: actionNodes,
            children: promptVoicePhase === 'recording' ? (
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
                onFocus={() => onInputFocusChange?.(true)}
                onBlur={() => onInputFocusChange?.(false)}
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
            ),
          })}
        </div>
      </motion.div>
    </motion.div>
  );
}
