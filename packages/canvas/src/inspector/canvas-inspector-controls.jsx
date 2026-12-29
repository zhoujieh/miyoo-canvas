// @ts-check
import React, { useEffect, useId, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import { Glyph } from '../ui/icons';
import { HStack, IconButton, NumberInput, Popover, Slider, StackItem, Text, TextInput, VStack } from '../ui/controls';
import { isStyleValue } from './style-handoff-model.mjs';
import { isLowContrastSwatch } from '../workspace/color-contrast.mjs';
import { themeStore } from '../workspace/theme.mjs';
import { Field, SectionHeader } from '../ui';
import { safeRandomUUID } from '@miyoo/schema/uuid';

import { Collapse } from '../ui/motion';

export function InspectorSection(/** @type {any} */ { title, action, count, expanded = true, onToggle, children }) {
  const id = useId();
  return <section aria-label={title} className="canvas-inspector-section">
      <div className="canvas-inspector-section-title ui-panel-grid">
        <SectionHeader title={title} count={count} expanded={expanded} controls={id} onToggle={onToggle} trailingChevron />
        {action}
      </div>
      <Collapse id={id} open={expanded}><div className="ui-inspector-fields ui-panel-grid">{children}</div></Collapse>
  </section>;
}

export function InspectorField(/** @type {any} */ { label, children, span }) {
  return <VStack gap={0.5} className={['canvas-inspector-field', span === 2 && 'ui-panel-grid-span-2'].filter(Boolean).join(' ')}>
    {label && <Text type="caption" size="sm" color="secondary" maxLines={1}>{label}</Text>}
    <HStack gap={1} vAlign="center">{children}</HStack>
  </VStack>;
}

export function prefixIcon(/** @type {any} */ icon) {
  if (!icon) return undefined;
  return <span className="astryx-icon ui-field-prefix" aria-hidden="true">{typeof icon === 'string' ? <Glyph name={icon} /> : icon}</span>;
}

export function CssInput(/** @type {any} */ { item, icon, color, onChange }) {
  const displayValue = color ? toHex(item.value)?.toUpperCase() ?? item.value : item.value;
  const [draft, setDraft] = useState(displayValue);
  const [invalid, setInvalid] = useState(false);
  const interaction = useRef(/** @type {any} */ (null));
  const lastTarget = useRef(item.targetKey);
  const pendingValid = useRef(false);
  useEffect(() => {
    if (lastTarget.current !== item.targetKey) {
      lastTarget.current = item.targetKey;
      interaction.current = null;
      pendingValid.current = false;
      setDraft(displayValue);
      setInvalid(false);
    } else if (!interaction.current) {
      pendingValid.current = false;
      setDraft(displayValue);
      setInvalid(false);
    }
  }, [displayValue, item.targetKey]);
  return <StackItem size="fill">
    <TextInput label={item.label} isLabelHidden startIcon={prefixIcon(icon)} size="sm" width="100%" value={draft}
      title={color && displayValue !== item.value ? item.value : undefined}
      placeholder={item.original} statusVariant="tooltip" isDisabled={item.disabled} data-style-property={item.property}
      status={invalid ? { type: 'error', message: '请输入有效的 CSS 值' } : undefined}
      onFocus={() => { interaction.current = safeRandomUUID(); }}
      onBlur={() => {
        interaction.current = null;
        if (invalid || !pendingValid.current) {
          setDraft(displayValue);
          setInvalid(false);
        }
      }}
      onChange={(/** @type {any} */ input) => {
        setDraft(input);
        const text = input.trim();
        const token = /^var\((--[a-z\d_-]+)\)$/i.exec(text);
        const resolved = token && item.tokens?.find((/** @type {any} */ { name }) => name === token[1])?.value;
        const valid = !text || (isStyleValue(item.property, input) &&
          (!token || Boolean(resolved && isStyleValue(item.property, resolved))));
        setInvalid(!valid);
        pendingValid.current = Boolean(valid && text);
        if (valid) {
          const result = onChange(text || null, interaction.current);
          if (result && typeof result.then === 'function') {
            result.then((/** @type {any} */ ok) => {
              if (ok === false && !interaction.current) {
                pendingValid.current = false;
                setDraft(displayValue);
              }
            }, () => {
              if (!interaction.current) {
                pendingValid.current = false;
                setDraft(displayValue);
              }
            });
          }
        }
      }} />
  </StackItem>;
}

export function stepNumericValue(/** @type {any} */ base, /** @type {any} */ direction, /** @type {any} */ { step = 1, shift = false, min, max } = {}) {
  const amount = shift ? (step < 1 ? 1 : 10) : step;
  let next = Number((base + direction * amount).toFixed(4));
  if (min != null) next = Math.max(min, next);
  if (max != null) next = Math.min(max, next);
  return next;
}

export function AxisInput(/** @type {any} */ { icon, label, value, onChange, units = null, min, max, step = 1, disabled, placeholder, targetKey }) {
  const interaction = useRef(/** @type {any} */ (null));
  const inputRef = useRef(/** @type {any} */ (null));
  const pendingCommits = useRef(0);
  const justCommittedRef = useRef(false);
  const restoreFocusRef = useRef(false);
  const [optimistic, setOptimistic] = useState(/** @type {any} */ (null));
  const [resetEpoch, setResetEpoch] = useState(0);

  const hasPendingCommit = pendingCommits.current > 0;
  const activeOptimistic = optimistic && optimistic.targetKey === targetKey && (hasPendingCommit || Object.is(optimistic.base, value))
    ? optimistic.next
    : null;
  const effectiveValue = activeOptimistic !== null ? activeOptimistic : value;

  useEffect(() => {
    interaction.current = null;
    pendingCommits.current = 0;
    justCommittedRef.current = false;
    setOptimistic(null);
  }, [targetKey]);

  useEffect(() => {
    if (optimistic && pendingCommits.current === 0 && (optimistic.targetKey !== targetKey || !Object.is(optimistic.base, value))) {
      setOptimistic(null);
    }
  }, [optimistic, targetKey, value]);

  useLayoutEffect(() => {
    if (!restoreFocusRef.current) return;
    restoreFocusRef.current = false;
    const input = inputRef.current;
    if (input && document.activeElement !== input) {
      input.focus({ preventScroll: true });
      const end = input.value.length;
      input.setSelectionRange?.(end, end);
    }
  }, [resetEpoch]);

  function commitValue(/** @type {any} */ next, /** @type {any} */ { resetPending = false } = {}) {
    if (!Number.isFinite(next)) return;
    justCommittedRef.current = true;
    setOptimistic({ targetKey, base: value, next });
    if (resetPending) {
      restoreFocusRef.current = true;
      setResetEpoch(epoch => epoch + 1);
    }
    const result = onChange(next, interaction.current);
    if (result && typeof result.then === 'function') {
      pendingCommits.current += 1;
      const finish = () => {
        pendingCommits.current = Math.max(0, pendingCommits.current - 1);
        if (pendingCommits.current === 0) {
          setOptimistic((/** @type {any} */ curr) => (curr && curr.targetKey === targetKey && Object.is(curr.next, next) ? null : curr));
        }
      };
      result.then(finish, finish);
    }
  }

  function onKeyDown(/** @type {any} */ event) {
    if (disabled || !event.shiftKey || event.altKey || event.ctrlKey || event.metaKey) return;
    if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
    event.preventDefault();
    const typed = Number(event.currentTarget.value);
    const base = event.currentTarget.value.trim() !== '' && Number.isFinite(typed)
      ? typed : (Number.isFinite(effectiveValue) ? effectiveValue : 0);
    const next = stepNumericValue(base, event.key === 'ArrowUp' ? 1 : -1, { step, shift: true, min, max });
    commitValue(next, { resetPending: true });
  }

  return <StackItem size="fill">
    <NumberInput key={`${targetKey ?? ''}:${resetEpoch}`} ref={inputRef}
      label={label} isLabelHidden startIcon={prefixIcon(icon)} size="sm" width="100%"
      value={effectiveValue} isDisabled={disabled} placeholder={placeholder}
      onChange={(/** @type {any} */ next) => { commitValue(next); }}
      onEnter={() => {
        if (!justCommittedRef.current) return;
        justCommittedRef.current = false;
        restoreFocusRef.current = true;
        setResetEpoch(epoch => epoch + 1);
      }}
      onFocus={() => {
        if (!interaction.current) interaction.current = safeRandomUUID();
      }}
      onBlur={() => {
        justCommittedRef.current = false;
        if (!restoreFocusRef.current) interaction.current = null;
      }}
      onKeyDown={onKeyDown}
      hasNumberSteppers={false} isWheelEnabled={false}
      formatValue={(/** @type {any} */ number) => String(Number(number.toFixed(1)))}
      units={units} min={min} max={max} step={step} />
  </StackItem>;
}

export function numericValue(/** @type {any} */ value, unit = 'px') {
  const parsed = /^(-?(?:\d+(?:\.\d+)?|\.\d+))([a-z%]*)$/i.exec(value);
  if (!parsed || (parsed[2] && parsed[2] !== unit) || (!parsed[2] && unit && Number(parsed[1]) !== 0)) return null;
  const result = Number(parsed[1]);
  return Number.isFinite(result) ? result : null;
}

function parseFourSideTokens(/** @type {any} */ value) {
  const parts = String(value ?? '').trim().split(/\s+/).filter(Boolean);
  if (!parts.length || parts.length > 4 || parts.includes('/')) return null;
  if (parts.some(part => numericValue(part, 'px') === null)) return null;
  const [first, second = first, third = first, fourth = second] = parts;
  return [first, second, third, fourth];
}

export function parseFourSides(/** @type {any} */ value) {
  const tokens = parseFourSideTokens(value);
  return tokens ? tokens.map(part => numericValue(part, 'px')) : null;
}

export function areFourSidesEqual(/** @type {any} */ values) {
  return values.length === 4 && values[0] === values[1] && values[1] === values[2] && values[2] === values[3];
}

function formatSideValue(/** @type {any} */ value) {
  return typeof value === 'string' ? value : Number(Number(value).toFixed(6)) + 'px';
}

export function formatFourSides(/** @type {any} */ values) {
  const formatted = values.map(formatSideValue);
  const nums = formatted.map((/** @type {any} */ part) => numericValue(part, 'px'));
  if (nums.every((/** @type {any} */ num) => num !== null) && areFourSidesEqual(nums)) {
    return formatted.every((/** @type {any} */ part) => part === formatted[0]) ? formatted[0] : Number(nums[0].toFixed(6)) + 'px';
  }
  return formatted.join(' ');
}

export function updateFourSide(/** @type {any} */ current, /** @type {any} */ index, /** @type {any} */ next) {
  const base = Array.isArray(current) ? current : parseFourSideTokens(current);
  if (!base) return null;
  const updated = [...base];
  updated[index] = formatSideValue(next);
  return updated;
}

export function FourSideRow(/** @type {any} */ { item, onChange, unifiedIcon, sides, toggleLabel, min = 0, leadingField = null, keepUnified = false }) {
  const tokens = parseFourSideTokens(item.value);
  const parsed = tokens ? tokens.map(part => numericValue(part, 'px')) : null;
  const uniform = parsed ? areFourSidesEqual(parsed) : true;
  const [split, setSplit] = useState(() => (parsed ? !uniform : false));
  const lastTarget = useRef(item.targetKey);
  const lastUniform = useRef(uniform);
  const lastValue = useRef(item.value);
  const latestSides = useRef(tokens);

  if (lastTarget.current !== item.targetKey || lastValue.current !== item.value) {
    lastValue.current = item.value;
    latestSides.current = tokens;
  }

  const hasParsed = Boolean(parsed);
  useEffect(() => {
    if (lastTarget.current !== item.targetKey) {
      lastTarget.current = item.targetKey;
      lastUniform.current = uniform;
      setSplit(hasParsed ? !uniform : false);
    } else if (lastUniform.current && !uniform && hasParsed) {
      lastUniform.current = false;
      setSplit(true);
    } else {
      lastUniform.current = uniform;
    }
  }, [item.targetKey, uniform, hasParsed]);

  if (!parsed) {
    return <>
      {leadingField}
      <div className="canvas-inspector-field ui-panel-grid-row">
        <div className="ui-panel-grid-span-2 ui-panel-field-cell">
          <CssInput item={item} icon={unifiedIcon} onChange={onChange} />
        </div>
      </div>
    </>;
  }

  const toggle = <IconButton className="ui-four-side-toggle ui-panel-grid-action" label={toggleLabel} tooltip={toggleLabel}
    size="sm" variant="ghost" aria-pressed={split} isDisabled={item.disabled} icon={<Glyph name="Scan" />}
    onClick={() => setSplit(value => !value)} />;

  const updateSide = (/** @type {any} */ index, /** @type {any} */ next, /** @type {any} */ group) => {
    const updated = updateFourSide(latestSides.current ?? tokens, index, next);
    if (!updated) return;
    latestSides.current = updated;
    return onChange(formatFourSides(updated), group);
  };

  const renderSide = (/** @type {any} */ side, /** @type {any} */ fallbackIndex) => {
    const index = side.index ?? fallbackIndex;
    return <div key={side.label} className="ui-panel-field-cell">
      <AxisInput disabled={item.disabled} icon={side.icon} label={side.label} min={min}
        value={parsed[index]} targetKey={item.targetKey}
        onChange={(/** @type {any} */ next, /** @type {any} */ group) => updateSide(index, next, group)} />
    </div>;
  };

  const unifiedCell = <div className={[!leadingField && 'ui-panel-grid-span-2', 'ui-panel-field-cell'].filter(Boolean).join(' ')}>
    <AxisInput disabled={item.disabled} icon={unifiedIcon} label={item.label} min={min}
      value={uniform ? parsed[0] : undefined} placeholder={uniform ? undefined : '—'}
      targetKey={item.targetKey}
      onChange={(/** @type {any} */ next, /** @type {any} */ group) => {
        const unified = formatSideValue(next);
        latestSides.current = [unified, unified, unified, unified];
        return onChange(formatFourSides(latestSides.current), group);
      }} />
  </div>;

  const unifiedRow = <div className="canvas-inspector-field ui-panel-grid-row" data-four-side={item.property}>
    {leadingField}
    {unifiedCell}
    {toggle}
  </div>;

  if (!split) return unifiedRow;

  if (keepUnified) {
    return <>
      {unifiedRow}
      <div className="canvas-inspector-field ui-panel-grid-row" data-four-side-extra={item.property}>
        {renderSide(sides[0], 0)}
        {renderSide(sides[1], 1)}
      </div>
      <div className="canvas-inspector-field ui-panel-grid-row" data-four-side-extra={item.property}>
        {renderSide(sides[2], 2)}
        {renderSide(sides[3], 3)}
      </div>
    </>;
  }

  return <>
    <div className="canvas-inspector-field ui-panel-grid-row" data-four-side={item.property}>
      {renderSide(sides[0], 0)}
      {renderSide(sides[1], 1)}
      {toggle}
    </div>
    <div className="canvas-inspector-field ui-panel-grid-row" data-four-side-extra={item.property}>
      {renderSide(sides[2], 2)}
      {renderSide(sides[3], 3)}
    </div>
  </>;
}

function hexToHsv(/** @type {any} */ hex) {
  const channels = hex.slice(1).match(/../g).map((/** @type {any} */ part) => parseInt(part, 16) / 255);
  const [r, g, b] = channels;
  const max = Math.max(r, g, b);
  const span = max - Math.min(r, g, b);
  const h = !span ? 0 : max === r ? ((g - b) / span) % 6 : max === g ? (b - r) / span + 2 : (r - g) / span + 4;
  return { h: (Math.round(h * 60) + 360) % 360, s: max ? Math.round(span * 100 / max) : 0, v: Math.round(max * 100) };
}

function hsvToHex(/** @type {any} */ { h, s, v }) {
  const channel = (/** @type {any} */ n) => {
    const k = (n + h / 60) % 6;
    return Math.round(255 * (v / 100) * (1 - (s / 100) * Math.max(0, Math.min(k, 4 - k, 1))))
      .toString(16).padStart(2, '0');
  };
  return '#' + channel(5) + channel(3) + channel(1);
}

function parseAlpha(/** @type {any} */ raw) {
  if (raw === undefined || raw === null || raw === '') return 1;
  const text = String(raw).trim();
  if (text.endsWith('%')) {
    const n = Number(text.slice(0, -1));
    return Number.isFinite(n) ? Math.min(1, Math.max(0, n / 100)) : 1;
  }
  const n = Number(text);
  return Number.isFinite(n) ? Math.min(1, Math.max(0, n)) : 1;
}

export function parseColorParts(/** @type {any} */ value) {
  const text = String(value ?? '').trim();
  if (!text) return null;
  if (text.toLowerCase() === 'transparent') return { hex: '#000000', alpha: 0 };
  if (/^#[\da-f]{3}$/i.test(text)) {
    return { hex: ('#' + [...text.slice(1)].map(p => p + p).join('')).toUpperCase(), alpha: 100 };
  }
  if (/^#[\da-f]{4}$/i.test(text)) {
    const [r, g, b, a] = [...text.slice(1)].map(p => p + p);
    return { hex: ('#' + r + g + b).toUpperCase(), alpha: Math.round((parseInt(a, 16) / 255) * 100) };
  }
  if (/^#[\da-f]{6}$/i.test(text)) return { hex: text.toUpperCase(), alpha: 100 };
  if (/^#[\da-f]{8}$/i.test(text)) {
    return { hex: text.slice(0, 7).toUpperCase(), alpha: Math.round((parseInt(text.slice(7), 16) / 255) * 100) };
  }
  const rgbComma = /^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)(?:\s*,\s*([\d.%]+))?\s*\)$/i.exec(text);
  if (rgbComma) {
    const hex = '#' + rgbComma.slice(1, 4).map(p => Math.min(255, Number(p)).toString(16).padStart(2, '0')).join('');
    return { hex: hex.toUpperCase(), alpha: Math.round(parseAlpha(rgbComma[4]) * 100) };
  }
  const rgbSpace = /^rgba?\(\s*(\d+)\s+(\d+)\s+(\d+)(?:\s*\/\s*([\d.%]+))?\s*\)$/i.exec(text);
  if (rgbSpace) {
    const hex = '#' + rgbSpace.slice(1, 4).map(p => Math.min(255, Number(p)).toString(16).padStart(2, '0')).join('');
    return { hex: hex.toUpperCase(), alpha: Math.round(parseAlpha(rgbSpace[4]) * 100) };
  }
  return null;
}

export function isTransparentColor(/** @type {any} */ value) {
  const text = String(value ?? '').trim().toLowerCase();
  if (!text || text === 'transparent' || text === 'none') return true;
  const parts = parseColorParts(text);
  if (parts) return parts.alpha <= 0;
  const slashZero = /\/\s*0(?:\.0+)?%?\s*\)$/.exec(text);
  return Boolean(slashZero);
}

export function formatColorWithAlpha(/** @type {any} */ hex, /** @type {any} */ alpha) {
  const clamped = Math.min(100, Math.max(0, Math.round(alpha)));
  if (clamped >= 100) return hex;
  const r = parseInt(hex.slice(1, 3), 16);
  const g = parseInt(hex.slice(3, 5), 16);
  const b = parseInt(hex.slice(5, 7), 16);
  return `rgba(${r}, ${g}, ${b}, ${Number((clamped / 100).toFixed(2))})`;
}

function toHex(/** @type {any} */ value) {
  return parseColorParts(value)?.hex;
}

const clamp = (/** @type {any} */ n) => Math.min(100, Math.max(0, n));

function ColorPicker(/** @type {any} */ { initial, onChange }) {
  const [hsv, setHsv] = useState(() => hexToHsv(initial));
  const [hex, setHex] = useState(initial);
  const committedHex = useRef(initial);
  const drag = useRef(/** @type {any} */ (null));
  const hexInteraction = useRef(/** @type {any} */ (null));
  const hueInteraction = useRef(/** @type {any} */ (null));
  function commit(/** @type {any} */ next, /** @type {any} */ interaction) {
    const color = hsvToHex(next);
    setHsv(next);
    setHex(color);
    committedHex.current = color;
    onChange(color, interaction);
  }
  function track(/** @type {any} */ event) {
    const box = event.currentTarget.getBoundingClientRect();
    if (!box.width || !box.height) return;
    const s = clamp(Math.round((event.clientX - box.left) * 100 / box.width));
    const v = clamp(Math.round(100 - (event.clientY - box.top) * 100 / box.height));
    commit({ ...hsv, s, v }, drag.current);
  }
  function nudge(/** @type {any} */ event) {
    const delta = /** @type {Record<string, number>} */ ({ ArrowLeft: -2, ArrowRight: 2, ArrowDown: -2, ArrowUp: 2 })[event.key];
    if (!delta) return;
    event.preventDefault();
    const axis = event.key === 'ArrowLeft' || event.key === 'ArrowRight' ? 's' : 'v';
    commit({ ...hsv, [axis]: clamp(hsv[axis] + delta) }, drag.current);
  }
  return <VStack gap={2}>
    <div className="canvas-inspector-color-plane" role="slider" tabIndex={0} aria-label="饱和度与明度"
      aria-valuenow={hsv.s} aria-valuemin={0} aria-valuemax={100}
      aria-valuetext={'饱和度 ' + hsv.s + '%，明度 ' + hsv.v + '%'} onKeyDown={nudge}
      style={/** @type {any} */ ({ '--inspector-hue': hsv.h, '--inspector-chroma': hsv.s + '%', '--inspector-lightness': (100 - hsv.v) + '%',
        '--inspector-color': hsvToHex(hsv) })}
      onPointerDown={event => {
        if (event.button !== 0) return;
        drag.current = safeRandomUUID();
        event.currentTarget.setPointerCapture(event.pointerId);
        track(event);
      }}
      onLostPointerCapture={() => { drag.current = null; }}
      onPointerMove={event => { if (event.currentTarget.hasPointerCapture(event.pointerId)) track(event); }}
    />
    <div onPointerDownCapture={() => { hueInteraction.current = safeRandomUUID(); }}
      onPointerUpCapture={() => { hueInteraction.current = null; }}
      onPointerCancelCapture={() => { hueInteraction.current = null; }}>
      <Slider label="色相" isLabelHidden min={0} max={360} value={hsv.h} valueDisplay="none"
      onChange={(/** @type {any} */ h) => commit({ ...hsv, h: h % 360 }, hueInteraction.current)} />
    </div>
    <TextInput label="十六进制色值" isLabelHidden size="sm" value={hex}
      onFocus={() => { hexInteraction.current = safeRandomUUID(); }}
      onBlur={() => { hexInteraction.current = null; setHex(committedHex.current); }}
      onChange={(/** @type {any} */ input) => {
      setHex(input);
      if (!/^#?[\da-f]{6}$/i.test(input.trim())) return;
      const value = '#' + input.trim().replace(/^#/, '');
      committedHex.current = value;
      setHsv(hexToHsv(value));
      onChange(value, hexInteraction.current);
    }} />
  </VStack>;
}

const subscribeNoop = () => () => {};
const defaultThemeSnapshot = () => ({ mode: 'light' });

export function Swatch(/** @type {any} */ { item, previewValue, onChange, onRestore }) {
  const [open, setOpen] = useState(false);
  const mode = useSyncExternalStore(
    themeStore?.subscribe ?? subscribeNoop,
    themeStore?.getSnapshot ?? defaultThemeSnapshot,
    themeStore?.getSnapshot ?? defaultThemeSnapshot,
  ).mode;
  const value = previewValue ?? (CSS.supports('color', item.value) && !item.value.startsWith('var(')
    ? item.value : item.original);
  const swatch = CSS.supports('color', value) && !value.startsWith('var(') ? value : undefined;
  const lowContrast = swatch && isLowContrastSwatch(swatch, /** @type {'light' | 'dark'} */ (mode), 1.5, { backdrop: 'control' });
  return <Popover label={item.label} placement="start" alignment="start" width={248}
    isOpen={open} onOpenChange={setOpen}
    content={open && <VStack gap={3} onKeyDown={(/** @type {any} */ event) => {
      if (event.defaultPrevented || event.target.closest('input') || event.altKey ||
          event.metaKey === event.ctrlKey || event.key.toLowerCase() !== 'z') return;
      if (onRestore(event.shiftKey)) {
        event.preventDefault();
        setOpen(false);
      }
    }}>
      <Text type="label" weight="semibold">{item.label}</Text>
      <ColorPicker key={item.targetKey} initial={toHex(value) || '#ffffff'} onChange={onChange} />
    </VStack>}>
    <IconButton size="sm" variant="ghost" isDisabled={item.disabled} label={'选取' + item.label} className="canvas-inspector-swatch"
      data-painted={swatch ? '' : undefined} data-low-contrast={lowContrast ? 'true' : undefined}
      style={swatch ? { '--canvas-swatch-color': swatch } : undefined} />
  </Popover>;
}

const hasExplicitAlpha = (/** @type {any} */ input) => /^rgba\(|^#[\da-f]{4}$|^#[\da-f]{8}$|\/\s*[\d.]+%?\s*\)$|^transparent$/i.test(input.trim());

export function ColorField(/** @type {any} */ { item, previewValue, onChange, onRestore }) {
  const parts = parseColorParts(item.value);
  const displayAlpha = parts ? String(parts.alpha) : '';
  const [alphaDraft, setAlphaDraft] = useState(displayAlpha);
  const alphaId = useId();
  const interaction = useRef(/** @type {any} */ (null));
  const lastTarget = useRef(item.targetKey);
  useEffect(() => {
    if (lastTarget.current !== item.targetKey) {
      lastTarget.current = item.targetKey;
      interaction.current = null;
      setAlphaDraft(displayAlpha);
    } else if (!interaction.current) {
      setAlphaDraft(displayAlpha);
    }
  }, [displayAlpha, item.targetKey]);

  const preserveAlpha = (/** @type {any} */ next, /** @type {any} */ group) => {
    if (next && parts && parts.alpha > 0 && parts.alpha < 100 && !hasExplicitAlpha(next)) {
      const nextParts = parseColorParts(next);
      if (nextParts) {
        onChange(formatColorWithAlpha(nextParts.hex, parts.alpha), group);
        return;
      }
    }
    onChange(next, group);
  };

  function commitAlpha(/** @type {any} */ text) {
    if (!parts) return;
    const raw = text.trim().replace(/%$/, '');
    const parsed = Number(raw);
    if (!raw || !Number.isFinite(parsed)) {
      setAlphaDraft(displayAlpha);
      return;
    }
    const clamped = Math.min(100, Math.max(0, Math.round(parsed)));
    setAlphaDraft(String(clamped));
    onChange(formatColorWithAlpha(parts.hex, clamped), interaction.current);
  }

  function onAlphaKeyDown(/** @type {any} */ event) {
    if (item.disabled || !parts) return;
    if (event.key === 'Enter') {
      event.preventDefault();
      commitAlpha(event.currentTarget.value);
      return;
    }
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
    event.preventDefault();
    const raw = Number(event.currentTarget.value.trim().replace(/%$/, ''));
    const base = event.currentTarget.value.trim() !== '' && Number.isFinite(raw) ? raw : parts.alpha;
    const next = Math.round(stepNumericValue(base, event.key === 'ArrowUp' ? 1 : -1, { shift: event.shiftKey, min: 0, max: 100 }));
    setAlphaDraft(String(next));
    onChange(formatColorWithAlpha(parts.hex, next), interaction.current);
  }

  return <Field className="canvas-inspector-color-field">
    <Swatch item={item} previewValue={previewValue} onChange={preserveAlpha} onRestore={onRestore} />
    <CssInput item={item} icon={undefined} color onChange={preserveAlpha} />
    <div className="canvas-inspector-color-alpha">
      <label className="ui-sr-only astryx-screen-reader-only" htmlFor={alphaId}>{item.label + '不透明度'}</label>
      <input id={alphaId} type="text" inputMode="decimal" role="spinbutton"
        aria-valuemin={0} aria-valuemax={100}
        aria-valuenow={parts?.alpha ?? 100} value={alphaDraft} disabled={item.disabled || !parts}
        onChange={event => setAlphaDraft(event.target.value)}
        onFocus={() => { interaction.current = safeRandomUUID(); }}
        onBlur={event => {
          if (alphaDraft !== displayAlpha) commitAlpha(event.currentTarget.value);
          interaction.current = null;
        }}
        onKeyDown={onAlphaKeyDown} />
      <span className="ui-field-unit" aria-hidden="true">%</span>
    </div>
  </Field>;
}
