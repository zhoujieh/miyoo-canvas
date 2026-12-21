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
 * 语音评论落点头像：
 * - recording 态显示「正在录音」呼吸环，点击随时重新展开胶囊；
 * - summarizing / error 态保持与普通评论完全一致的选中头像 pin（无呼吸环、不消失）。
 */
export function VoiceRecordingPin({ point, authorProfile, phase = 'recording', expanded, onExpand }) {
  const reduced = Boolean(useReducedMotion());
  if (!point) return null;
  const identity = resolveAuthorIdentity({ author: authorProfile?.name }, authorProfile);
  const isRecording = phase === 'recording';

  return (
    <button
      type="button"
      className="canvas-screen-pin canvas-screen-pin-avatar"
      data-testid="voice-recording-pin"
      data-selected={isRecording ? (expanded ? 'true' : undefined) : 'true'}
      aria-label={isRecording ? '正在录音，点击展开操作' : '语音评论落点'}
      style={{ left: point.x + 'px', top: point.y + 'px' }}
      onClick={event => {
        event.stopPropagation();
        if (isRecording) onExpand?.();
      }}
    >
      {isRecording && (
        <motion.span
          className="ui-voice-pin-ring"
          aria-hidden="true"
          animate={reduced ? { opacity: 0.85 } : { opacity: [0.9, 0.25, 0.9], scale: [1, 1.18, 1] }}
          transition={reduced ? undefined : { duration: 1.4, repeat: Infinity, ease: 'easeInOut' }}
        />
      )}
      <ReviewAvatar name={identity.name} avatar={identity.avatar} src={identity.src} size={PIN_SIZE - 4} />
    </button>
  );
}

/**
 * 卡片外圈 AI 光晕层（与画布 .agent-board-aurora 100% 同款定位与回退，挂在卡片外层避免被裁切）。
 */
export function VoiceCardAuroraOverlay({ active = false }) {
  if (!active) return null;
  return (
    <div className="ui-voice-card-aurora" aria-hidden="true" data-testid="voice-card-aurora">
      <AgentAuroraGlow active variant="board" borderRadius={12} thickness={0.1} scale={0.78} speed={1} />
    </div>
  );
}

/**
 * 停录后前端内存态乐观评论面板（100% 复用原有 canvas-inline-card 评论卡片结构与样式）：
 * - summarizing 态：外圈由 VoiceCardAuroraOverlay 挂载 AgentAuroraGlow，正文单行显示「AI 正在处理…」；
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
              data-testid="voice-optimistic-summarizing"
              initial={reduced ? false : { opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              transition={{ duration: reduced ? MOTION_DURATION.reduced : MOTION_DURATION.base, ease: MOTION_EASE.out }}
            >
              <Text type="body" color="secondary" className="canvas-annotation-message ui-voice-processing-text">
                AI 正在处理…
              </Text>
            </motion.div>
          )}
        </AnimatePresence>
      </div>
    </section>
  );
}

/**
 * 新建评论时的语音胶囊容器（紧邻落点 VoiceRecordingPin 展开，不重复渲染头像）。
 */
export function VoiceComposerCapsule({ voice }) {
  return (
    <div className="canvas-inline-composer" data-testid="inline-voice-composer" onClick={e => e.stopPropagation()}>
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
        <Text type="caption" color="secondary" className={isError ? undefined : 'ui-voice-processing-text'}>
          {isError ? (voice.state.error || '提炼失败，请重试') : 'AI 正在处理…'}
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
