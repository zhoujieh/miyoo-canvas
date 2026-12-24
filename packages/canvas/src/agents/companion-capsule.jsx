import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { ChatSendButton, IconButton, Popover, Text } from '../ui/controls';
import { Glyph } from '../ui/icons';
import { VoicePill } from '../ui/voice-pill';
import { MOTION_DURATION, MOTION_EASE, SHARED_LAYOUT_SPRING, motion } from '../ui/motion';
import { isImeComposingKeyEvent } from '../review/annotation-input';
import { AgentPickerPanel } from './agent-picker-popover';
import { AgentTargetIcon } from './agent-status-pill';
import { SlashCommandMenu, handleSlashKeyDown } from './slash-command-menu';
import {
  SLASH_ITEM_KINDS,
  applySlashSelection,
  clampActiveIndex,
  filterSlashItems,
  parseSlashTrigger,
} from './slash-command-model.mjs';

const EMPTY = Object.freeze([]);
export const CAPSULE_SINGLE_LINE_HEIGHT = 24;
export const CAPSULE_MAX_HEIGHT = 140;
export const SLASH_MENU_TOP_FLIP_THRESHOLD = 240;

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
 * 测量单行极简胶囊 textarea 高度：
 * - 空文本 `!text` 时直接锁定单行高度 `CAPSULE_SINGLE_LINE_HEIGHT`，绝不读取 `scrollHeight`（防止 40px 展开首帧误撑高到 140px）；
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
 * 随行 AI 阶段 ② 单行极简胶囊输入框：
 * - 初始单行高度 ~44px（左：复用 AgentPickerPanel 会话/模型选择器；中：单行自动撑高输入框；右：语音 + 发送）；
 * - 输入多行或换行时随内容自然撑高，输入 `/` 呼出 `SlashCommandMenu` 选择 Skill / MCP；
 * - 唯一提交动作：回车或点发送直发本场景热会话（彻底无「仅评论 / 直接发」二选一分叉）。
 */
export function CompanionCapsule({
  text = '',
  onChangeText,
  placeholder = '告诉 AI 怎么改，输入 / 选工具…',
  submitting = false,
  canSubmit = false,
  styleSummary = null,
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
  agentPickerOpen = false,
  agentPickerView: agentPickerViewProp = null,
  onAgentPickerViewChange = null,
  onAgentPickerOpenChange = null,
  onSlashOpenChange = null,
  onMultilineChange = null,
  onComposingChange = null,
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
  const [multiline, setMultiline] = useState(() => typeof text === 'string' && text.includes('\n'));
  const [slashPlacement, setSlashPlacement] = useState('top');

  const capsuleRef = useRef(null);
  const inputRef = useRef(null);
  const openAtDownRef = useRef(false);
  const wrapThresholdLenRef = useRef(0);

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
      const { multiline: measuredMulti } = measureCapsuleTextareaHeight(el, text);
      const hasNewline = typeof text === 'string' && text.includes('\n');
      setMultiline(prev => {
        let nextMulti = measuredMulti;
        if (!text) {
          wrapThresholdLenRef.current = 0;
          nextMulti = false;
        } else if (hasNewline) {
          wrapThresholdLenRef.current = 0;
          nextMulti = true;
        } else if (!prev && measuredMulti) {
          wrapThresholdLenRef.current = text.length;
          nextMulti = true;
        } else if (prev && !measuredMulti && wrapThresholdLenRef.current > 0 && text.length >= Math.max(1, wrapThresholdLenRef.current - 3)) {
          nextMulti = true;
        } else if (!measuredMulti) {
          wrapThresholdLenRef.current = 0;
        }
        if (prev === nextMulti) return prev;
        onMultilineChange?.(nextMulti);
        return nextMulti;
      });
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
  }, [text, onMultilineChange]);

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
  const hasContextBar = Boolean(styleSummary || hasActiveTags);
  const contentFadeTransition = reduced
    ? { duration: MOTION_DURATION.reduced }
    : sharedLayout
      ? { opacity: { delay: 0.05, duration: 0.14, ease: MOTION_EASE.out }, layout: SHARED_LAYOUT_SPRING }
      : { duration: MOTION_DURATION.fast, ease: MOTION_EASE.out };
  const agentButtonTooltip = targetAgent
    ? `当前会话：${targetAgent.displayName || targetAgent.name || targetAgent.brandLabel || 'AI'}`
    : '选择会话与模型';

  const layoutSpring = reduced
    ? { duration: MOTION_DURATION.reduced }
    : { layout: SHARED_LAYOUT_SPRING };
  const layoutMode = reduced ? undefined : 'position';

  return (
    <motion.div
      ref={capsuleRef}
      layout={sharedLayout && !reduced ? 'position' : undefined}
      className="companion-capsule"
      data-testid="companion-entry-composer"
      data-multiline={multiline ? 'true' : undefined}
      initial={reduced ? false : { opacity: 0 }}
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

      {hasContextBar && (
        <div className="companion-capsule-context">
          {styleSummary && (
            <div className="companion-style-summary-bar" data-testid="companion-style-summary">
              <Glyph name="SlidersHorizontal" size={12} />
              <span>{styleSummary}</span>
              <Text type="caption" color="tertiary">回车直发</Text>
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
              {onExpandSession && (
                <div className="companion-agent-popover-footer">
                  <button
                    type="button"
                    className="companion-agent-expand-btn"
                    data-testid="companion-expand-session"
                    onClick={() => {
                      onAgentPickerOpenChange?.(false);
                      onExpandSession();
                    }}
                  >
                    <Glyph name="MessagesSquare" size={13} />
                    <span>展开本场景完整会话</span>
                  </button>
                </div>
              )}
            </div>
          }
        >
          {triggerProps => (
            <IconButton
              {...triggerProps}
              size="sm"
              variant="ghost"
              className="companion-agent-trigger"
              label="选择会话与模型"
              tooltip={agentButtonTooltip}
              data-testid="companion-agent-trigger"
              aria-expanded={agentPickerOpen}
              icon={<AgentTargetIcon agent={targetAgent} size={15} fallback={<Glyph name="MessagesSquare" size={15} />} />}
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
          layout={layoutMode}
          transition={layoutSpring}
          className="companion-capsule-field"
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
          transition={layoutSpring}
          className="companion-capsule-actions"
          data-testid="companion-capsule-actions"
        >
          {voice?.availability?.visible && promptVoicePhase !== 'recording' && (
            <IconButton
              size="sm"
              variant="ghost"
              label="中文语音输入"
              tooltip="语音输入"
              data-testid="companion-voice-trigger"
              icon={<Glyph name="Mic" size={15} />}
              isDisabled={submitting || promptVoicePhase === 'summarizing'}
              onClick={onToggleVoice}
            />
          )}
          <ChatSendButton
            size="sm"
            data-testid="companion-composer-send"
            isDisabled={!canSubmit}
            onSend={() => { onSubmit?.(text); }}
          />
        </motion.div>
      </div>
    </motion.div>
  );
}
