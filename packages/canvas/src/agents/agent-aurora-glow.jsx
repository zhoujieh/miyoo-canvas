import React, { Component, memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { PulsingBorder } from '@paper-design/shaders-react';
import '../ui/agent-presence.css';

export const DEFAULT_RAINBOW_STOPS = [
  '#2563EB',
  '#06B6D4',
  '#A855F7',
  '#EC4899',
  '#22D3EE',
];

export const DEFAULT_AURORA_STOPS = DEFAULT_RAINBOW_STOPS;

const BOARD_GLOW_PAD = 12;
const ELEMENT_GLOW_PAD = 3;

let cachedWebGL2Support = null;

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

export function resetWebGL2SupportCacheForTest() {
  cachedWebGL2Support = null;
}

export function computeBorderRoundness(borderRadius, width, height, fallback = 0.2) {
  if (!Number.isFinite(borderRadius) || borderRadius <= 0) return 0;
  if (Number.isFinite(width) && width > 0 && Number.isFinite(height) && height > 0) {
    const minHalf = Math.min(width, height) / 2;
    if (minHalf > 0) return Math.min(1, Math.max(0, borderRadius / minHalf));
  }
  return fallback;
}

export function resolvePulsingBorderPreset({
  variant = 'board',
  width,
  height,
  borderRadius,
  speed,
  colors,
} = {}) {
  const palette = Array.isArray(colors) && colors.length ? colors.slice(0, 5) : DEFAULT_RAINBOW_STOPS;
  if (variant === 'element') {
    const w = Number.isFinite(width) && width > 0 ? width + ELEMENT_GLOW_PAD * 2 : 120;
    const h = Number.isFinite(height) && height > 0 ? height + ELEMENT_GLOW_PAD * 2 : 40;
    const minSide = Math.max(16, Math.min(w, h));
    const t = Math.min(1, Math.max(0, (minSide - 28) / 180));
    const thickness = Math.min(0.055, Math.max(0.018, 2.2 / (minSide * 0.25)));
    const effectiveRadius = (Number.isFinite(borderRadius) ? borderRadius : 8) + ELEMENT_GLOW_PAD;
    return {
      colors: palette,
      colorBack: 'rgba(0,0,0,0)',
      roundness: computeBorderRoundness(effectiveRadius, w, h, 0.24),
      thickness,
      softness: 0.42 + t * 0.06,
      bloom: 0.14 + t * 0.06,
      intensity: 0.16 + t * 0.04,
      smoke: 0.08 + t * 0.04,
      smokeSize: 0.35,
      pulse: 0.14,
      spots: 4,
      spotSize: 0.45,
      scale: 1,
      margin: 0.02,
      speed: Number.isFinite(speed) ? speed : 0.95,
    };
  }

  const w = Number.isFinite(width) && width > 0 ? width + BOARD_GLOW_PAD * 2 : 390;
  const h = Number.isFinite(height) && height > 0 ? height + BOARD_GLOW_PAD * 2 : 844;
  const baseRadius = Number.isFinite(borderRadius) ? borderRadius : 0;
  const effectiveRadius = baseRadius > 0 ? baseRadius + BOARD_GLOW_PAD : 8;
  return {
    colors: palette,
    colorBack: 'rgba(0,0,0,0)',
    roundness: computeBorderRoundness(effectiveRadius, w, h, 0.16),
    thickness: 0.036,
    softness: 0.62,
    bloom: 0.38,
    intensity: 0.34,
    smoke: 0.28,
    smokeSize: 0.55,
    pulse: 0.22,
    spots: 4,
    spotSize: 0.5,
    scale: 1,
    margin: 0.04,
    speed: Number.isFinite(speed) ? speed : 1.0,
  };
}

class ShaderErrorBoundary extends Component {
  constructor(props) {
    super(props);
    this.state = { hasError: false };
  }

  static getDerivedStateFromError() {
    return { hasError: true };
  }

  componentDidCatch() {
    this.props.onError?.();
  }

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

export const AgentAuroraGlow = memo(function AgentAuroraGlow({
  active = false,
  variant = 'board',
  width,
  height,
  borderRadius,
  colors,
  speed,
  className = '',
  style,
  forceFallback = false,
}) {
  const hostRef = useRef(null);
  const reducedMotion = useReducedMotion();
  const [webglFailed, setWebglFailed] = useState(false);
  const webglSupported = useMemo(() => (forceFallback ? false : supportsWebGL2()), [forceFallback]);
  const handleShaderError = useCallback(() => setWebglFailed(true), []);

  useEffect(() => {
    const host = hostRef.current;
    if (!active || reducedMotion || !webglSupported || webglFailed || !host) return undefined;
    const onLost = event => {
      event.preventDefault();
      setWebglFailed(true);
    };
    host.addEventListener('webglcontextlost', onLost, true);
    return () => {
      host.removeEventListener('webglcontextlost', onLost, true);
    };
  }, [active, reducedMotion, webglSupported, webglFailed]);

  const preset = useMemo(
    () => resolvePulsingBorderPreset({ variant, width, height, borderRadius, speed, colors }),
    [variant, width, height, borderRadius, speed, colors],
  );

  if (!active) return null;

  const mergedClass = className ? `agent-aurora-glow ${className}` : 'agent-aurora-glow';

  if (reducedMotion || !webglSupported || webglFailed) {
    return (
      <div
        className={`${mergedClass} agent-aurora-fallback`}
        data-rainbow="true"
        data-aurora-fallback="true"
        data-aurora-variant={variant}
        aria-hidden="true"
        style={style}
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
      style={style}
    >
      <ShaderErrorBoundary onError={handleShaderError}>
        <PulsingBorder
          {...preset}
          style={{ width: '100%', height: '100%', display: 'block' }}
        />
      </ShaderErrorBoundary>
    </div>
  );
});
