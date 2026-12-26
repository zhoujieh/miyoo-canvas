import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { ChatSendButton, IconButton, Text } from '../ui/controls';
import { CompanionInlineError } from './companion-inline-error';
import { Glyph } from '../ui/icons';
import { MiyooAvatar } from '../ui/miyoo-avatar';
import { VoiceInlineTextEditor } from '../ui/voice-inline-editor';
import { VoiceMicIcon, VoicePill } from '../ui/voice-pill';
import { shouldAutoPauseOnKeyDown } from '../review/voice-companion-model.mjs';
import {
  CAPSULE_COLLAPSE_HYSTERESIS_PX,
  CAPSULE_COLLAPSE_HYSTERESIS_RATIO,
  CAPSULE_MAX_HEIGHT,
  CAPSULE_SINGLE_LINE_HEIGHT,
  CompanionContextDrawer,
  estimateCapsuleTextWidthPx,
  measureCapsuleTextareaHeight,
  renderCompanionComposerBody,
  resolveCapsuleMultilineState,
  shouldInitialComposerMultiline,
  useComposerMultiline,
} from '../ui/companion-composer';
import { AnimatePresence, MOTION_DURATION, MOTION_EASE, SHARED_LAYOUT_SPRING, motion } from '../ui/motion';
import { isImeComposingKeyEvent } from '../review/annotation-input';
import { AgentPickerPopover } from './agent-picker-popover';
import { AgentTargetIcon } from './agent-status-pill';
import { SlashCommandMenu, useSlashCommandTrigger } from './slash-command-menu';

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
  styleSummary = null,
  styleDiffs = EMPTY,
  onUndoPendingStyles = null,
  onDeleteDraft = null,
  selectedSkills = EMPTY,
  selectedMcps = EMPTY,
  selectedSlashIds = EMPTY,
  skills = EMPTY,
  mcps = EMPTY,
  slashCandidates = null,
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
  hasPendingSubmit = false,
  selectedLaunchConfig = null,
  onAgentPickerViewChange = null,
  onAgentPickerOpenChange = null,
  onSelectionChange = null,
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
  submitError = '',
  submitErrorCode = null,
  onRetrySubmit = null,
  onClearSubmitError = null,
}) {
  const [internalPickerView, setInternalPickerView] = useState('sessions');
  const agentPickerView = agentPickerViewProp ?? internalPickerView;
  const setAgentPickerView = nextView => {
    setInternalPickerView(nextView);
    onAgentPickerViewChange?.(nextView);
  };
  const [frameHeight, setFrameHeight] = useState(null);
  const [heightAnimating, setHeightAnimating] = useState(false);
  const [dismissedMorphSeq, setDismissedMorphSeq] = useState(-1);

  const capsuleRef = useRef(null);
  const innerRef = useRef(null);
  const inputRef = useRef(null);
  const frameHeightRef = useRef(null);

  const isSessionFollowUp = Boolean(pinContext && onExpandSession);
  const isInlineVoice = Boolean(voice?.inlineVoiceEnabled);
  const isInlineListening = Boolean(isInlineVoice && promptVoicePhase === 'recording');
  const displayComposerText = isInlineListening && voice?.live?.hasDraft ? voice.live.combinedText : text;
  const hasVoiceTrigger = Boolean(voice?.availability?.visible && (isInlineVoice || promptVoicePhase !== 'recording'));
  const singleLineBudgetPx = Math.max(
    116,
    276
      - (hasVoiceTrigger ? 32 : 0)
      - (onDeleteDraft ? 32 : 0),
  );

  const multiline = useComposerMultiline({
    inputRef,
    text: displayComposerText,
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
  const hasStyleBar = Boolean(visibleStyleDiffs.length > 0 || styleSummary);
  const hasContextBar = Boolean(hasStyleBar || hasActiveTags);
  const isSingleRowSteady = !multiline && !hasContextBar;

  const showPillGhost = Boolean(morphFromPill && !reduced && morphSeq > dismissedMorphSeq);

  useLayoutEffect(() => {
    const el = inputRef.current;
    if (!el || !autoFocus || (promptVoicePhase === 'recording' && !isInlineVoice)) return;
    if (typeof document !== 'undefined' && document.activeElement !== el) {
      el.focus?.({ preventScroll: true });
    }
  }, [activeDraftId, autoFocus, promptVoicePhase, isInlineVoice]);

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

  const slash = useSlashCommandTrigger({
    text,
    skills,
    mcps,
    slashCandidates,
    inputRef,
    onChangeText,
    onSelectSlashItem,
    onOpenChange: onSlashOpenChange,
  });

  const handleKeyDown = event => {
    if (isImeComposingKeyEvent(event)) return;
    if (slash.handleKeyDown(event)) return;
    if (isInlineListening && shouldAutoPauseOnKeyDown(event)) {
      const el = event.currentTarget;
      voice?.pauseForManualEdit?.(el?.value ?? displayComposerText, el?.selectionStart ?? null);
    }
    if (event.key === 'Escape' && !event.shiftKey && !event.metaKey && !event.ctrlKey) {
      event.preventDefault();
      onDismiss?.();
      return;
    }
    if (event.key === 'Enter' && !event.shiftKey && !event.metaKey && !event.ctrlKey && !event.altKey) {
      event.preventDefault();
      if (canSubmit || isInlineListening) {
        onSubmit?.(displayComposerText);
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
  const linkedAgent = targetAgent && (targetAgent.agentId || targetAgent.brand || targetAgent.name || targetAgent.displayName)
    ? targetAgent
    : null;

  const layoutSpring = reduced
    ? { duration: MOTION_DURATION.reduced }
    : { layout: BAR_REFLOW_SPRING };
  const layoutMode = reduced || (!multiline && !heightAnimating) ? undefined : 'position';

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
        data-testid={linkedAgent ? 'companion-trigger-agent' : 'companion-trigger-plus'}
        initial={isMorphEntry ? { opacity: 0, scale: 0.32, rotate: -90 } : false}
        animate={{ opacity: 1, scale: 1, rotate: 0 }}
        transition={reduced ? { duration: 0 } : ICON_MORPH_SPRING}
      >
        {linkedAgent
          ? <AgentTargetIcon agent={linkedAgent} size={16} fallback={<Glyph name="Plus" size={18} />} />
          : <Glyph name="Plus" size={18} />}
      </motion.span>
    </span>
  );

  const leadingNodes = isSessionFollowUp ? (
    <IconButton
      size="sm"
      variant="ghost"
      className="companion-capsule-icon-btn"
      label="展开完整对话"
      data-testid="companion-pin-expand-chat"
      icon={<Glyph name="Maximize2" size={16} />}
      onPointerDown={event => event.stopPropagation()}
      onClick={event => {
        event.stopPropagation();
        onExpandSession();
      }}
    />
  ) : (
    <IconButton
      size="sm"
      variant="ghost"
      className="companion-agent-trigger companion-capsule-icon-btn"
      label={linkedAgent ? `当前会话：${linkedAgent.displayName || linkedAgent.name || linkedAgent.brandLabel || 'AI'}` : '选择会话与模型'}
      data-testid="companion-agent-trigger"
      aria-haspopup="dialog"
      aria-expanded={agentPickerOpen}
      icon={triggerIconNode}
      onPointerDown={event => {
        event.stopPropagation();
      }}
      onClick={event => {
        event.stopPropagation();
        if (event.detail > 0) event.currentTarget?.blur?.();
        onAgentPickerOpenChange?.(!agentPickerOpen);
      }}
    />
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
          label={isInlineListening ? '暂停语音输入' : '中文语音输入'}
          tooltip={isInlineListening ? '暂停语音输入（可随时改字续录）' : '语音输入'}
          data-testid="companion-voice-trigger"
          data-recording={isInlineListening ? 'true' : undefined}
          icon={<VoiceMicIcon active={isInlineListening} size={18} />}
          isDisabled={submitting || promptVoicePhase === 'summarizing'}
          onClick={onToggleVoice}
        />
      )}
      <ChatSendButton
        size="sm"
        className="companion-send-btn"
        data-testid="companion-composer-send"
        sendIcon={<Glyph name="ArrowUp" size={18} />}
        isDisabled={!canSubmit && !isInlineListening}
        onSend={() => { onSubmit?.(displayComposerText); }}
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
      onCompositionStart={() => {
        onComposingChange?.(true);
        if (isInlineListening) {
          const el = inputRef.current;
          voice?.pauseForManualEdit?.(el?.value ?? displayComposerText, el?.selectionStart ?? null);
        }
      }}
      onCompositionEnd={() => onComposingChange?.(false)}
    >
      <AnimatePresence>
        {slash.slashOpen && (
          <SlashCommandMenu
            key="slash-menu"
            ref={slash.menuRef}
            anchorRef={capsuleRef}
            inputRef={inputRef}
            items={slash.slashItems}
            selectedIds={selectedSlashIds}
            query={slash.query}
            resetKey={slash.slashSig}
            placement="top"
            onSelect={slash.handleChooseSlashItem}
            onClose={slash.closeSlashMenu}
          />
        )}
      </AnimatePresence>

      {!isSessionFollowUp && (
        <AgentPickerPopover
          open={agentPickerOpen}
          anchorRef={capsuleRef}
          triggerSelector='[data-testid="companion-agent-trigger"]'
          showSubmitButton={false}
          hasPendingSubmit={hasPendingSubmit}
          selectedLaunchConfig={selectedLaunchConfig}
          placement="above"
          alignment="start"
          matchAnchorWidth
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
          onSelectionChange={onSelectionChange}
          onSelectSession={agent => {
            onSelectSession?.(agent);
            onAgentPickerOpenChange?.(false);
          }}
          onConfirmLaunch={onConfirmLaunch ? async cfg => {
            const res = await onConfirmLaunch(cfg);
            if (res?.ok) onAgentPickerOpenChange?.(false);
            return res;
          } : null}
          onClose={reason => {
            onAgentPickerOpenChange?.(false, reason);
            if (reason === 'confirmed' && typeof requestAnimationFrame === 'function') {
              requestAnimationFrame(() => inputRef.current?.focus?.({ preventScroll: true }));
            }
          }}
        />
      )}

      <motion.div
        className="companion-capsule-frame"
        data-height-animating={heightAnimating ? 'true' : undefined}
        initial={false}
        animate={reduced ? undefined : (isSingleRowSteady && !heightAnimating ? { height: 'auto' } : (frameHeight ? { height: frameHeight } : undefined))}
        transition={reduced ? { duration: 0 } : HEIGHT_EASE_TRANSITION}
        onAnimationComplete={() => setHeightAnimating(false)}
      >
        <div ref={innerRef} className="companion-capsule-inner">
          <CompanionInlineError
            message={submitError}
            code={submitErrorCode}
            disabled={submitting}
            stopPointerDown
            onRetry={onRetrySubmit}
            onDismiss={onClearSubmitError}
          />
          {hasContextBar && (
            <div className="companion-capsule-drawer-wrap">
              <CompanionContextDrawer
                testId={hasStyleBar ? 'companion-style-summary' : 'companion-capsule-context-drawer'}
                className="csc-composer-drawer companion-capsule-drawer"
                styleDiffs={styleDiffs}
                styleSummary={styleSummary}
                selectedSkills={selectedSkills}
                selectedMcps={selectedMcps}
                disabled={submitting}
                defaultIsCollapsed={false}
                onUndoPendingStyles={onUndoPendingStyles}
                onRemoveSkill={onToggleSkill}
                onRemoveMcp={onToggleMcp}
                activeChipsTestId="companion-active-chips"
              />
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
            children: promptVoicePhase === 'recording' && !isInlineVoice ? (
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
            ) : isInlineVoice ? (
              <VoiceInlineTextEditor
                inputRef={inputRef}
                className="companion-capsule-input"
                testId="companion-capsule-input"
                rows={1}
                maxLength={4000}
                ariaLabel="告诉 MiYoo AI 想要做什么"
                placeholder={isInlineListening ? '正在听写…随时改字即暂停' : placeholder}
                disabled={submitting}
                value={text}
                finalText={voice?.live?.finalText ?? text}
                activeClause={voice?.live?.activeClause ?? ''}
                insertOffset={voice?.live?.insertOffset ?? null}
                listening={isInlineListening}
                onFocus={() => onInputFocusChange?.(true)}
                onBlur={event => onInputFocusChange?.(false, event)}
                onPointerDown={event => {
                  if (isInlineListening && String(displayComposerText).trim()) {
                    const el = event.currentTarget;
                    voice?.pauseForManualEdit?.(el?.value ?? displayComposerText, el?.selectionStart ?? null);
                  }
                }}
                onPaste={event => {
                  if (isInlineListening) {
                    const el = event.currentTarget;
                    voice?.pauseForManualEdit?.(el?.value ?? displayComposerText, el?.selectionStart ?? null);
                  }
                }}
                onCut={event => {
                  if (isInlineListening) {
                    const el = event.currentTarget;
                    voice?.pauseForManualEdit?.(el?.value ?? displayComposerText, el?.selectionStart ?? null);
                  }
                }}
                onChange={event => {
                  const nextVal = event.target.value;
                  const nextCaret = event.target.selectionStart ?? nextVal.length;
                  if (isInlineListening) voice?.pauseForManualEdit?.(nextVal, nextCaret);
                  else voice?.setInsertOffset?.(nextCaret);
                  onChangeText?.(nextVal);
                  slash.handleInputChange(nextVal, nextCaret);
                }}
                onSelect={event => {
                  if (!isInlineListening) voice?.setInsertOffset?.(event.currentTarget?.selectionStart ?? null);
                  slash.handleInputSelect(event);
                }}
                onKeyDown={handleKeyDown}
              />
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
                onBlur={event => onInputFocusChange?.(false, event)}
                onChange={event => {
                  const nextVal = event.target.value;
                  const nextCaret = event.target.selectionStart ?? nextVal.length;
                  onChangeText?.(nextVal);
                  slash.handleInputChange(nextVal, nextCaret);
                }}
                onSelect={slash.handleInputSelect}
                onKeyDown={handleKeyDown}
              />
            ),
          })}
        </div>
      </motion.div>
    </motion.div>
  );
}
