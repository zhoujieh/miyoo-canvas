// @ts-check
import React, { Component, Suspense, lazy, memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import '../ui/agent-presence.css';

const PulsingBorder = /** @type {import('react').ComponentType<any>} */ (
  lazy(() => import('@paper-design/shaders-react').then(m => ({ default: m.PulsingBorder })))
);

export const DEFAULT_AURORA_COLORS = [
  '#9533ec',
  '#009bff',
  '#b684ff',
];

/** @public */
export const DEFAULT_RAINBOW_STOPS = DEFAULT_AURORA_COLORS;

export const OFFICIAL_PULSING_BORDER_DEFAULTS = Object.freeze({
  colors: DEFAULT_AURORA_COLORS,
  colorBack: 'rgba(0,0,0,0)',
  aspectRatio: 'auto',
  roundness: 0.25,
  thickness: 0.1,
  softness: 0.75,
  intensity: 0.2,
  bloom: 0.25,
  spots: 4,
  spotSize: 0.5,
  pulse: 0.25,
  smoke: 0.3,
  smokeSize: 0.6,
  scale: 0.6,
  margin: 0,
  speed: 1,
});

export const BOARD_AURORA_GLOW_PRESET = Object.freeze({
  thickness: 0.05,
  bloom: 0.12,
  intensity: 0.12,
  smoke: 0.14,
  smokeSize: 0.42,
  pulse: 0.16,
  opacity: 0.68,
});

let cachedWebGL2Support = /** @type {any} */ (null);

export function supportsWebGL2() {
  if (cachedWebGL2Support !== null) return cachedWebGL2Support;
  if (typeof document === 'undefined' || typeof WebGL2RenderingContext === 'undefined') {
    return false;
  }
  try {
    const canvas = document.createElement('canvas');
    const gl = canvas.getContext('webgl2', { antialias: false, depth: false, stencil: false });
    if (!gl) {
      cachedWebGL2Support = false;
      return false;
    }
    gl.getExtension('WEBGL_lose_context')?.loseContext();
    cachedWebGL2Support = true;
    return true;
  } catch {
    cachedWebGL2Support = false;
    return false;
  }
}

export const MAX_CONCURRENT_WEBGL_GLOWS = 4;

const webglPoolEntries = new Map(); // slotId -> { id, priority, seq }
const webglPoolActive = new Set();
const webglPoolListeners = new Set();
let webglPoolSeq = 0;
let webglInstanceCounter = 0;

function recomputeWebGLPool() {
  const ordered = [...webglPoolEntries.values()].sort((a, b) => (b.priority - a.priority) || (a.seq - b.seq));
  const nextActive = new Set();
  for (let i = 0; i < ordered.length && i < MAX_CONCURRENT_WEBGL_GLOWS; i++) {
    nextActive.add(ordered[i].id);
  }
  let changed = nextActive.size !== webglPoolActive.size;
  if (!changed) {
    for (const id of nextActive) {
      if (!webglPoolActive.has(id)) { changed = true; break; }
    }
  }
  webglPoolActive.clear();
  for (const id of nextActive) webglPoolActive.add(id);
  if (changed) {
    for (const listener of webglPoolListeners) {
      try { listener(); } catch { /* 忽略订阅方异常 */ }
    }
  }
}

export function acquireWebGLGlowSlot(/** @type {any} */ slotId, priority = 0) {
  const existing = webglPoolEntries.get(slotId);
  if (existing) {
    if (existing.priority !== priority) {
      existing.priority = priority;
      recomputeWebGLPool();
    }
    return webglPoolActive.has(slotId);
  }
  webglPoolEntries.set(slotId, { id: slotId, priority, seq: ++webglPoolSeq });
  recomputeWebGLPool();
  return webglPoolActive.has(slotId);
}

export function releaseWebGLGlowSlot(/** @type {any} */ slotId) {
  if (!webglPoolEntries.delete(slotId)) return;
  recomputeWebGLPool();
}

export function hasWebGLGlowSlot(/** @type {any} */ slotId) {
  return webglPoolActive.has(slotId);
}

/** @public */
export function getWebGLGlowPoolSnapshot() {
  return {
    limit: MAX_CONCURRENT_WEBGL_GLOWS,
    activeCount: webglPoolActive.size,
    totalCount: webglPoolEntries.size,
    activeIds: [...webglPoolActive],
  };
}

/** @public */
export function resetWebGLGlowPoolForTest() {
  webglPoolEntries.clear();
  webglPoolActive.clear();
  webglPoolListeners.clear();
  webglPoolSeq = 0;
  webglInstanceCounter = 0;
}

function useWebGLGlowSlot(/** @type {any} */ enabled, /** @type {any} */ priority) {
  const slotIdRef = useRef(/** @type {any} */ (null));
  if (slotIdRef.current === null) {
    slotIdRef.current = `aurora-slot-${++webglInstanceCounter}`;
  }
  const slotId = slotIdRef.current;
  const [granted, setGranted] = useState(false);

  useEffect(() => {
    if (!enabled) {
      releaseWebGLGlowSlot(slotId);
      setGranted(false);
      return undefined;
    }
    const sync = () => setGranted(hasWebGLGlowSlot(slotId));
    webglPoolListeners.add(sync);
    setGranted(acquireWebGLGlowSlot(slotId, priority));
    return () => {
      webglPoolListeners.delete(sync);
      releaseWebGLGlowSlot(slotId);
    };
  }, [enabled, slotId, priority]);

  return enabled && granted;
}

export function computeBorderRoundness(
  /** @type {any} */ borderRadius,
  /** @type {any} */ width,
  /** @type {any} */ height,
  fallback = OFFICIAL_PULSING_BORDER_DEFAULTS.roundness,
) {
  if (!Number.isFinite(borderRadius)) return fallback;
  if (borderRadius <= 0) return 0;
  if (Number.isFinite(width) && width > 0 && Number.isFinite(height) && height > 0) {
    const minHalf = Math.min(width, height) / 2;
    if (minHalf > 0) return Math.min(1, Math.max(0, borderRadius / minHalf));
  }
  return fallback;
}

export function resolvePulsingBorderPreset(/** @type {any} */ {
  width,
  height,
  borderRadius,
  colors,
  speed,
  scale,
  thickness,
  softness,
  intensity,
  bloom,
  pulse,
  smoke,
  smokeSize,
  roundness,
  aspectRatio,
  margin,
} = {}) {
  const palette = Array.isArray(colors) && colors.length
    ? colors.slice(0, 5)
    : OFFICIAL_PULSING_BORDER_DEFAULTS.colors;
  const resolvedRoundness = Number.isFinite(roundness)
    ? Math.min(1, Math.max(0, roundness))
    : computeBorderRoundness(borderRadius, width, height, OFFICIAL_PULSING_BORDER_DEFAULTS.roundness);
  return {
    ...OFFICIAL_PULSING_BORDER_DEFAULTS,
    colors: palette,
    roundness: resolvedRoundness,
    aspectRatio: aspectRatio ?? OFFICIAL_PULSING_BORDER_DEFAULTS.aspectRatio,
    thickness: Number.isFinite(thickness) ? thickness : OFFICIAL_PULSING_BORDER_DEFAULTS.thickness,
    softness: Number.isFinite(softness) ? softness : OFFICIAL_PULSING_BORDER_DEFAULTS.softness,
    intensity: Number.isFinite(intensity) ? intensity : OFFICIAL_PULSING_BORDER_DEFAULTS.intensity,
    bloom: Number.isFinite(bloom) ? bloom : OFFICIAL_PULSING_BORDER_DEFAULTS.bloom,
    pulse: Number.isFinite(pulse) ? pulse : OFFICIAL_PULSING_BORDER_DEFAULTS.pulse,
    smoke: Number.isFinite(smoke) ? smoke : OFFICIAL_PULSING_BORDER_DEFAULTS.smoke,
    smokeSize: Number.isFinite(smokeSize) ? smokeSize : OFFICIAL_PULSING_BORDER_DEFAULTS.smokeSize,
    scale: Number.isFinite(scale) && scale > 0 ? scale : OFFICIAL_PULSING_BORDER_DEFAULTS.scale,
    margin: Number.isFinite(margin) ? margin : OFFICIAL_PULSING_BORDER_DEFAULTS.margin,
    speed: Number.isFinite(speed) ? speed : OFFICIAL_PULSING_BORDER_DEFAULTS.speed,
  };
}

class ShaderErrorBoundary extends Component {
  constructor(/** @type {any} */ props) {
    super(props);
    this.state = { hasError: false };
  }

  static getDerivedStateFromError() {
    return { hasError: true };
  }

  /** @override */
  componentDidCatch() {
    this.props.onError?.();
  }

  /** @override */
  render() {
    if (this.state.hasError) return null;
    return this.props.children;
  }
}

function useReducedMotion() {
  const [reduced, setReduced] = useState(() => (
    typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia('(prefers-reduced-motion: reduce)').matches
      : false
  ));
  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return undefined;
    const media = window.matchMedia('(prefers-reduced-motion: reduce)');
    const update = () => setReduced(media.matches);
    update();
    media.addEventListener?.('change', update);
    return () => media.removeEventListener?.('change', update);
  }, []);
  return reduced;
}

export const AgentAuroraGlow = memo(function AgentAuroraGlow(/** @type {any} */ {
  active = false,
  variant = 'board',
  priority,
  width,
  height,
  borderRadius,
  colors,
  speed,
  scale,
  thickness,
  softness,
  intensity,
  bloom,
  pulse,
  smoke,
  smokeSize,
  roundness,
  aspectRatio,
  margin,
  className = '',
  style,
  forceFallback = false,
}) {
  const hostRef = useRef(/** @type {any} */ (null));
  const reducedMotion = useReducedMotion();
  const [webglFailed, setWebglFailed] = useState(false);
  const webglSupported = useMemo(() => (forceFallback ? false : supportsWebGL2()), [forceFallback]);
  const isBoard = variant === 'board';
  const resolvedPriority = Number.isFinite(priority) ? priority : (isBoard ? 1 : 2);
  const canRequestSlot = active && !reducedMotion && webglSupported && !webglFailed;
  const hasWebGLSlot = useWebGLGlowSlot(canRequestSlot, resolvedPriority);
  const handleShaderError = useCallback(() => setWebglFailed(true), []);

  useEffect(() => {
    const host = hostRef.current;
    if (!hasWebGLSlot || !host) return undefined;
    const onLost = (/** @type {any} */ event) => {
      event.preventDefault();
      setWebglFailed(true);
    };
    host.addEventListener('webglcontextlost', onLost, true);
    return () => {
      host.removeEventListener('webglcontextlost', onLost, true);
    };
  }, [hasWebGLSlot]);

  const preset = useMemo(
    () => resolvePulsingBorderPreset({
      width,
      height,
      borderRadius,
      colors,
      speed,
      scale,
      thickness: Number.isFinite(thickness) ? thickness : (isBoard ? BOARD_AURORA_GLOW_PRESET.thickness : undefined),
      softness,
      intensity: Number.isFinite(intensity) ? intensity : (isBoard ? BOARD_AURORA_GLOW_PRESET.intensity : undefined),
      bloom: Number.isFinite(bloom) ? bloom : (isBoard ? BOARD_AURORA_GLOW_PRESET.bloom : undefined),
      pulse: Number.isFinite(pulse) ? pulse : (isBoard ? BOARD_AURORA_GLOW_PRESET.pulse : undefined),
      smoke: Number.isFinite(smoke) ? smoke : (isBoard ? BOARD_AURORA_GLOW_PRESET.smoke : undefined),
      smokeSize: Number.isFinite(smokeSize) ? smokeSize : (isBoard ? BOARD_AURORA_GLOW_PRESET.smokeSize : undefined),
      roundness,
      aspectRatio,
      margin,
    }),
    [width, height, borderRadius, colors, speed, scale, thickness, softness, intensity, bloom, pulse, smoke, smokeSize, roundness, aspectRatio, margin, isBoard],
  );

  if (!active) return null;

  const mergedClass = className ? `agent-aurora-glow ${className}` : 'agent-aurora-glow';
  const hasExplicitOpacity = style != null && Object.prototype.hasOwnProperty.call(style, 'opacity') && style.opacity !== undefined;
  const mergedStyle = {
    '--aurora-scale': String(preset.scale),
    ...(isBoard && !hasExplicitOpacity ? { opacity: BOARD_AURORA_GLOW_PRESET.opacity } : null),
    ...style,
  };

  if (!hasWebGLSlot) {
    return (
      <div
        className={`${mergedClass} agent-aurora-fallback`}
        data-rainbow="true"
        data-aurora-fallback="true"
        data-aurora-pool-degraded={canRequestSlot && !hasWebGLSlot ? 'true' : undefined}
        data-aurora-variant={variant}
        aria-hidden="true"
        style={mergedStyle}
      />
    );
  }

  return (
    <div
      ref={hostRef}
      className={mergedClass}
      data-rainbow="true"
      data-aurora-canvas="true"
      data-aurora-variant={variant}
      aria-hidden="true"
      style={mergedStyle}
    >
      <ShaderErrorBoundary onError={handleShaderError}>
        <Suspense fallback={null}>
          <PulsingBorder
            {...preset}
            style={{ width: '100%', height: '100%', display: 'block' }}
          />
        </Suspense>
      </ShaderErrorBoundary>
    </div>
  );
});
