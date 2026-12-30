// @ts-check
import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Glyph } from '../ui/icons';
import { DropdownMenu, IconButton, NumberInput } from '../ui/controls';
import {
  clampFontSize,
  FREE_FONT_SIZE_PRESETS,
  MAX_FREE_FONT_SIZE,
  MIN_FREE_FONT_SIZE,
} from './free-elements-model.mjs';
import { canvasAnchorStore } from './canvas-anchor-store.mjs';
import { canvasCameraStore } from './canvas-camera-store.mjs';

const TOOLBAR_HEIGHT = 36;
const TOOLBAR_WIDTH = 188;
const GAP = 8;

/**
 * 解析字号数字框提交值：有效数字经 clampFontSize 规整；无效或空值回退原字号。
 */
export function resolveFontSizeCommit(/** @type {any} */ raw, /** @type {any} */ fallback) {
  const base = clampFontSize(fallback);
  if (raw === null || raw === undefined) return base;
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return base;
    const parsed = Number(trimmed);
    return Number.isFinite(parsed) ? clampFontSize(parsed) : base;
  }
  return Number.isFinite(raw) ? clampFontSize(raw) : base;
}

/**
 * 事件驱动单帧合并测量自由文本元素外框，静止态主线程 0 rAF
 */
function observeFreeTextElementBox(/** @type {any} */ { area, id, cameraStore, anchorStore, onBox }) {
  let frame = /** @type {any} */ (null);
  const measure = () => {
    const plane = area.current;
    const esc = typeof CSS !== 'undefined' && typeof CSS.escape === 'function' ? CSS.escape(id) : String(id);
    const host = plane?.querySelector?.(`[data-element="${esc}"]`);
    if (!host || !plane) return;
    const r = host.getBoundingClientRect();
    const p = plane.getBoundingClientRect();
    const next = {
      left: Math.round(r.left - p.left),
      top: Math.round(r.top - p.top),
      bottom: Math.round(r.bottom - p.top),
      width: Math.round(p.width),
    };
    onBox((/** @type {any} */ old) => (old && old.left === next.left && old.top === next.top
      && old.bottom === next.bottom && old.width === next.width ? old : next));
  };
  const schedule = () => {
    if (frame !== null || typeof requestAnimationFrame !== 'function') return;
    let syncRan = false;
    const id = requestAnimationFrame(() => { syncRan = true; frame = null; measure(); });
    frame = syncRan ? null : id;
  };
  measure();
  const unsubCam = cameraStore?.subscribe?.(schedule);
  const unsubAnc = anchorStore?.subscribe?.(schedule);
  const plane = area.current;
  const esc = typeof CSS !== 'undefined' && typeof CSS.escape === 'function' ? CSS.escape(id) : String(id);
  const host = plane?.querySelector?.(`[data-element="${esc}"]`);
  let lastSig = `${host?.clientWidth ?? 0}x${host?.clientHeight ?? 0}|${plane?.clientWidth ?? 0}x${plane?.clientHeight ?? 0}`;
  const ro = typeof ResizeObserver === 'function' ? new ResizeObserver(() => {
    const nextSig = `${host?.clientWidth ?? 0}x${host?.clientHeight ?? 0}|${plane?.clientWidth ?? 0}x${plane?.clientHeight ?? 0}`;
    if (nextSig !== lastSig) { lastSig = nextSig; schedule(); }
  }) : null;
  if (ro && host) ro.observe(host);
  if (ro && plane) ro.observe(plane);
  if (typeof window !== 'undefined') window.addEventListener('resize', schedule);
  return () => {
    if (frame !== null) cancelAnimationFrame(frame);
    unsubCam?.(); unsubAnc?.(); ro?.disconnect();
    if (typeof window !== 'undefined') window.removeEventListener('resize', schedule);
  };
}

/**
 * 选中文本元素时浮在选中框上方的紧凑字号工具条：减/增步进 + 数值输入 + 常用预设
 * 屏幕坐标定位（不随画布缩放），事件驱动单帧跟随，空间不足时翻到下方
 */
export function FreeTextToolbar(/** @type {any} */ {
  area, id, fontSize, hasFixedWidth = false, onChange, onResetAutoWidth,
  cameraStore = canvasCameraStore, anchorStore = canvasAnchorStore,
}) {
  const [box, setBox] = useState(/** @type {any} */ (null));
  const committedSize = clampFontSize(fontSize);
  const [optimisticSize, setOptimisticSize] = useState(/** @type {any} */ (null));
  const [draftValue, setDraftValue] = useState(/** @type {any} */ (null));
  const [resetEpoch, setResetEpoch] = useState(0);
  const focusedRef = useRef(false);
  const inputHostRef = useRef(/** @type {any} */ (null));
  const size = optimisticSize ?? committedSize;

  useEffect(() => {
    setOptimisticSize(null);
    setDraftValue(null);
    setResetEpoch((/** @type {any} */ epoch) => epoch + 1);
  }, [id, committedSize]);

  useLayoutEffect(
    () => observeFreeTextElementBox({ area, id, cameraStore, anchorStore, onBox: setBox }),
    [area, id, cameraStore, anchorStore],
  );

  if (!box) return null;
  const toolbarWidth = hasFixedWidth ? TOOLBAR_WIDTH + 34 : TOOLBAR_WIDTH;
  const above = box.top - TOOLBAR_HEIGHT - GAP;
  const top = above >= GAP ? above : box.bottom + GAP;
  const left = Math.max(GAP, Math.min(box.left, box.width - toolbarWidth - GAP));
  const keepFocus = (/** @type {any} */ event) => event.preventDefault();

  const applyImmediate = (/** @type {any} */ nextRaw) => {
    const next = clampFontSize(nextRaw);
    setDraftValue(null);
    setOptimisticSize(next);
    setResetEpoch((/** @type {any} */ epoch) => epoch + 1);
    onChange(next);
  };

  const commitDraft = (/** @type {any} */ rawOverride = undefined) => {
    const rawDom = inputHostRef.current?.querySelector?.('input')?.value;
    const source = rawOverride !== undefined ? rawOverride : (rawDom !== undefined ? rawDom : draftValue);
    const next = resolveFontSizeCommit(source, size);
    setDraftValue(null);
    setOptimisticSize(next);
    setResetEpoch((/** @type {any} */ epoch) => epoch + 1);
    if (next !== committedSize) onChange(next);
  };

  const AnyIconButton = /** @type {any} */ (IconButton);
  const AnyNumberInput = /** @type {any} */ (NumberInput);
  const AnyGlyph = /** @type {any} */ (Glyph);
  return <div className="canvas-free-text-toolbar" data-canvas-controls="" data-testid="free-text-toolbar"
    role="toolbar" aria-label="文字字号" style={{ left, top }}
    onPointerDown={(/** @type {any} */ event) => event.stopPropagation()}>
    <AnyIconButton size="sm" variant="ghost" label="减小字号" data-testid="free-text-size-down"
      isDisabled={size <= MIN_FREE_FONT_SIZE} onMouseDown={keepFocus}
      icon={<AnyGlyph name="Minus" size={14} />} onClick={() => applyImmediate(size - 1)} />
    <div ref={inputHostRef} className="canvas-free-text-size" data-testid="free-text-size-input">
      <AnyNumberInput key={`${id}:${resetEpoch}`} size="sm" label="字号" isLabelHidden isIntegerOnly
        value={draftValue ?? size} min={MIN_FREE_FONT_SIZE} max={MAX_FREE_FONT_SIZE}
        step={1} hasNumberSteppers={false}
        onFocus={() => { focusedRef.current = true; }}
        onChange={(/** @type {any} */ value) => {
          if (focusedRef.current) setDraftValue(value);
          else applyImmediate(value);
        }}
        onEnter={() => commitDraft()}
        onBlur={() => {
          focusedRef.current = false;
          commitDraft();
        }}
        onKeyDown={(/** @type {any} */ event) => {
          if (event.key === 'Escape') {
            event.preventDefault();
            event.stopPropagation();
            focusedRef.current = false;
            setDraftValue(null);
            setResetEpoch((/** @type {any} */ epoch) => epoch + 1);
            return;
          }
          if ((event.key === 'ArrowUp' || event.key === 'ArrowDown') && !event.altKey && !event.ctrlKey && !event.metaKey) {
            event.preventDefault();
            const rawDom = inputHostRef.current?.querySelector?.('input')?.value;
            const current = resolveFontSizeCommit(rawDom, size);
            applyImmediate(current + (event.key === 'ArrowUp' ? 1 : -1));
          }
        }} />
    </div>
    <AnyIconButton size="sm" variant="ghost" label="增大字号" data-testid="free-text-size-up"
      isDisabled={size >= MAX_FREE_FONT_SIZE} onMouseDown={keepFocus}
      icon={<AnyGlyph name="Plus" size={14} />} onClick={() => applyImmediate(size + 1)} />
    <DropdownMenu hasChevron={false} placement="below" alignment="end" menuWidth={96}
      renderTrigger={(/** @type {any} */ props) => <AnyIconButton {...props} size="sm" variant="ghost" label="常用字号" data-testid="free-text-size-presets"
        onMouseDown={keepFocus} icon={<AnyGlyph name="ChevronDown" size={14} />} />}
      items={FREE_FONT_SIZE_PRESETS.map((/** @type {any} */ preset) => ({ id: String(preset), label: String(preset), onClick: () => applyImmediate(preset) }))} />
    {hasFixedWidth && <AnyIconButton size="sm" variant="ghost" label="恢复自动宽" data-testid="free-text-auto-width"
      onMouseDown={keepFocus} icon={<AnyGlyph name="ArrowLeftRight" size={14} />}
      onClick={() => onResetAutoWidth?.()} />}
  </div>;
}
