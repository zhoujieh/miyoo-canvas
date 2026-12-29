// @ts-check
import React, { useId, useState } from 'react';
import { Glyph as _Glyph } from '../ui/icons';
import { IconButton as _IconButton, Selector as _Selector, Text as _Text, VStack, redoKeys, undoKeys } from '../ui/controls';
import { sameJson as same } from '../canvas/shared-utils.mjs';
import { ShortcutTooltip as _ShortcutTooltip } from '../workspace/shortcut-tooltip';
import { deviceGeometry, resolveBoardDefaults } from './devices.mjs';
import { DeviceSelector } from './device-selector';
import { Field as _Field } from '../ui';
import { stepNumericValue } from '../inspector/canvas-inspector-controls';

const Glyph = /** @type {any} */ (_Glyph);
const IconButton = /** @type {any} */ (_IconButton);
const Selector = /** @type {any} */ (_Selector);
const Text = /** @type {any} */ (_Text);
const ShortcutTooltip = /** @type {any} */ (_ShortcutTooltip);
const Field = /** @type {any} */ (_Field);

const customProperty = ':custom-property';

export const asText = (/** @type {any} */ value) => (value && typeof value === 'object' ? value.w + ' × ' + value.h : String(value ?? ''));
export const fieldText = (/** @type {any} */ item, /** @type {any} */ key) => (key === 'radius'
  ? asText(item?.radius ?? (typeof item?.device === 'object' ? item.device?.radius : undefined))
  : asText(item?.[key]));

export function deviceValue(/** @type {any} */ text) {
  const size = /^([+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?)\s*[×x]\s*([+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?)$/i.exec(text);
  if (!size) {
    if (text.includes('×')) throw new Error('请输入有效的宽 × 高。');
    return text;
  }
  const [w, h] = size.slice(1).map(Number);
  if (![w, h].every((/** @type {any} */ value) => Number.isFinite(value) && value > 0)) throw new Error('宽和高必须大于 0。');
  return { w, h };
}

export function BoardField(/** @type {any} */ { field, value, onChange, onSelect, onBlur, onKeyDown, pending }) {
  const id = useId();
  const [custom, setCustom] = useState(false);
  const options = field.options && Object.entries(field.options).map((/** @type {any} */ [value, label]) => ({ value, label }));
  const input = <Field icon={field.icon && <Glyph name={field.icon} />} id={id} aria-label={field.label} placeholder={field.placeholder} value={value} readOnly={pending}
    onChange={(/** @type {any} */ event) => onChange(event.target.value)} onBlur={onBlur} onKeyDown={onKeyDown} />;
  if (!options) return input;
  const known = Object.hasOwn(field.options, value);
  return <VStack gap={1}>
    <Field icon={<Glyph name={field.icon} />} className="ui-board-select">
      <Selector label={field.label} aria-label={field.label} isLabelHidden size="sm" variant="ghost" value={!value || known ? value : customProperty}
        width="100%" options={[{ value: '', label: '未设置' }, ...options, { value: customProperty, label: '自定义…' }]}
        isDisabled={pending} onChange={(/** @type {any} */ next) => {
          setCustom(next === customProperty);
          if (next !== customProperty) onSelect(next);
        }} />
    </Field>
    {(custom || (value && !known)) && input}
  </VStack>;
}

export function PropertyForm(/** @type {any} */ { target, item, fields, etag, history, className, children }) {
  const [draft, setDraft] = useState(/** @type {any} */ (null));
  const dirty = Boolean(draft && Object.keys(draft.values).length);

  function change(/** @type {any} */ key, /** @type {any} */ value) {
    setDraft((/** @type {any} */ old) => {
      const base = old?.base ?? { item, etag };
      const values = { ...old?.values };
      if (value === fieldText(base.item, key)) delete values[key];
      else values[key] = value;
      return Object.keys(values).length ? { base, values } : null;
    });
  }

  function clearKey(/** @type {any} */ key) {
    setDraft((/** @type {any} */ old) => {
      if (!old?.values || !Object.hasOwn(old.values, key)) return old;
      const values = { ...old.values };
      delete values[key];
      return Object.keys(values).length ? { ...old, values } : null;
    });
  }

  async function commitTextField(/** @type {any} */ key, /** @type {any} */ raw) {
    if (history.pending) return;
    const trimmed = String(raw ?? '').trim();
    const saved = asText(item[key]);
    if (!trimmed || trimmed === saved) {
      clearKey(key);
      return;
    }
    const base = { item, etag };
    try {
      await history.save(target, { [key]: trimmed }, base);
    } finally {
      clearKey(key);
    }
  }

  async function commitSelectField(/** @type {any} */ key, /** @type {any} */ next) {
    if (history.pending) return;
    clearKey(key);
    const normalized = String(next ?? '').trim() || null;
    const current = item[key] ?? null;
    if (normalized === current) return;
    await history.save(target, { [key]: normalized }, { item, etag });
  }

  async function commitDeviceSize(/** @type {any} */ rawDevice, /** @type {any} */ board) {
    if (history.pending) return;
    if (rawDevice === undefined) return;
    const parts = String(rawDevice).split('×').map((/** @type {any} */ part) => part.trim());
    if (parts.length !== 2 || !parts[0] || !parts[1]) {
      clearKey('device');
      return;
    }
    let parsed;
    try {
      parsed = deviceValue(`${parts[0]} × ${parts[1]}`);
    } catch {
      clearKey('device');
      return;
    }
    if (typeof parsed !== 'object' || !parsed) {
      clearKey('device');
      return;
    }
    if (typeof item.device === 'object' && item.device?.w === parsed.w && item.device?.h === parsed.h) {
      clearKey('device');
      return;
    }
    if (Math.round(board.w) === parsed.w && Math.round(board.h) === parsed.h && typeof item.device === 'object') {
      clearKey('device');
      return;
    }
    const base = { item, etag };
    try {
      await history.save(target, { device: parsed }, base);
    } finally {
      clearKey('device');
    }
  }

  async function submit(/** @type {any} */ event) {
    event.preventDefault();
    if (!dirty || history.pending) return;
    const keys = Object.keys(draft.values);
    for (const key of keys) {
      if (key === 'device') continue;
      await commitTextField(key, draft.values[key]);
    }
  }

  const value = (/** @type {any} */ key) => draft?.values[key] ?? asText(draft?.base.item[key] ?? item[key]);

  function field(/** @type {any} */ key, /** @type {any} */ { span, showLabel } = {}) {
    return <VStack gap={showLabel ? 0.5 : 1} className={span === 2 ? 'ui-panel-grid-span-2' : undefined}>
      {showLabel && <Text type="caption" color="tertiary" maxLines={1}>{fields[key].label}</Text>}
      <BoardField
        field={fields[key]}
        value={value(key)}
        onChange={(/** @type {any} */ next) => change(key, next)}
        onSelect={(/** @type {any} */ next) => { void commitSelectField(key, next); }}
        onBlur={() => {
          if (draft?.values && Object.hasOwn(draft.values, key)) {
            void commitTextField(key, draft.values[key]);
          }
        }}
        onKeyDown={(/** @type {any} */ event) => {
          if (event.nativeEvent.isComposing || event.keyCode === 229) return;
          if (event.key === 'Enter') {
            event.preventDefault();
            if (draft?.values && Object.hasOwn(draft.values, key)) {
              void commitTextField(key, draft.values[key]);
            }
          } else if (event.key === 'Escape' && draft?.values && Object.hasOwn(draft.values, key)) {
            event.stopPropagation();
            clearKey(key);
          }
        }}
        pending={history.pending}
      />
    </VStack>;
  }

  function stepDimension(/** @type {any} */ event, /** @type {any} */ current, /** @type {any} */ apply, /** @type {any} */ { min = 1, max = 4096 } = {}) {
    if (history.pending || event.altKey || event.ctrlKey || event.metaKey) return;
    if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
    event.preventDefault();
    const typed = Number(event.currentTarget.value);
    const base = event.currentTarget.value.trim() !== '' && Number.isFinite(typed) ? typed : Number(current);
    if (!Number.isFinite(base)) return;
    apply(/** @type {any} */ (stepNumericValue)(base, event.key === 'ArrowUp' ? 1 : -1, { shift: event.shiftKey, min, max }));
  }

  function isMatchingEffectiveDefault(/** @type {any} */ { board, data, followingDefault, hasDraftSize }) {
    if (hasDraftSize) return false;
    if (followingDefault) return true;
    const effectiveDefaults = resolveBoardDefaults(item, data.canvas);
    const defaultDevice = effectiveDefaults?.device ?? 'phone';
    const defaultGeometry = deviceGeometry({}, null, effectiveDefaults, data.devices);
    const boardDevice = item.device ?? defaultDevice;
    return same(boardDevice, defaultDevice) && board.device.orientation === defaultGeometry.orientation;
  }

  function device(/** @type {any} */ { board, data, followingDefault, onSelect, onCategory, onOrientation, onRadiusSelect, onFollowDefault }) {
    const raw = draft?.values.device;
    const hasDraftSize = raw !== undefined;
    const [w, h] = raw?.split('×').map((/** @type {any} */ part) => part.trim()) ?? [board.w, board.h];
    const savedRadius = item.radius ?? (typeof item.device === 'object' ? item.device?.radius : undefined);
    const radiusValue = Number.isFinite(savedRadius) ? savedRadius : null;
    const defaultDevice = resolveBoardDefaults(item, data.canvas)?.device ?? 'phone';
    const handleSizeKeyDown = (/** @type {any} */ event, /** @type {any} */ currentVal, /** @type {any} */ applyVal) => {
      if (event.nativeEvent.isComposing || event.keyCode === 229) return;
      if (event.key === 'Enter') {
        event.preventDefault();
        if (raw !== undefined) void commitDeviceSize(raw, board);
        return;
      }
      if (event.key === 'Escape' && raw !== undefined) {
        event.stopPropagation();
        clearKey('device');
        return;
      }
      stepDimension(event, currentVal, applyVal);
    };
    return (
      <DeviceSelector
        device={item.device ?? defaultDevice}
        customDevices={data.devices}
        orientation={board.device.orientation}
        isPc={board.device.isPc}
        orientationLocked={board.device.orientationLocked}
        width={w}
        height={h ?? board.h}
        radius={radiusValue}
        hasDraftSize={hasDraftSize}
        followingDefault={followingDefault}
        disabled={history.pending}
        readOnly={history.pending}
        onCategory={(/** @type {any} */ nextCategory) => onCategory(nextCategory, () => clearKey('device'))}
        onSelect={onSelect}
        onOrientation={onOrientation}
        onRadiusSelect={onRadiusSelect}
        onFollowDefault={() => onFollowDefault(() => clearKey('device'))}
        onWidthChange={(/** @type {any} */ event) => change('device', event.target.value + ' × ' + (h ?? board.h))}
        onHeightChange={(/** @type {any} */ event) => change('device', w + ' × ' + event.target.value)}
        onWidthBlur={() => { if (raw !== undefined) void commitDeviceSize(raw, board); }}
        onHeightBlur={() => { if (raw !== undefined) void commitDeviceSize(raw, board); }}
        onWidthKeyDown={(/** @type {any} */ event) => handleSizeKeyDown(event, w, (/** @type {any} */ next) => change('device', next + ' × ' + (h ?? board.h)))}
        onHeightKeyDown={(/** @type {any} */ event) => handleSizeKeyDown(event, h ?? board.h, (/** @type {any} */ next) => change('device', w + ' × ' + next))}
      />
    );
  }

  return <form className={className} data-board-dirty={dirty || undefined} onSubmit={submit} onKeyDown={(/** @type {any} */ event) => {
    if (event.key === 'Enter' && (event.nativeEvent.isComposing || event.keyCode === 229)) event.preventDefault();
  }}>
    <VStack gap={1}>
      {children({
        field,
        device,
        rawDevice: draft?.values.device,
        clearDeviceDraft: () => clearKey('device'),
        isMatchingEffectiveDefault,
      })}
    </VStack>
  </form>;
}

export function HistoryActions(/** @type {any} */ { history, subject = '属性修改' }) {
  return <>
    <ShortcutTooltip label={'撤销' + subject} shortcut={undoKeys}>
      <IconButton size="sm" variant="ghost" label={'撤销' + subject} aria-keyshortcuts="Meta+Z Control+Z" icon={<Glyph name="Undo2" />}
        isDisabled={history.pending || !history.canUndo} onClick={() => history.restore()} />
    </ShortcutTooltip>
    <ShortcutTooltip label={'重做' + subject} shortcut={redoKeys}>
      <IconButton size="sm" variant="ghost" label={'重做' + subject} aria-keyshortcuts="Meta+Shift+Z Control+Shift+Z" icon={<Glyph name="Redo2" />}
        isDisabled={history.pending || !history.canRedo} onClick={() => history.restore(true)} />
    </ShortcutTooltip>
  </>;
}
