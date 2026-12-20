import React, { useEffect, useRef, useState } from 'react';
import { Glyph } from './icons';
import { MOTION_DURATION, MOTION_EASE, motion, useReducedMotion } from './motion';
import './voice-pill.css';

const BAR_COUNT = 10;
const SWIPE_CANCEL_THRESHOLD = 36;
const DEFAULT_LEVELS = Object.freeze(new Array(BAR_COUNT).fill(0.18));

export function formatVoiceClock(ms) {
  const safe = Number.isFinite(ms) && ms > 0 ? Math.floor(ms / 1000) : 0;
  const mins = Math.floor(safe / 60);
  const secs = safe % 60;
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

/**
 * 28px 录音胶囊（参考 React Bits VoicePill）：
 * - 实时声波条 + 计时 + 停止块 + 左滑/点取消；
 * - 动效统一经 ui/motion 驱动，颜色全部绑定主题令牌。
 */
export function VoicePill({
  elapsedMs = 0,
  levels = DEFAULT_LEVELS,
  warned = false,
  confirmCancel = false,
  onStop,
  onCancel,
  onConfirmCancel,
  onKeepRecording,
  onCollapse,
  className = '',
  testId = 'voice-pill',
}) {
  const reduced = Boolean(useReducedMotion());
  const dragStartX = useRef(null);
  const [dragOffset, setDragOffset] = useState(0);
  const normalizedLevels = Array.isArray(levels) && levels.length >= BAR_COUNT
    ? levels.slice(0, BAR_COUNT)
    : DEFAULT_LEVELS;

  function handlePointerDown(event) {
    if (confirmCancel || event.button !== 0 || event.target.closest('button')) return;
    dragStartX.current = event.clientX;
    event.currentTarget.setPointerCapture?.(event.pointerId);
  }

  function handlePointerMove(event) {
    if (dragStartX.current === null) return;
    const dx = Math.min(0, Math.max(-56, event.clientX - dragStartX.current));
    setDragOffset(dx);
  }

  function handlePointerUp(event) {
    if (dragStartX.current === null) return;
    const dx = event.clientX - dragStartX.current;
    dragStartX.current = null;
    setDragOffset(0);
    if (dx <= -SWIPE_CANCEL_THRESHOLD) {
      onCancel?.();
    }
  }

  const classes = ['ui-voice-pill', className].filter(Boolean).join(' ');

  return (
    <motion.div
      className={classes}
      data-testid={testId}
      data-warned={warned ? 'true' : undefined}
      role="group"
      aria-label="正在录音"
      initial={reduced ? false : { opacity: 1, scaleX: 0.82 }}
      animate={{ opacity: 1, scaleX: 1, x: reduced ? 0 : dragOffset }}
      exit={reduced ? { opacity: 0 } : { opacity: 0, scaleX: 0.9 }}
      transition={{ duration: reduced ? MOTION_DURATION.reduced : MOTION_DURATION.base, ease: MOTION_EASE.out }}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={handlePointerUp}
      onPointerCancel={() => { dragStartX.current = null; setDragOffset(0); }}>
      {confirmCancel ? (
        <div className="ui-voice-pill-confirm" data-testid="voice-pill-confirm-cancel">
          <span>放弃录音？</span>
          <div className="ui-voice-pill-confirm-actions">
            <button type="button" className="ui-voice-pill-text-btn" onClick={() => onKeepRecording?.()}>
              继续
            </button>
            <button type="button" className="ui-voice-pill-text-btn" data-destructive="true" onClick={() => onConfirmCancel?.()}>
              放弃
            </button>
          </div>
        </div>
      ) : (
        <>
          <motion.span
            className="ui-voice-pill-dot"
            aria-hidden="true"
            animate={reduced ? { opacity: 1 } : { opacity: [1, 0.35, 1] }}
            transition={reduced ? undefined : { duration: 1.2, repeat: Infinity, ease: 'easeInOut' }}
          />
          <div className="ui-voice-pill-bars" aria-hidden="true">
            {normalizedLevels.map((level, index) => {
              const clamped = Math.max(0.18, Math.min(1, Number(level) || 0.18));
              return (
                <motion.span
                  key={index}
                  className="ui-voice-pill-bar"
                  animate={{ scaleY: reduced ? 0.55 : clamped }}
                  transition={{ duration: reduced ? 0 : 0.08, ease: 'linear' }}
                />
              );
            })}
          </div>
          <span className="ui-voice-pill-timer" data-testid="voice-pill-timer">
            {formatVoiceClock(elapsedMs)}
          </span>
          <div className="ui-voice-pill-actions">
            {onCollapse && (
              <button
                type="button"
                className="ui-voice-pill-btn"
                aria-label="收起为头像继续录音"
                title="收起为头像继续录音（Esc）"
                onClick={() => onCollapse()}
              >
                <Glyph name="Minus" size={12} />
              </button>
            )}
            <button
              type="button"
              className="ui-voice-pill-btn"
              aria-label="取消录音"
              title="取消录音（可左滑）"
              data-testid="voice-pill-cancel"
              onClick={() => onCancel?.()}
            >
              <Glyph name="X" size={12} />
            </button>
            <button
              type="button"
              className="ui-voice-pill-btn"
              data-kind="stop"
              aria-label="停止录音并提炼"
              title="停止录音并提炼"
              data-testid="voice-pill-stop"
              onClick={() => onStop?.()}
            >
              <Glyph name="Square" size={10} />
            </button>
          </div>
        </>
      )}
    </motion.div>
  );
}

/**
 * 评论面板内 26px 级克制内联音频播放控件（支持元数据 durationMs 兜底 Chrome WebM Infinity 时长）。
 */
export function VoiceAudioPlayer({ src, durationMs = null, label = '回听语音' }) {
  const audioRef = useRef(null);
  const [playing, setPlaying] = useState(false);
  const [currentMs, setCurrentMs] = useState(0);
  const [resolvedDurationMs, setResolvedDurationMs] = useState(
    Number.isFinite(durationMs) && durationMs > 0 ? durationMs : 0,
  );

  useEffect(() => {
    setPlaying(false);
    setCurrentMs(0);
    setResolvedDurationMs(Number.isFinite(durationMs) && durationMs > 0 ? durationMs : 0);
  }, [src, durationMs]);

  function togglePlay(event) {
    event?.stopPropagation?.();
    const audio = audioRef.current;
    if (!audio) return;
    if (playing) {
      audio.pause();
    } else {
      void audio.play().catch(() => setPlaying(false));
    }
  }

  function handleSeek(event) {
    event.stopPropagation();
    const audio = audioRef.current;
    if (!audio || resolvedDurationMs <= 0) return;
    const rect = event.currentTarget.getBoundingClientRect();
    if (rect.width <= 0) return;
    const ratio = Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width));
    audio.currentTime = (ratio * resolvedDurationMs) / 1000;
    setCurrentMs(ratio * resolvedDurationMs);
  }

  const progress = resolvedDurationMs > 0 ? Math.min(100, (currentMs / resolvedDurationMs) * 100) : 0;

  return (
    <div className="ui-voice-player" data-testid="voice-audio-player" onClick={e => e.stopPropagation()}>
      <audio
        ref={audioRef}
        src={src}
        preload="metadata"
        onPlay={() => setPlaying(true)}
        onPause={() => setPlaying(false)}
        onEnded={() => { setPlaying(false); setCurrentMs(0); }}
        onLoadedMetadata={e => {
          const dur = e.currentTarget.duration;
          if (Number.isFinite(dur) && dur > 0) {
            setResolvedDurationMs(Math.round(dur * 1000));
          }
        }}
        onTimeUpdate={e => {
          const t = e.currentTarget.currentTime;
          if (Number.isFinite(t)) setCurrentMs(Math.round(t * 1000));
        }}
      />
      <button
        type="button"
        className="ui-voice-player-play"
        aria-label={playing ? '暂停语音' : label}
        onClick={togglePlay}
      >
        <Glyph name={playing ? 'Pause' : 'Play'} size={11} />
      </button>
      <div className="ui-voice-player-track" role="presentation" onClick={handleSeek}>
        <div className="ui-voice-player-fill" style={{ width: `${progress}%` }} />
      </div>
      <span className="ui-voice-player-time">
        {playing || currentMs > 0 ? formatVoiceClock(currentMs) : formatVoiceClock(resolvedDurationMs)}
      </span>
    </div>
  );
}

/**
 * 切去其他场景时的顶角极克制迷你呼吸入口：点击一键跳回原录音落点并展开。
 */
export function VoiceRecordingBeacon({ elapsedMs = 0, onJumpBack }) {
  const reduced = Boolean(useReducedMotion());
  return (
    <motion.button
      type="button"
      className="ui-voice-beacon"
      data-testid="voice-recording-beacon"
      aria-label="返回正在进行的语音评论"
      initial={reduced ? false : { opacity: 1, y: -4 }}
      animate={{ opacity: 1, y: 0 }}
      exit={{ opacity: 0, y: -4 }}
      transition={{ duration: reduced ? MOTION_DURATION.reduced : MOTION_DURATION.base, ease: MOTION_EASE.out }}
      onClick={() => onJumpBack?.()}
    >
      <motion.span
        className="ui-voice-pill-dot"
        aria-hidden="true"
        animate={reduced ? { opacity: 1 } : { opacity: [1, 0.3, 1] }}
        transition={reduced ? undefined : { duration: 1.2, repeat: Infinity, ease: 'easeInOut' }}
      />
      <Glyph name="Mic" size={12} />
      <span className="ui-voice-pill-timer">{formatVoiceClock(elapsedMs)}</span>
    </motion.button>
  );
}
