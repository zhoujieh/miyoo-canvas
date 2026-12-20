import React, { useState } from 'react';
import { AgentAuroraGlow } from '../agents/agent-aurora-glow';
import { IconButton, Text } from '../ui/controls';
import { Glyph } from '../ui/icons';
import { AnimatePresence, MOTION_DURATION, MOTION_EASE, motion, useReducedMotion } from '../ui/motion';
import { VoiceAudioPlayer, VoicePill } from '../ui/voice-pill';
import { audioAttachmentsOf, audioMediaUrl } from './review-attachments';
import { resolveAuthorIdentity } from './review-author.mjs';
import { ReviewAvatar } from './review-author-popover';
import { PIN_SIZE } from './review-geometry.mjs';

/**
 * 评论/回复内 26px 级内联音频回听列表。
 */
export function VoiceAudioList({ entry }) {
  const audios = audioAttachmentsOf(entry);
  if (!audios.length) return null;
  return (
    <div className="ui-voice-audio-list">
      {audios.map(audio => (
        <VoiceAudioPlayer
          key={audio.id}
          src={audioMediaUrl(audio.id)}
          durationMs={audio.durationMs}
          label={audio.name || '回听语音'}
        />
      ))}
    </div>
  );
}

/**
 * 评论/回复内原始逐字稿折叠区（默认收起，不展开时不增加视觉噪音）。
 */
export function VoiceTranscriptDisclosure({ transcript }) {
  const [open, setOpen] = useState(false);
  const reduced = Boolean(useReducedMotion());
  const text = typeof transcript === 'string' ? transcript.trim() : '';
  if (!text) return null;

  return (
    <div className="ui-voice-transcript" data-testid="voice-transcript-disclosure" onClick={e => e.stopPropagation()}>
      <button
        type="button"
        className="ui-voice-transcript-toggle"
        aria-expanded={open}
        onClick={() => setOpen(prev => !prev)}
      >
        <Glyph name={open ? 'ChevronDown' : 'ChevronRight'} size={12} />
        <span>原始逐字稿</span>
      </button>
      <AnimatePresence initial={false}>
        {open && (
          <motion.p
            className="ui-voice-transcript-body"
            data-testid="voice-transcript-body"
            initial={reduced ? false : { opacity: 0, height: 0 }}
            animate={{ opacity: 1, height: 'auto' }}
            exit={reduced ? { opacity: 0 } : { opacity: 0, height: 0 }}
            transition={{ duration: reduced ? MOTION_DURATION.reduced : MOTION_DURATION.base, ease: MOTION_EASE.inOut }}
          >
            {text}
          </motion.p>
        )}
      </AnimatePresence>
    </div>
  );
}

/**
 * 录音态落点头像（显示「正在录音」呼吸状态，点击随时重新展开胶囊）。
 */
export function VoiceRecordingPin({ point, authorProfile, expanded, onExpand }) {
  const reduced = Boolean(useReducedMotion());
  if (!point) return null;
  const identity = resolveAuthorIdentity({ author: authorProfile?.name }, authorProfile);

  return (
    <button
      type="button"
      className="canvas-screen-pin canvas-screen-pin-avatar"
      data-testid="voice-recording-pin"
      data-selected={expanded ? 'true' : undefined}
      aria-label="正在录音，点击展开操作"
      style={{ left: point.x + 'px', top: point.y + 'px' }}
      onClick={event => {
        event.stopPropagation();
        onExpand?.();
      }}
    >
      <motion.span
        className="ui-voice-pin-ring"
        aria-hidden="true"
        animate={reduced ? { opacity: 0.85 } : { opacity: [0.9, 0.25, 0.9], scale: [1, 1.18, 1] }}
        transition={reduced ? undefined : { duration: 1.4, repeat: Infinity, ease: 'easeInOut' }}
      />
      <ReviewAvatar name={identity.name} avatar={identity.avatar} src={identity.src} size={PIN_SIZE - 4} />
    </button>
  );
}

/**
 * 停录后前端内存态乐观评论面板（严禁提前落盘）：
 * - summarizing 态：正文区挂载 AgentAuroraGlow AI 光效标识「AI 正在处理」；
 * - error 态：极简轻文案 + 小巧重试按钮原地重试，关闭即释放音频内存。
 */
export function VoiceOptimisticCard({
  voiceState,
  authorProfile,
  onRetry,
  onDismiss,
}) {
  const reduced = Boolean(useReducedMotion());
  if (!voiceState || (voiceState.phase !== 'summarizing' && voiceState.phase !== 'error')) {
    return null;
  }
  const identity = resolveAuthorIdentity({ author: authorProfile?.name }, authorProfile);
  const isError = voiceState.phase === 'error';

  return (
    <section
      className="canvas-inline-card"
      role="dialog"
      aria-modal="false"
      aria-label={isError ? '语音提炼失败' : 'AI 正在提炼语音评论'}
      data-testid="voice-optimistic-card"
      onClick={event => event.stopPropagation()}
    >
      <header className="canvas-inline-card-header">
        <ReviewAvatar name={identity.name} avatar={identity.avatar} src={identity.src} size={28} />
        <div className="canvas-inline-card-meta">
          <Text size="sm" weight="semibold">{identity.name}</Text>
          <Text type="caption" color="secondary">刚刚</Text>
        </div>
        <IconButton size="sm" variant="ghost" label="关闭" icon={<Glyph name="X" />} onClick={onDismiss} />
      </header>

      <div className="canvas-inline-card-body">
        <AnimatePresence mode="wait" initial={false}>
          {isError ? (
            <motion.div
              key="error"
              className="ui-voice-error-row"
              data-testid="voice-optimistic-error"
              initial={reduced ? false : { opacity: 0, y: 2 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0 }}
              transition={{ duration: reduced ? MOTION_DURATION.reduced : MOTION_DURATION.fast }}
            >
              <Text type="caption" color="secondary">{voiceState.error || '提炼失败，请重试'}</Text>
              <IconButton
                size="sm"
                variant="ghost"
                label="重试提炼"
                tooltip="重试"
                data-testid="voice-retry-button"
                icon={<Glyph name="RotateCcw" size={14} />}
                onClick={onRetry}
              />
            </motion.div>
          ) : (
            <motion.div
              key="summarizing"
              className="ui-voice-ai-stage"
              data-testid="voice-optimistic-summarizing"
              initial={reduced ? false : { opacity: 1, scale: 0.98 }}
              animate={{ opacity: 1, scale: 1 }}
              exit={{ opacity: 0 }}
              transition={{ duration: reduced ? MOTION_DURATION.reduced : MOTION_DURATION.base, ease: MOTION_EASE.out }}
            >
              <AgentAuroraGlow active variant="element" borderRadius={8} thickness={0.12} speed={1.1} />
              <span className="ui-voice-ai-stage-label">
                <Glyph name="Sparkles" size={13} />
                <span>AI 正在处理</span>
              </span>
            </motion.div>
          )}
        </AnimatePresence>
      </div>
    </section>
  );
}

/**
 * 新建评论时的语音胶囊容器（头像自然展开为 VoicePill）。
 */
export function VoiceComposerCapsule({ voice, authorProfile }) {
  return (
    <div className="canvas-inline-composer" data-testid="inline-voice-composer" onClick={e => e.stopPropagation()}>
      <ReviewAvatar name={authorProfile?.name} avatar={authorProfile?.avatar} size={28} />
      <VoicePill
        elapsedMs={voice.state.elapsedMs}
        levels={voice.levels}
        warned={voice.state.warned}
        confirmCancel={voice.state.confirmCancel}
        onStop={voice.stopAndSummarize}
        onCancel={voice.requestCancel}
        onConfirmCancel={voice.confirmCancel}
        onKeepRecording={voice.keepRecording}
        onCollapse={voice.collapse}
      />
    </div>
  );
}

/**
 * 回复输入条的语音录音 / 提炼 / 重试态视图。
 */
export function VoiceReplyBar({ voice, authorProfile }) {
  if (voice.state.phase === 'recording') {
    return (
      <div className="canvas-inline-reply-bar">
        <ReviewAvatar name={authorProfile?.name} avatar={authorProfile?.avatar} size={28} />
        <VoicePill
          elapsedMs={voice.state.elapsedMs}
          levels={voice.levels}
          warned={voice.state.warned}
          confirmCancel={voice.state.confirmCancel}
          onStop={voice.stopAndSummarize}
          onCancel={voice.requestCancel}
          onConfirmCancel={voice.confirmCancel}
          onKeepRecording={voice.keepRecording}
        />
      </div>
    );
  }
  const isError = voice.state.phase === 'error';
  return (
    <div className="canvas-inline-reply-bar">
      <ReviewAvatar name={authorProfile?.name} avatar={authorProfile?.avatar} size={28} />
      <div className="ui-voice-error-row" style={{ flex: 1 }}>
        <Text type="caption" color="secondary">
          {isError ? (voice.state.error || '提炼失败，请重试') : 'AI 正在处理'}
        </Text>
        {isError && (
          <div className="ui-voice-pill-actions">
            <IconButton
              size="sm"
              variant="ghost"
              label="重试提炼"
              tooltip="重试"
              data-testid="voice-reply-retry"
              icon={<Glyph name="RotateCcw" size={14} />}
              onClick={voice.retry}
            />
            <IconButton
              size="sm"
              variant="ghost"
              label="关闭"
              tooltip="关闭"
              data-testid="voice-reply-dismiss"
              icon={<Glyph name="X" size={14} />}
              onClick={voice.dismiss}
            />
          </div>
        )}
      </div>
    </div>
  );
}
