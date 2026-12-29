// @ts-check
/**
 * 多端自适应度量单位模型（`px / rpx / pt / dp / vp / %`）。
 * 支持双向解析、步进、格式化、跨端换算，并在调用 `CSS.supports` 前将逻辑单位适配为 `px`，
 * 避免小程序 `rpx` 与原生 `pt / dp / vp` 被误判为非法 CSS 值。
 */

import {
  SURFACE_UNITS,
  convertSurfaceUnit,
  normalizeBoardSurface,
  normalizeSurfaceKind,
  surfaceUnitForBoard,
} from '@miyoo/schema/surface-model';

export const LENGTH_UNITS = Object.freeze([...SURFACE_UNITS, '%']);

export const UNIT_STEPS = /** @type {Record<string, any>} */ (Object.freeze({
  px: Object.freeze({ step: 1, shift: 10 }),
  rpx: Object.freeze({ step: 1, shift: 10 }),
  pt: Object.freeze({ step: 1, shift: 10 }),
  dp: Object.freeze({ step: 1, shift: 10 }),
  vp: Object.freeze({ step: 1, shift: 10 }),
  '%': Object.freeze({ step: 1, shift: 10 }),
}));

const LENGTH_UNIT_SET = new Set(LENGTH_UNITS);
const LENGTH_TOKEN_RE = /(-?(?:\d+(?:\.\d+)?|\.\d+))(rpx|pt|dp|vp)\b/gi;
const LENGTH_TOKEN_TEST_RE = /(-?(?:\d+(?:\.\d+)?|\.\d+))(rpx|pt|dp|vp)\b/i;
const SINGLE_LENGTH_RE = /^\s*(-?(?:\d+(?:\.\d+)?|\.\d+))\s*([a-z%]*)\s*$/i;
const DANGEROUS_VALUE_RE = /[;\\\x00-\x1f\x7f]|\/\*|(?:url|attr|image|expression)\s*\(|javascript\s*:/i;
const SAFE_VAR_RE = /^var\(--[a-z\d_-]+\)$/i;

function normalizeUnit(/** @type {any} */ unit, fallback = 'px') {
  if (typeof unit !== 'string') return fallback;
  const lower = unit.trim().toLowerCase();
  return LENGTH_UNIT_SET.has(lower) ? lower : fallback;
}

/**
 * 推导属性检查器当前应采用的端类型与默认度量单位。
 */
export function resolveInspectorUnit(/** @type {any} */ boardOrSurface) {
  if (!boardOrSurface || typeof boardOrSurface !== 'object') {
    return { surfaceKind: 'web', unit: 'px', isNativeUnit: false, designWidth: null };
  }
  const hasSource = Boolean(boardOrSurface.source && typeof boardOrSurface.source === 'object');
  const surfaceKind = hasSource
    ? normalizeBoardSurface(boardOrSurface).kind
    : normalizeSurfaceKind(boardOrSurface.surfaceKind ?? boardOrSurface.kind, 'web');
  const unit = hasSource
    ? surfaceUnitForBoard(boardOrSurface)
    : normalizeUnit(boardOrSurface.unit, surfaceKind === 'miniapp' ? 'rpx' : 'px');
  const designWidth = Number.isFinite(boardOrSurface.source?.designWidth)
    ? Number(boardOrSurface.source.designWidth)
    : Number.isFinite(boardOrSurface.designWidth)
      ? Number(boardOrSurface.designWidth)
      : (surfaceKind === 'miniapp' ? 750 : null);
  return {
    surfaceKind,
    unit,
    isNativeUnit: unit !== 'px' && unit !== '%',
    designWidth,
  };
}

/**
 * 解析包含 `px / rpx / pt / dp / vp / %` 或纯数字（含 0）的长度字符串。
 */
export function parseSurfaceLength(/** @type {any} */ raw, fallbackUnit = 'px') {
  if (raw === null || raw === undefined) return null;
  const text = String(raw).trim();
  if (!text) return null;
  const match = SINGLE_LENGTH_RE.exec(text);
  if (!match) return null;
  const value = Number(match[1]);
  if (!Number.isFinite(value)) return null;
  const rawUnit = match[2] ? match[2].toLowerCase() : '';
  if (rawUnit && !LENGTH_UNIT_SET.has(rawUnit)) return null;
  const unit = rawUnit || normalizeUnit(fallbackUnit, 'px');
  return { value, unit, raw: text };
}

/**
 * 格式化多端长度值（默认保留 1 位有效小数）。
 */
export function formatSurfaceLength(/** @type {any} */ value, unit = 'px', /** @type {any} */ { precision = 1 } = {}) {
  const num = Number(value);
  if (!Number.isFinite(num)) return '';
  const factor = 10 ** Math.max(0, precision);
  const rounded = Math.round(num * factor) / factor;
  const normalizedUnit = normalizeUnit(unit, 'px');
  return `${Object.is(rounded, -0) ? 0 : rounded}${normalizedUnit}`;
}

/**
 * 按方向与步长增减多端长度值，保留原单位并遵守边界。
 */
export function stepSurfaceLength(/** @type {any} */ raw, /** @type {any} */ direction, /** @type {any} */ { shift = false, defaultUnit = 'px', min, max, precision = 1 } = {}) {
  const parsed = parseSurfaceLength(raw, defaultUnit);
  if (!parsed) return null;
  const cfg = UNIT_STEPS[parsed.unit] ?? UNIT_STEPS.px;
  const delta = (direction < 0 ? -1 : 1) * (shift ? cfg.shift : cfg.step);
  let next = parsed.value + delta;
  if (min != null) next = Math.max(min, next);
  if (max != null) next = Math.min(max, next);
  return formatSurfaceLength(next, parsed.unit, { precision });
}

/**
 * 在检查器中把带单位的长度字符串换算到目标多端单位。
 */
export function convertInspectorValue(/** @type {any} */ raw, /** @type {any} */ targetUnit, /** @type {any} */ viewport = undefined) {
  const parsed = parseSurfaceLength(raw, targetUnit);
  if (!parsed) return null;
  const dst = normalizeUnit(targetUnit, 'px');
  if (parsed.unit === '%' || dst === '%') return parsed.unit === dst ? parsed.raw : null;
  const converted = convertSurfaceUnit(parsed.value, parsed.unit, dst, viewport);
  return formatSurfaceLength(converted, dst);
}

/**
 * 将 `rpx / pt / dp / vp` 逻辑单位替换为等价占位 `px`，仅用于 `CSS.supports` 合法性探测。
 */
export function adaptValueForCssSupports(/** @type {any} */ value) {
  return String(value ?? '').replace(LENGTH_TOKEN_RE, '$1px');
}

/**
 * 校验样式值（兼容 CSS 标准值与小程序 `rpx` / 原生 `pt / dp / vp` 多端逻辑单位）。
 */
export function isValidSurfaceStyleValue(/** @type {any} */ prop, /** @type {any} */ value, /** @type {any} */ { cssSupports = null } = {}) {
  if (typeof value !== 'string') return false;
  const text = value.trim();
  if (!text) return false;
  if (DANGEROUS_VALUE_RE.test(value)) return false;
  if (/\bvar\s*\(/i.test(text) && !SAFE_VAR_RE.test(text)) return false;

  const adapted = adaptValueForCssSupports(text);
  const cssProp = String(prop ?? '').replace(/[A-Z]/g, letter => '-' + letter.toLowerCase());
  const supportsFn = cssSupports ?? (typeof globalThis.CSS?.supports === 'function' ? globalThis.CSS.supports.bind(globalThis.CSS) : null);
  if (supportsFn) {
    return Boolean(supportsFn(cssProp, adapted));
  }
  return Boolean(parseSurfaceLength(text) || SAFE_VAR_RE.test(text));
}

/**
 * 判断输入值是否携带非 `px` 的多端逻辑单位（`rpx / pt / dp / vp`）。
 */
export function hasNativeSurfaceUnit(/** @type {any} */ value) {
  return LENGTH_TOKEN_TEST_RE.test(String(value ?? ''));
}

/**
 * 构建指定端类型的预设字号/行高选项列表（自动附加单位后缀）。
 */
export function buildUnitPresets(/** @type {any} */ numbers, unit = 'px') {
  const normalizedUnit = normalizeUnit(unit, 'px');
  return numbers.map((/** @type {any} */ num) => ({ value: `${num}${normalizedUnit}`, label: String(num) }));
}
