// @ts-check
import React from 'react';
import { reducedMotion } from './motion';
import './miyoo-status-ring.css';

export const STATUS_RING_STATUSES = Object.freeze([
  'idle',
  'hover',
  'working',
  'needs-you',
  'done',
  'error',
  'offline',
]);

export const STATUS_RING_VARIANTS = Object.freeze([
  'pill',
  'expanded',
  'pin',
]);

const STATUS_SET = new Set(STATUS_RING_STATUSES);
const VARIANT_SET = new Set(STATUS_RING_VARIANTS);

export function normalizeStatusRingStatus(/** @type {any} */ status) {
  return STATUS_SET.has(status) ? status : 'idle';
}

export function normalizeStatusRingVariant(/** @type {any} */ variant) {
  return VARIANT_SET.has(variant) ? variant : 'pill';
}

/**
 * 全站统一唯一光效环组件 `MiyooStatusRing`：
 * 基于 `@property` 角度驱动的 4 段式丝绸 `conic-gradient` 渐变光环语言，通过粗细、4 段语义色彩与匀速流转区分状态，
 * 统一驱动悬浮球（pill）、展开容器细边（expanded）与统一头像气泡外环（pin），严禁叠加第二套光效或闪烁动画。
 */
export function MiyooStatusRing(/** @type {any} */ {
  status = 'idle',
  variant = 'pill',
  size = null,
  reduced = undefined,
  className = '',
  label = null,
  style = null,
  ...rest
}) {
  const resolvedStatus = normalizeStatusRingStatus(status);
  const resolvedVariant = normalizeStatusRingVariant(variant);
  const isReduced = typeof reduced === 'boolean' ? reduced : Boolean(reducedMotion());
  const decorative = !label;
  const mergedClass = ['miyoo-status-ring', className].filter(Boolean).join(' ');
  const sizeNumber = Number.isFinite(Number(size)) && Number(size) > 0 ? Number(size) : null;
  const mergedStyle = sizeNumber !== null
    ? { ...(style ?? null), '--miyoo-ring-size': `${sizeNumber}px` }
    : (style ?? undefined);

  return (
    <span
      {...rest}
      className={mergedClass}
      style={mergedStyle}
      role={decorative ? undefined : 'status'}
      aria-label={decorative ? undefined : label}
      aria-hidden={decorative ? 'true' : undefined}
      data-miyoo-status-ring="true"
      data-status={resolvedStatus}
      data-variant={resolvedVariant}
      data-reduced-motion={isReduced ? 'true' : undefined}
    />
  );
}
