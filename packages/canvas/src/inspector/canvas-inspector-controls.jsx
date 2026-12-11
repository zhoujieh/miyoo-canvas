import React, { useEffect, useId, useRef, useState, useSyncExternalStore } from 'react';
import { Glyph } from '../ui/icons';
import { HStack, IconButton, NumberInput, Popover, Slider, StackItem, Text, TextInput, VStack } from '../ui/controls';
import { isStyleValue } from './style-handoff-model.mjs';
import { isLowContrastSwatch } from '../workspace/color-contrast.mjs';
import { themeStore } from '../workspace/theme.mjs';
import { SectionHeader } from '../ui';

import { Collapse } from '../ui/motion';

export function InspectorSection({ title, action, count, expanded = true, onToggle, children }) {
  const id = useId();
  return <section aria-label={title} className="canvas-inspector-section">
      <HStack gap={1} vAlign="center" className="canvas-inspector-section-title">
        <SectionHeader title={title} count={count} expanded={expanded} controls={id} onToggle={onToggle} />
        {action}
      </HStack>
      <Collapse id={id} open={expanded}><VStack gap={1} className="ui-inspector-fields">{children}</VStack></Collapse>
  </section>;
}

export function InspectorField({ label, children, changed }) {
  return <VStack gap={0.5} className="canvas-inspector-field" data-changed={changed || undefined}>
    {label && <Text type="caption" size="sm" color="secondary" maxLines={1}>{label}</Text>}
    <HStack gap={1} vAlign="center">{children}</HStack>
  </VStack>;
}

export function CssInput({ item, icon, color, onChange }) {
  const displayValue = color ? toHex(item.value)?.toUpperCase() ?? item.value : item.value;
  const [draft, setDraft] = useState(displayValue);
  const [invalid, setInvalid] = useState(false);
  const interaction = useRef(null);
  const lastTarget = useRef(item.targetKey);
  useEffect(() => {
    if (lastTarget.current !== item.targetKey) {
      lastTarget.current = item.targetKey;
      interaction.current = null;
      setDraft(displayValue);
      setInvalid(false);
    } else if (!interaction.current) {
      setDraft(displayValue);
      setInvalid(false);
    }
  }, [displayValue, item.targetKey]);
  return <StackItem size="fill">
    <TextInput label={item.label} isLabelHidden startIcon={typeof icon === 'string' ? <Glyph name={icon} /> : icon} size="sm" width="100%" value={draft}
      title={color && displayValue !== item.value ? item.value : undefined}
      placeholder={item.original} statusVariant="tooltip" isDisabled={item.disabled} data-style-property={item.property}
      status={invalid ? { type: 'error', message: '请输入有效的 CSS 值' } : undefined}
      onFocus={() => { interaction.current = crypto.randomUUID(); }}
      onBlur={() => {
        interaction.current = null;
        setDraft(displayValue);
        setInvalid(false);
      }}
      onChange={input => {
        setDraft(input);
        const text = input.trim();
        const token = /^var\((--[a-z\d_-]+)\)$/i.exec(text);
        const resolved = token && item.tokens?.find(({ name }) => name === token[1])?.value;
        const valid = !text || (isStyleValue(item.property, input) &&
          (!token || Boolean(resolved && isStyleValue(item.property, resolved))));
        setInvalid(!valid);
        if (valid) onChange(input.trim() || null, interaction.current);
      }} />
  </StackItem>;
}

export function AxisInput({ icon, label, value, onChange, steppers = false, units = 'px', min, max, step, disabled, placeholder, targetKey }) {
  const interaction = useRef(null);
  useEffect(() => { interaction.current = null; }, [targetKey]);
  return <StackItem size="fill">
    <NumberInput label={label} isLabelHidden startIcon={typeof icon === 'string' ? <Glyph name={icon} /> : icon} size="sm" width="100%"
      value={value} isDisabled={disabled} placeholder={placeholder}
      onChange={next => { if (Number.isFinite(next)) onChange(next, interaction.current); }}
      onFocus={() => { interaction.current = crypto.randomUUID(); }}
      onBlur={() => { interaction.current = null; }}
      hasNumberSteppers={steppers} isWheelEnabled={false}
      formatValue={number => String(Number(number.toFixed(1)))}
      units={units} min={min} max={max} step={step} />
  </StackItem>;
}

export function numericValue(value, unit = 'px') {
  const parsed = /^(-?(?:\d+(?:\.\d+)?|\.\d+))([a-z%]*)$/i.exec(value);
  if (!parsed || (parsed[2] && parsed[2] !== unit) || (!parsed[2] && unit && Number(parsed[1]) !== 0)) return null;
  const result = Number(parsed[1]);
  return Number.isFinite(result) ? result : null;
}

function hexToHsv(hex) {
  const channels = hex.slice(1).match(/../g).map(part => parseInt(part, 16) / 255);
  const [r, g, b] = channels;
  const max = Math.max(r, g, b);
  const span = max - Math.min(r, g, b);
  const h = !span ? 0 : max === r ? ((g - b) / span) % 6 : max === g ? (b - r) / span + 2 : (r - g) / span + 4;
  return { h: (Math.round(h * 60) + 360) % 360, s: max ? Math.round(span * 100 / max) : 0, v: Math.round(max * 100) };
}

function hsvToHex({ h, s, v }) {
  const channel = n => {
    const k = (n + h / 60) % 6;
    return Math.round(255 * (v / 100) * (1 - (s / 100) * Math.max(0, Math.min(k, 4 - k, 1))))
      .toString(16).padStart(2, '0');
  };
  return '#' + channel(5) + channel(3) + channel(1);
}

function toHex(value) {
  if (/^#[\da-f]{6}$/i.test(value)) return value;
  if (/^#[\da-f]{3}$/i.test(value)) return '#' + [...value.slice(1)].map(part => part + part).join('');
  const rgb = /^rgba?\(\s*(\d+),\s*(\d+),\s*(\d+)(?:,\s*[\d.]+)?\s*\)$/.exec(value);
  return rgb ? '#' + rgb.slice(1, 4).map(part => Math.min(255, Number(part)).toString(16).padStart(2, '0')).join('') : undefined;
}

const clamp = n => Math.min(100, Math.max(0, n));

function ColorPicker({ initial, onChange }) {
  const [hsv, setHsv] = useState(() => hexToHsv(initial));
  const [hex, setHex] = useState(initial);
  const committedHex = useRef(initial);
  const drag = useRef(null);
  const hexInteraction = useRef(null);
  const hueInteraction = useRef(null);
  function commit(next, interaction) {
    const color = hsvToHex(next);
    setHsv(next);
    setHex(color);
    committedHex.current = color;
    onChange(color, interaction);
  }
  function track(event) {
    const box = event.currentTarget.getBoundingClientRect();
    if (!box.width || !box.height) return;
    const s = clamp(Math.round((event.clientX - box.left) * 100 / box.width));
    const v = clamp(Math.round(100 - (event.clientY - box.top) * 100 / box.height));
    commit({ ...hsv, s, v }, drag.current);
  }
  function nudge(event) {
    const delta = { ArrowLeft: -2, ArrowRight: 2, ArrowDown: -2, ArrowUp: 2 }[event.key];
    if (!delta) return;
    event.preventDefault();
    const axis = event.key === 'ArrowLeft' || event.key === 'ArrowRight' ? 's' : 'v';
    commit({ ...hsv, [axis]: clamp(hsv[axis] + delta) });
  }
  return <VStack gap={2}>
    <div className="canvas-inspector-color-plane" role="slider" tabIndex={0} aria-label="饱和度与明度"
      aria-valuenow={hsv.s} aria-valuemin={0} aria-valuemax={100}
      aria-valuetext={'饱和度 ' + hsv.s + '%，明度 ' + hsv.v + '%'} onKeyDown={nudge}
      style={{ '--inspector-hue': hsv.h, '--inspector-chroma': hsv.s + '%', '--inspector-lightness': (100 - hsv.v) + '%',
        '--inspector-color': hsvToHex(hsv) }}
      onPointerDown={event => {
        if (event.button !== 0) return;
        drag.current = crypto.randomUUID();
        event.currentTarget.setPointerCapture(event.pointerId);
        track(event);
      }}
      onLostPointerCapture={() => { drag.current = null; }}
      onPointerMove={event => { if (event.currentTarget.hasPointerCapture(event.pointerId)) track(event); }}
    />
    <div onPointerDownCapture={() => { hueInteraction.current = crypto.randomUUID(); }}
      onPointerUpCapture={() => { hueInteraction.current = null; }}
      onPointerCancelCapture={() => { hueInteraction.current = null; }}>
      <Slider label="色相" isLabelHidden min={0} max={360} value={hsv.h} valueDisplay="none"
      onChange={h => commit({ ...hsv, h: h % 360 }, hueInteraction.current)} />
    </div>
    <TextInput label="十六进制色值" isLabelHidden size="sm" value={hex}
      onFocus={() => { hexInteraction.current = crypto.randomUUID(); }}
      onBlur={() => { hexInteraction.current = null; setHex(committedHex.current); }}
      onChange={input => {
      setHex(input);
      if (!/^#?[\da-f]{6}$/i.test(input.trim())) return;
      const value = '#' + input.trim().replace(/^#/, '');
      committedHex.current = value;
      setHsv(hexToHsv(value));
      onChange(value, hexInteraction.current);
    }} />
  </VStack>;
}

export function Swatch({ item, previewValue, onChange, onRestore }) {
  const [open, setOpen] = useState(false);
  const mode = useSyncExternalStore(themeStore.subscribe, themeStore.getSnapshot).mode;
  const value = previewValue ?? (CSS.supports('color', item.value) && !item.value.startsWith('var(')
    ? item.value : item.original);
  const swatch = CSS.supports('color', value) && !value.startsWith('var(') ? value : undefined;
  const lowContrast = swatch && isLowContrastSwatch(swatch, mode);
  return <Popover label={item.label} placement="start" alignment="start" width={248}
    isOpen={open} onOpenChange={setOpen}
    content={open && <VStack gap={3} onKeyDown={event => {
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
