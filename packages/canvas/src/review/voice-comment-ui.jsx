import React, { useState, useSyncExternalStore } from 'react';
import { AgentAuroraGlow } from '../agents/agent-aurora-glow';
import { IconButton, Text } from '../ui/controls';
import { Glyph } from '../ui/icons';
import { AnimatePresence, MOTION_DURATION, MOTION_EASE, motion, useReducedMotion } from '../ui/motion';
import { VoiceAudioButton, VoicePill } from '../ui/voice-pill';
import { audioAttachmentsOf, audioMediaUrl } from './review-attachments';
import { resolveAuthorIdentity } from './review-author.mjs';
import { ReviewAvatar } from './review-author-popover';
import { PIN_SIZE } from './review-geometry.mjs';
import {
  INITIAL_BROWSER_STT_STATUS,
  browserSttStore,
  computeBrowserSttPercent,
} from './voice-browser-stt.mjs';
import { VOICE_MODEL_DOWNLOADING_MESSAGE } from './voice-comment-model.mjs';

const subscribeBrowserStt = listener => browserSttStore.subscribe(listener);
const getBrowserSttSnapshot = () => browserSttStore.getSnapshot();
const getServerBrowserSttSnapshot = () => INITIAL_BROWSER_STT_STATUS;

/**
 * 紧凑圆形下载进度指示器（替代模型下载中的重试按钮，与原图标按钮同体量）。
 * 采用 CSS conic-gradient + mask 绘制进度环，避免内联 SVG 违反 icon-source 静态审计。
 */
function VoiceModelProgressRing({ size = 20, percent = 0 }) {
  const reduced = Boolean(useReducedMotion());
  const clamped = Math.max(0, Math.min(100, Math.round(Number(percent) || 0)));
  const visualPercent = clamped > 0 ? clamped : 4;
  const label = `下载中 ${clamped}%`;

  return (
    <motion.span
      className="ui-voice-progress-ring"
      role="progressbar"
      aria-label="离线语音模型下载进度"
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={clamped}
      title={label}
      data-testid="voice-model-progress"
      initial={false}
      animate={{ '--voice-progress': `${visualPercent}%` }}
      transition={{ duration: reduced ? MOTION_DURATION.reduced : MOTION_DURATION.base, ease: MOTION_EASE.out }}
      style={{
        inlineSize: `${size}px`,
        blockSize: `${size}px`,
        '--voice-progress': `${visualPercent}%`,
      }}
    />
  );
}

/**
 * 评论/回复顶部操作区紧凑音频回听图标按钮列表。
 */
export function VoiceAudioList({ entry }) {
  const audios = audioAttachmentsOf(entry);
  if (!audios.length) return null;
  return (
    <span className="ui-voice-audio-actions" data-testid="voice-audio-list">
      {audios.map(audio => (
        <VoiceAudioButton
          key={audio.id}
          src={audioMediaUrl(audio.id)}
          durationMs={audio.durationMs}
          label="播放原声"
        />
      ))}
    </span>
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
        <span className="ui-voice-pin-aurora" data-testid="voice-pin-aurora" aria-hidden="true">
          <AgentAuroraGlow
            active
            variant="toolbar"
            width={28}
            height={28}
            borderRadius={14}
            roundness={1}
            thickness={0.14}
            scale={0.72}
          />
        </span>
      )}
      <span className="ui-voice-pin-avatar">
        <ReviewAvatar name={identity.name} avatar={identity.avatar} src={identity.src} size={PIN_SIZE - 4} />
      </span>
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
 * 回复输入条外圈 AI 光晕层（与 VoiceCardAuroraOverlay 同源，贴合回复胶囊圆角）。
 */
export function VoiceReplyAuroraOverlay({ active = false }) {
  if (!active) return null;
  return (
    <div className="ui-voice-reply-aurora" aria-hidden="true" data-testid="voice-reply-aurora">
      <AgentAuroraGlow active variant="board" roundness={1} thickness={0.1} scale={0.84} speed={1} />
    </div>
  );
}

/**
 * 停录后前端内存态乐观评论面板（100% 复用原有 canvas-inline-card 评论卡片结构与样式）：
 * - summarizing 态：外圈由 VoiceCardAuroraOverlay 挂载 AgentAuroraGlow，正文单行显示「AI 正在处理…」；
 * - waitingForModel 态：单行提示「正在下载离线语音模型…」，右侧渲染紧凑 SVG 圆形进度条（无重试按钮、无光晕）；
 * - error 态：极简轻文案 + 小巧重试按钮原地重试，关闭即释放音频内存。
 */
export function VoiceOptimisticCard({
  voiceState,
  authorProfile,
  onRetry,
  onDismiss,
}) {
  const reduced = Boolean(useReducedMotion());
  const browserSttStatus = useSyncExternalStore(subscribeBrowserStt, getBrowserSttSnapshot, getServerBrowserSttSnapshot);
  if (!voiceState || (voiceState.phase !== 'summarizing' && voiceState.phase !== 'error')) {
    return null;
  }
  const identity = resolveAuthorIdentity({ author: authorProfile?.name }, authorProfile);
  const isWaitingModel = Boolean(voiceState.waitingForModel);
  const isError = voiceState.phase === 'error' && !isWaitingModel;
  const downloadPercent = computeBrowserSttPercent(browserSttStatus);

  return (
    <section
      className="canvas-inline-card"
      role="dialog"
      aria-modal="false"
      aria-label={isWaitingModel ? '正在下载离线语音模型' : isError ? '语音提炼失败' : 'AI 正在提炼语音评论'}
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
          {isWaitingModel ? (
            <motion.div
              key="waiting-model"
              className="ui-voice-error-row"
              data-testid="voice-optimistic-downloading"
              initial={reduced ? false : { opacity: 0, y: 2 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0 }}
              transition={{ duration: reduced ? MOTION_DURATION.reduced : MOTION_DURATION.fast }}
            >
              <Text type="caption" color="secondary" className="ui-voice-processing-text">
                {voiceState.error || VOICE_MODEL_DOWNLOADING_MESSAGE}
              </Text>
              <VoiceModelProgressRing size={20} percent={downloadPercent} />
            </motion.div>
          ) : isError ? (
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
    <div className="canvas-inline-composer" data-voice-recording="true" data-testid="inline-voice-composer" onClick={e => e.stopPropagation()}>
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
 * 回复输入条的语音录音 / 提炼 / 模型下载 / 重试态视图。
 */
export function VoiceReplyBar({ voice }) {
  const browserSttStatus = useSyncExternalStore(subscribeBrowserStt, getBrowserSttSnapshot, getServerBrowserSttSnapshot);
  if (voice.state.phase === 'recording') {
    return (
      <div className="canvas-inline-reply-bar" data-voice-recording="true">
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
  const isWaitingModel = Boolean(voice.state.waitingForModel);
  const isError = voice.state.phase === 'error' && !isWaitingModel;
  const isSummarizing = voice.state.phase === 'summarizing' && !isWaitingModel && !isError;
  const downloadPercent = computeBrowserSttPercent(browserSttStatus);
  const text = isWaitingModel
    ? (voice.state.error || VOICE_MODEL_DOWNLOADING_MESSAGE)
    : isError
      ? (voice.state.error || '提炼失败，请重试')
      : 'AI 正在处理…';

  return (
    <div className="ui-voice-reply-wrap" data-aurora-active={isSummarizing ? 'true' : undefined}>
      <VoiceReplyAuroraOverlay active={isSummarizing} />
      <div className="canvas-inline-reply-bar">
        <div className="ui-voice-error-row" style={{ flex: 1 }}>
          <Text type="caption" color="secondary" className={isError ? undefined : 'ui-voice-processing-text'}>
            {text}
          </Text>
          {isWaitingModel && (
            <div className="ui-voice-pill-actions">
              <VoiceModelProgressRing size={20} percent={downloadPercent} />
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
    </div>
  );
}
