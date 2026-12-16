import React, { memo, useEffect, useRef, useState } from 'react';

export const DEFAULT_AURORA_STOPS = ['#3B82F6', '#06B6D4', '#8B5CF6', '#34D399'];

const VERTEX_SHADER = `
attribute vec2 position;
void main() {
  gl_Position = vec4(position, 0.0, 1.0);
}
`;

const FRAGMENT_SHADER = `
precision highp float;

uniform vec2 uResolution;
uniform float uTime;
uniform float uAmplitude;
uniform float uBlend;
uniform vec3 uColorStops[4];
uniform float uMode;
uniform float uBleedPx;
uniform float uRadiusPx;

vec3 permute(vec3 x) {
  return mod(((x * 34.0) + 1.0) * x, 289.0);
}

float snoise(vec2 v) {
  const vec4 C = vec4(
    0.211324865405187,
    0.366025403784439,
    -0.577350269189626,
    0.024390243902439
  );
  vec2 i = floor(v + dot(v, C.yy));
  vec2 x0 = v - i + dot(i, C.xx);
  vec2 i1 = (x0.x > x0.y) ? vec2(1.0, 0.0) : vec2(0.0, 1.0);
  vec4 x12 = x0.xyxy + C.xxzz;
  x12.xy -= i1;
  i = mod(i, 289.0);
  vec3 p = permute(permute(i.y + vec3(0.0, i1.y, 1.0)) + i.x + vec3(0.0, i1.x, 1.0));
  vec3 m = max(0.5 - vec3(dot(x0, x0), dot(x12.xy, x12.xy), dot(x12.zw, x12.zw)), 0.0);
  m = m * m;
  m = m * m;
  vec3 x = 2.0 * fract(p * C.www) - 1.0;
  vec3 h = abs(x) - 0.5;
  vec3 ox = floor(x + 0.5);
  vec3 a0 = x - ox;
  m *= 1.79284291400159 - 0.85373472095314 * (a0 * a0 + h * h);
  vec3 g;
  g.x = a0.x * x0.x + h.x * x0.x;
  g.yz = a0.yz * x12.xz + h.yz * x12.yw;
  return 130.0 * dot(m, g);
}

vec3 colorRamp(float factor) {
  float t = clamp(factor, 0.0, 1.0) * 3.0;
  float idx = floor(t);
  float f = fract(t);
  vec3 c0 = mix(uColorStops[0], uColorStops[1], f);
  vec3 c1 = mix(uColorStops[1], uColorStops[2], f);
  vec3 c2 = mix(uColorStops[2], uColorStops[3], f);
  return idx < 1.0 ? c0 : (idx < 2.0 ? c1 : c2);
}

float sdRoundedBox(vec2 p, vec2 b, float r) {
  vec2 q = abs(p) - b + r;
  return length(max(q, 0.0)) + min(max(q.x, q.y), 0.0) - r;
}

void main() {
  vec2 uv = gl_FragCoord.xy / max(uResolution, vec2(1.0));
  float colorShift = snoise(vec2(uv.x * 1.3 + uTime * 0.12, uv.y * 1.3 - uTime * 0.09)) * 0.16;
  float rampPos = clamp(uv.x * 0.85 + 0.075 + colorShift + 0.12 * sin(uTime * 0.35), 0.0, 1.0);
  vec3 rampColor = colorRamp(rampPos);

  if (uMode > 0.5) {
    vec2 halfInner = max(uResolution * 0.5 - vec2(uBleedPx), vec2(1.0));
    vec2 p = gl_FragCoord.xy - uResolution * 0.5;
    float d = sdRoundedBox(p, halfInner, min(uRadiusPx, min(halfInner.x, halfInner.y)));
    float t = clamp(d / max(uBleedPx, 1.0), 0.0, 1.0);

    float angle = atan(p.y, p.x);
    float waveNoise = snoise(vec2(cos(angle) * 1.8 + uTime * 0.18, sin(angle) * 1.8 - uTime * 0.22));
    float waveNoise2 = snoise(vec2(uv.x * 2.6 - uTime * 0.15, uv.y * 2.6 + uTime * 0.2));
    float ripple = exp((waveNoise * 0.6 + waveNoise2 * 0.4) * 0.5 * uAmplitude);

    float borderWidth = max(2.0, uBleedPx * 0.13);
    float borderAlpha = 1.0 - smoothstep(0.0, borderWidth, max(d, 0.0));
    float spillReach = clamp(0.45 + 0.55 * ripple * 0.65, 0.28, 1.0);
    float spillAlpha = pow(1.0 - smoothstep(0.0, spillReach, t), 1.7) * (0.50 + 0.28 * waveNoise2);

    float auroraAlpha = clamp(max(borderAlpha * 0.96, spillAlpha), 0.0, 1.0);
    auroraAlpha *= (1.0 - smoothstep(0.80, 1.0, t));
    vec3 auroraColor = clamp(rampColor * (1.06 + 0.24 * waveNoise), 0.0, 1.0);
    gl_FragColor = vec4(auroraColor * auroraAlpha, auroraAlpha);
    return;
  }

  float h = snoise(vec2(uv.x * 2.2 + uTime * 0.14, uTime * 0.28)) * 0.5 * uAmplitude;
  float wave = exp(h);
  float bottomCoord = 1.0 - uv.y;
  float height = (bottomCoord * 1.65 - wave + 0.28);
  float intensity = 0.68 * height;
  float midPoint = 0.22;
  float bottomAlpha = smoothstep(midPoint - uBlend * 0.5, midPoint + uBlend * 0.5, intensity);

  vec2 centerDist = abs(uv - 0.5) * 2.0;
  float edgeFactor = smoothstep(0.45, 1.0, max(centerDist.x, centerDist.y));
  float edgeRipple = 0.65 + 0.35 * snoise(vec2(uv.x * 3.0 - uTime * 0.2, uv.y * 3.0 + uTime * 0.15));
  float edgeAlpha = edgeFactor * 0.42 * edgeRipple;

  float auroraAlpha = clamp(max(bottomAlpha * 0.72, edgeAlpha), 0.0, 0.85);
  vec3 auroraColor = clamp(rampColor * (0.95 + 0.35 * intensity), 0.0, 1.0);
  gl_FragColor = vec4(auroraColor * auroraAlpha, auroraAlpha);
}
`;

export function hexToRgb01(hex) {
  if (typeof hex !== 'string') return [0.23, 0.51, 0.96];
  const clean = hex.trim().replace(/^#/, '');
  const full = clean.length === 3
    ? clean.split('').map(c => c + c).join('')
    : clean.slice(0, 6);
  if (!/^[0-9a-fA-F]{6}$/.test(full)) return [0.23, 0.51, 0.96];
  return [
    parseInt(full.slice(0, 2), 16) / 255,
    parseInt(full.slice(2, 4), 16) / 255,
    parseInt(full.slice(4, 6), 16) / 255,
  ];
}

export function normalizeColorStops(colorStops) {
  const list = Array.isArray(colorStops) && colorStops.length ? colorStops : DEFAULT_AURORA_STOPS;
  const stops = [];
  for (let i = 0; i < 4; i++) {
    stops.push(hexToRgb01(list[Math.min(i, list.length - 1)]));
  }
  return stops;
}

function compileShader(gl, type, source) {
  const shader = gl.createShader(type);
  if (!shader) return null;
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    gl.deleteShader(shader);
    return null;
  }
  return shader;
}

function prefersReducedMotion() {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

export const AgentAuroraGlow = memo(function AgentAuroraGlow({
  active = true,
  variant = 'element',
  colorStops = DEFAULT_AURORA_STOPS,
  amplitude = 1.0,
  blend = 0.55,
  speed = 1.0,
  borderRadius = 10,
  className = '',
  style,
}) {
  const canvasRef = useRef(null);
  const propsRef = useRef({ colorStops, amplitude, blend, speed, variant, borderRadius });
  propsRef.current = { colorStops, amplitude, blend, speed, variant, borderRadius };

  const [reducedMotion, setReducedMotion] = useState(prefersReducedMotion);
  const [webglFailed, setWebglFailed] = useState(false);

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return undefined;
    const mql = window.matchMedia('(prefers-reduced-motion: reduce)');
    const onChange = () => setReducedMotion(mql.matches);
    setReducedMotion(mql.matches);
    mql.addEventListener?.('change', onChange);
    return () => mql.removeEventListener?.('change', onChange);
  }, []);

  useEffect(() => {
    if (!active || reducedMotion || webglFailed) return undefined;
    const canvas = canvasRef.current;
    if (!canvas) return undefined;

    let gl = null;
    try {
      const attrs = { alpha: true, premultipliedAlpha: true, antialias: true, powerPreference: 'low-power' };
      gl = canvas.getContext('webgl2', attrs)
        || canvas.getContext('webgl', attrs)
        || canvas.getContext('experimental-webgl', attrs);
    } catch {
      gl = null;
    }

    if (!gl) {
      setWebglFailed(true);
      return undefined;
    }

    const vs = compileShader(gl, gl.VERTEX_SHADER, VERTEX_SHADER);
    const fs = compileShader(gl, gl.FRAGMENT_SHADER, FRAGMENT_SHADER);
    if (!vs || !fs) {
      if (vs) gl.deleteShader(vs);
      if (fs) gl.deleteShader(fs);
      setWebglFailed(true);
      return undefined;
    }

    const program = gl.createProgram();
    if (!program) {
      gl.deleteShader(vs);
      gl.deleteShader(fs);
      setWebglFailed(true);
      return undefined;
    }
    gl.attachShader(program, vs);
    gl.attachShader(program, fs);
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
      gl.deleteProgram(program);
      gl.deleteShader(vs);
      gl.deleteShader(fs);
      setWebglFailed(true);
      return undefined;
    }

    const buffer = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);

    const posLoc = gl.getAttribLocation(program, 'position');
    const uResolution = gl.getUniformLocation(program, 'uResolution');
    const uTime = gl.getUniformLocation(program, 'uTime');
    const uAmplitude = gl.getUniformLocation(program, 'uAmplitude');
    const uBlend = gl.getUniformLocation(program, 'uBlend');
    const uColorStops = gl.getUniformLocation(program, 'uColorStops');
    const uMode = gl.getUniformLocation(program, 'uMode');
    const uBleedPx = gl.getUniformLocation(program, 'uBleedPx');
    const uRadiusPx = gl.getUniformLocation(program, 'uRadiusPx');

    gl.useProgram(program);
    gl.enableVertexAttribArray(posLoc);
    gl.vertexAttribPointer(posLoc, 2, gl.FLOAT, false, 0, 0);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    gl.clearColor(0, 0, 0, 0);

    let bleedPx = 22;
    let radiusPx = 10;

    const syncSize = () => {
      const parent = canvas.parentElement || canvas;
      const cw = Math.max(1, parent.clientWidth || canvas.clientWidth || 1);
      const ch = Math.max(1, parent.clientHeight || canvas.clientHeight || 1);
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const w = Math.min(2048, Math.max(1, Math.round(cw * dpr)));
      const h = Math.min(2048, Math.max(1, Math.round(ch * dpr)));
      if (canvas.width !== w || canvas.height !== h) {
        canvas.width = w;
        canvas.height = h;
      }
      gl.viewport(0, 0, canvas.width, canvas.height);
      const scale = canvas.width / cw;
      const computed = window.getComputedStyle(parent);
      const pad = parseFloat(computed.paddingTop) || 0;
      bleedPx = pad * scale;
      radiusPx = (Number.isFinite(propsRef.current.borderRadius) ? propsRef.current.borderRadius : 10) * scale;
    };

    syncSize();
    const ro = typeof ResizeObserver === 'function' ? new ResizeObserver(syncSize) : null;
    ro?.observe(canvas.parentElement || canvas);

    let rafId = 0;
    let disposed = false;
    const startTime = performance.now();

    const onContextLost = event => {
      event.preventDefault();
      if (rafId) cancelAnimationFrame(rafId);
      rafId = 0;
    };
    canvas.addEventListener('webglcontextlost', onContextLost);

    const render = now => {
      if (disposed) return;
      const { colorStops: stops, amplitude: amp, blend: bl, speed: spd, variant: vr } = propsRef.current;
      const elapsed = ((now - startTime) * 0.001) * spd;

      gl.clear(gl.COLOR_BUFFER_BIT);
      gl.uniform2f(uResolution, canvas.width, canvas.height);
      gl.uniform1f(uTime, elapsed);
      gl.uniform1f(uAmplitude, amp);
      gl.uniform1f(uBlend, bl);
      gl.uniform3fv(uColorStops, new Float32Array(normalizeColorStops(stops).flat()));
      gl.uniform1f(uMode, vr === 'board' ? 1.0 : 0.0);
      gl.uniform1f(uBleedPx, bleedPx);
      gl.uniform1f(uRadiusPx, radiusPx);
      gl.drawArrays(gl.TRIANGLES, 0, 3);

      rafId = requestAnimationFrame(render);
    };

    rafId = requestAnimationFrame(render);

    return () => {
      disposed = true;
      if (rafId) cancelAnimationFrame(rafId);
      ro?.disconnect();
      canvas.removeEventListener('webglcontextlost', onContextLost);
      try {
        gl.deleteBuffer(buffer);
        gl.deleteProgram(program);
        gl.deleteShader(vs);
        gl.deleteShader(fs);
        gl.getExtension('WEBGL_lose_context')?.loseContext();
      } catch {
        // Ignore cleanup errors on already-lost contexts
      }
    };
  }, [active, reducedMotion, webglFailed]);

  if (!active) return null;

  const mergedClass = className ? `agent-aurora-glow ${className}` : 'agent-aurora-glow';

  if (reducedMotion || webglFailed) {
    return <div
      className={`${mergedClass} agent-aurora-fallback`}
      data-aurora-fallback="true"
      data-aurora-variant={variant}
      style={style}
      aria-hidden="true"
    />;
  }

  return <canvas
    ref={canvasRef}
    className={mergedClass}
    data-aurora-canvas="true"
    data-aurora-variant={variant}
    style={style}
    aria-hidden="true"
  />;
});
