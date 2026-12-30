// @ts-check
import React, { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { IconButton } from './controls';
import { Glyph } from './icons';
import { AnimatePresence, MOTION_DURATION, MOTION_EASE, motion, useReducedMotion } from './motion';
import { VOICE_BAR_TRANSITIONS, computeVoiceBars } from './voice-bars-model.mjs';
import { VoiceBarRects } from './voice-bars';
import './voice-pill.css';

const BAR_COUNT = 10;
const BAR_WIDTH = 2;
const BAR_STEP = 3;
const SAMPLE_INTERVAL_MS = 1000 / 15;
const ATTACK_MS = 40;
const RELEASE_MS = 240;
const FADE_ZONE_RATIO = 0.55;
const SWIPE_CANCEL_THRESHOLD = 36;
const VOICE_ENTER_EASE = /** @type {[number, number, number, number]} */ ([0.23, 1, 0.32, 1]);
const DEFAULT_LEVELS = Object.freeze(new Array(BAR_COUNT).fill(0.18));
const NOOP_SUB = () => () => {};

function useVoiceElapsed(/** @type {any} */ telemetryStore, /** @type {number} */ fallbackMs) {
  return useSyncExternalStore(
    telemetryStore ? telemetryStore.subscribe : NOOP_SUB,
    () => (telemetryStore ? telemetryStore.getState().elapsedMs : fallbackMs),
    () => fallbackMs,
  );
}

export function formatVoiceClock(/** @type {any} */ ms) {
  const safe = Number.isFinite(ms) && ms > 0 ? Math.floor(ms / 1000) : 0;
  const mins = Math.floor(safe / 60);
  const secs = safe % 60;
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

function readWaveColors(/** @type {any} */ node) {
  if (!node || typeof getComputedStyle !== 'function') {
    return { active: 'currentColor', rest: 'currentColor' };
  }
  const style = getComputedStyle(node);
  const active = style.getPropertyValue('--colors-text').trim() || style.color || 'currentColor';
  const rest = style.getPropertyValue('--colors-text-secondary').trim() || active;
  return { active, rest };
}

function computePeakLevel(/** @type {any} */ levels) {
  if (!Array.isArray(levels) || !levels.length) return 0.12;
  let peak = 0;
  for (let i = 0; i < levels.length; i += 1) {
    const val = Number(levels[i]);
    if (Number.isFinite(val) && val > peak) peak = val;
  }
  return Math.max(0.08, Math.min(1, peak));
}

function drawRoundedBar(/** @type {any} */ ctx, /** @type {any} */ x, /** @type {any} */ y, /** @type {any} */ w, /** @type {any} */ h, /** @type {any} */ r) {
  const radius = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  if (typeof ctx.roundRect === 'function') {
    ctx.roundRect(x, y, w, h, radius);
  } else {
    ctx.moveTo(x + radius, y);
    ctx.lineTo(x + w - radius, y);
    ctx.quadraticCurveTo(x + w, y, x + w, y + radius);
    ctx.lineTo(x + w, y + h - radius);
    ctx.quadraticCurveTo(x + w, y + h, x + w - radius, y + h);
    ctx.lineTo(x + radius, y + h);
    ctx.quadraticCurveTo(x, y + h, x, y + h - radius);
    ctx.lineTo(x, y + radius);
    ctx.quadraticCurveTo(x, y, x + radius, y);
    ctx.closePath();
  }
  ctx.fill();
}

function VoiceRollingWave(/** @type {any} */ { levels, telemetryStore = null, reduced }) {
  const canvasRef = useRef(/** @type {any} */ (null));
  const levelsRef = useRef(levels);
  levelsRef.current = levels;
  const storeRef = useRef(telemetryStore);
  storeRef.current = telemetryStore;

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || typeof canvas.getContext !== 'function') return undefined;
    const ctx = canvas.getContext('2d');
    if (!ctx) return undefined;

    let rafId = 0;
    let width = 0;
    let height = 0;
    let dpr = 1;
    let env = 0.14;
    let sampleAcc = 0;
    let lastTime = 0;
    let history = /** @type {any[]} */ ([]);
    let colors = readWaveColors(canvas);

    function syncSize() {
      const rect = canvas.getBoundingClientRect?.();
      const nextWidth = Math.max(1, Math.round(rect?.width || canvas.clientWidth || 64));
      const nextHeight = Math.max(1, Math.round(rect?.height || canvas.clientHeight || 20));
      const nextDpr = Math.min(2, (typeof window !== 'undefined' ? window.devicePixelRatio : 1) || 1);
      if (nextWidth === width && nextHeight === height && nextDpr === dpr) return;
      width = nextWidth;
      height = nextHeight;
      dpr = nextDpr;
      canvas.width = Math.round(width * dpr);
      canvas.height = Math.round(height * dpr);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      const needed = Math.ceil(width / BAR_STEP) + 2;
      if (history.length < needed) {
        history = [...new Array(needed - history.length).fill(0.14), ...history];
      } else if (history.length > needed) {
        history = history.slice(history.length - needed);
      }
    }

    function renderBars(/** @type {any} */ phaseOffset) {
      ctx.clearRect(0, 0, width, height);
      const fadeZone = width * FADE_ZONE_RATIO;
      const minBarHeight = 2.5;
      const maxBarHeight = Math.max(minBarHeight, height - 4);
      const centerY = height / 2;
      const count = history.length;

      for (let i = 0; i < count; i += 1) {
        const sample = history[count - 1 - i] ?? 0.14;
        const x = width - BAR_WIDTH - (i + phaseOffset) * BAR_STEP;
        if (x + BAR_WIDTH < 0) break;
        const t = fadeZone > 0 ? Math.max(0, Math.min(1, x / fadeZone)) : 1;
        const fade = t * t * (3 - 2 * t);
        const barH = minBarHeight + (maxBarHeight - minBarHeight) * Math.max(0.08, Math.min(1, sample));
        const y = centerY - barH / 2;
        ctx.globalAlpha = fade * (0.35 + sample * 0.65);
        ctx.fillStyle = sample > 0.35 ? colors.active : colors.rest;
        drawRoundedBar(ctx, x, y, BAR_WIDTH, barH, BAR_WIDTH / 2);
      }
      ctx.globalAlpha = 1;
    }

    syncSize();

    if (reduced) {
      const staticPattern = [0.22, 0.3, 0.44, 0.32, 0.56, 0.4, 0.28, 0.5, 0.34, 0.26];
      history = history.map((_, idx) => staticPattern[idx % staticPattern.length]);
      renderBars(0);
      return undefined;
    }

    function tick(/** @type {any} */ now) {
      if (!lastTime) lastTime = now;
      const dt = Math.max(0, Math.min(100, now - lastTime));
      lastTime = now;

      const raw = computePeakLevel(storeRef.current ? storeRef.current.getState().levels : levelsRef.current);
      const tau = raw > env ? ATTACK_MS : RELEASE_MS;
      const alpha = 1 - Math.exp(-dt / tau);
      env += (raw - env) * alpha;

      sampleAcc += dt;
      while (sampleAcc >= SAMPLE_INTERVAL_MS) {
        sampleAcc -= SAMPLE_INTERVAL_MS;
        history.push(env);
        const maxSamples = Math.ceil(width / BAR_STEP) + 2;
        if (history.length > maxSamples) history.shift();
      }

      renderBars(sampleAcc / SAMPLE_INTERVAL_MS);
      rafId = requestAnimationFrame(tick);
    }

    rafId = requestAnimationFrame(tick);

    const resizeObserver = typeof ResizeObserver === 'function'
      ? new ResizeObserver(() => {
        syncSize();
        colors = readWaveColors(canvas);
      })
      : null;
    resizeObserver?.observe(canvas);

    const themeObserver = typeof MutationObserver === 'function' && typeof document !== 'undefined' && document.documentElement
      ? new MutationObserver(() => {
        colors = readWaveColors(canvas);
      })
      : null;
    if (themeObserver) {
      themeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
    }

    return () => {
      if (rafId) cancelAnimationFrame(rafId);
      resizeObserver?.disconnect();
      themeObserver?.disconnect();
    };
  }, [reduced]);

  return <canvas ref={canvasRef} className="ui-voice-pill-wave" aria-hidden="true" />;
}

/** 无嵌套录音条：滚动波形 canvas + 计时 + 停止方块 + 左滑取消 */
export function VoicePill(/** @type {any} */ {
  elapsedMs = 0, levels = DEFAULT_LEVELS, telemetryStore = null, warned = false, confirmCancel = false,
  onStop, onCancel, onConfirmCancel, onKeepRecording, onCollapse, className = '', testId = 'voice-pill',
}) {
  const liveElapsedMs = useVoiceElapsed(telemetryStore, elapsedMs);
  const reduced = Boolean(useReducedMotion());
  const dragStartX = useRef(/** @type {any} */ (null));
  const [dragOffset, setDragOffset] = useState(0);
  const dragProgress = Math.max(0, Math.min(1, Math.abs(dragOffset) / SWIPE_CANCEL_THRESHOLD));

  function handlePointerDown(/** @type {any} */ event) {
    if (confirmCancel || event.button !== 0 || event.target.closest('button')) return;
    dragStartX.current = event.clientX;
    event.currentTarget.setPointerCapture?.(event.pointerId);
  }

  function handlePointerMove(/** @type {any} */ event) {
    if (dragStartX.current === null) return;
    const dx = Math.min(0, Math.max(-56, event.clientX - dragStartX.current));
    setDragOffset(dx);
  }

  function handlePointerUp(/** @type {any} */ event) {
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
      initial={reduced ? false : { opacity: 0.92 }}
      animate={{ opacity: 1, x: reduced ? 0 : dragOffset }}
      exit={reduced ? { opacity: 0 } : { opacity: 0 }}
      transition={{ duration: reduced ? MOTION_DURATION.reduced : MOTION_DURATION.base, ease: VOICE_ENTER_EASE }}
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
          <div className="ui-voice-pill-main">
            <motion.div
              className="ui-voice-pill-stream"
              initial={reduced ? false : { opacity: 0, x: -4, filter: 'blur(2px)' }}
              animate={{ opacity: 1 - dragProgress, x: 0, filter: 'blur(0px)' }}
              transition={{ duration: reduced ? MOTION_DURATION.reduced : 0.2, ease: VOICE_ENTER_EASE }}
            >
              <VoiceRollingWave levels={levels} telemetryStore={telemetryStore} reduced={reduced} />
              <span className="ui-voice-pill-timer" data-testid="voice-pill-timer">
                {formatVoiceClock(liveElapsedMs)}
              </span>
            </motion.div>
            <motion.span
              className="ui-voice-pill-swipe-hint"
              aria-hidden="true"
              animate={{ opacity: dragProgress }}
              transition={{ duration: 0.08 }}
            >
              ← 取消
            </motion.span>
          </div>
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
              <motion.span
                className="ui-voice-pill-stop-square"
                aria-hidden="true"
                initial={reduced ? false : { scale: 0.55, filter: 'blur(2px)' }}
                animate={{ scale: 1, filter: 'blur(0px)' }}
                transition={{ duration: reduced ? MOTION_DURATION.reduced : 0.2, ease: VOICE_ENTER_EASE }}
              />
            </button>
          </div>
        </>
      )}
    </motion.div>
  );
}

/**
 * 评论/回复顶部操作区紧凑音频回听图标按钮（支持 durationMs 兜底 Chrome WebM Infinity 时长，卸载或切换时自动停播）。
 */
export function VoiceAudioButton(/** @type {any} */ { src, durationMs = null, label = '播放原声' }) {
  const audioRef = useRef(/** @type {any} */ (null));
  const [playing, setPlaying] = useState(false);
  const [resolvedDurationMs, setResolvedDurationMs] = useState(
    Number.isFinite(durationMs) && durationMs > 0 ? durationMs : 0,
  );

  useEffect(() => {
    const audio = audioRef.current;
    setPlaying(false);
    setResolvedDurationMs(Number.isFinite(durationMs) && durationMs > 0 ? durationMs : 0);
    return () => {
      if (audio) {
        audio.pause();
        audio.currentTime = 0;
      }
    };
  }, [src, durationMs]);

  function togglePlay(/** @type {any} */ event) {
    event?.stopPropagation?.();
    const audio = audioRef.current;
    if (!audio) return;
    if (playing) {
      audio.pause();
    } else {
      void audio.play().catch((/** @type {unknown} */ err) => {
        console.debug?.('[voice-pill] 播放音频失败', err);
        setPlaying(false);
      });
    }
  }

  const idleLabel = resolvedDurationMs > 0 ? `${label}（${formatVoiceClock(resolvedDurationMs)}）` : label;
  const actionLabel = playing ? '暂停播放' : idleLabel;

  return (
    <span className="ui-voice-audio-item" onClick={e => e.stopPropagation()}>
      <audio
        ref={audioRef}
        src={src}
        preload="metadata"
        onPlay={() => setPlaying(true)}
        onPause={() => setPlaying(false)}
        onEnded={e => {
          setPlaying(false);
          e.currentTarget.currentTime = 0;
        }}
        onLoadedMetadata={e => {
          const dur = e.currentTarget.duration;
          if (Number.isFinite(dur) && dur > 0) {
            setResolvedDurationMs(Math.round(dur * 1000));
          }
        }}
        onError={() => setPlaying(false)}
      />
      <IconButton
        size="sm"
        variant="ghost"
        label={actionLabel}
        tooltip={actionLabel}
        data-testid="voice-audio-button"
        data-playing={playing ? 'true' : undefined}
        icon={<Glyph name={playing ? 'Pause' : 'Play'} size={14} />}
        onClick={togglePlay}
      />
    </span>
  );
}

/** 完整会话卡音字同框专用紧凑动态波浪声波条 */
export function VoiceWaveStrip(/** @type {any} */ {
  elapsedMs = 0, levels = DEFAULT_LEVELS, telemetryStore = null, warned = false,
  className = '', testId = 'companion-voice-wave-strip',
}) {
  const reduced = Boolean(useReducedMotion());
  const liveElapsedMs = useVoiceElapsed(telemetryStore, elapsedMs);
  const classes = ['ui-voice-wave-strip', className].filter(Boolean).join(' ');
  return (
    <div className={classes} data-testid={testId} data-warned={warned ? 'true' : undefined} role="status" aria-label="正在实时听写">
      <VoiceRollingWave levels={levels} telemetryStore={telemetryStore} reduced={reduced} />
      <span className="ui-voice-pill-timer" data-testid="voice-wave-strip-timer">
        {formatVoiceClock(liveElapsedMs)}
      </span>
    </div>
  );
}

const VOICE_MIC_BAR_WIDTH = 3.2;
const VOICE_MIC_BAR_GAP = 2.6;
const VOICE_MIC_CENTER_Y = 12;

/** 随行语音右侧麦克风图标：非录音态为 Mic，录音态弹簧变形为 4 根音量驱动竖条 */
export function VoiceMicIcon(/** @type {any} */ { active = false, size = 18, levels = null, telemetryStore = null }) {
  const reduced = Boolean(useReducedMotion());
  const liveLevels = useSyncExternalStore(
    active && telemetryStore ? telemetryStore.subscribe : NOOP_SUB,
    () => (active && telemetryStore ? telemetryStore.getState().levels : levels),
    () => levels,
  );
  const barsModel = active
    ? computeVoiceBars({
      barCount: 4, mode: 'recording', levels: liveLevels,
      minHeight: VOICE_MIC_BAR_WIDTH, maxHeight: 17, barWidth: VOICE_MIC_BAR_WIDTH, reduced,
    })
    : null;
  const morphTransition = reduced ? VOICE_BAR_TRANSITIONS.reduced : VOICE_BAR_TRANSITIONS.morphIn;
  const totalWidth = 4 * VOICE_MIC_BAR_WIDTH + 3 * VOICE_MIC_BAR_GAP;
  const startX = (24 - totalWidth) / 2;

  return (
    <span className="ui-voice-mic-wrap" data-active={active ? 'true' : undefined}>
      <AnimatePresence mode="wait" initial={false}>
        {active && barsModel ? (
          <motion.svg
            key="voice-mic-bars"
            xmlns="http://www.w3.org/2000/svg"
            width={size}
            height={size}
            viewBox="0 0 24 24"
            className="ui-voice-mic-bars"
            data-testid="voice-mic-bars"
            data-voice-mode={barsModel.mode}
            aria-hidden="true"
            initial={reduced ? false : { opacity: 0, scale: 0.58 }}
            animate={{ opacity: 1, scale: 1 }}
            exit={reduced ? { opacity: 0 } : { opacity: 0, scale: 0.58 }}
            transition={morphTransition}
          >
            <VoiceBarRects
              barsModel={barsModel}
              startX={startX}
              centerY={VOICE_MIC_CENTER_Y}
              gap={VOICE_MIC_BAR_GAP}
              inkFill="var(--colors-inspect)"
              accentFill="var(--colors-inspect)"
              reduced={reduced}
              dataAttr="data-voice-bar"
            />
          </motion.svg>
        ) : (
          <motion.span
            key="voice-mic-glyph"
            className="ui-voice-mic-glyph"
            initial={reduced ? false : { opacity: 0, scale: 0.62 }}
            animate={{ opacity: 1, scale: 1 }}
            exit={reduced ? { opacity: 0 } : { opacity: 0, scale: 0.62 }}
            transition={morphTransition}
          >
            <Glyph name="Mic" size={size} />
          </motion.span>
        )}
      </AnimatePresence>
    </span>
  );
}

/** 切去其他场景时的顶角迷你呼吸入口：点击一键跳回原录音落点并展开 */
export function VoiceRecordingBeacon(/** @type {any} */ { elapsedMs = 0, telemetryStore = null, onJumpBack }) {
  const reduced = Boolean(useReducedMotion());
  const liveElapsedMs = useVoiceElapsed(telemetryStore, elapsedMs);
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
      <span className="ui-voice-pill-timer">{formatVoiceClock(liveElapsedMs)}</span>
    </motion.button>
  );
}
