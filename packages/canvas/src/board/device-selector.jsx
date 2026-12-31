// @ts-check
import React from 'react';
import { Glyph as _Glyph, MorphGlyph as _MorphGlyph } from '../ui/icons';
import { IconButton as _IconButton, Selector as _Selector } from '../ui/controls';
import { Field as _Field, Segmented as _Segmented } from '../ui';
import {
  deviceCategoryLabels,
  devicePresets,
  deviceSelectorCategory,
  listedPresetsForCategory,
} from './devices.mjs';

const Glyph = /** @type {any} */ (_Glyph);
const MorphGlyph = /** @type {any} */ (_MorphGlyph);
const IconButton = /** @type {any} */ (_IconButton);
const Selector = /** @type {any} */ (_Selector);
const Field = /** @type {any} */ (_Field);
const Segmented = /** @type {any} */ (_Segmented);

export const deviceCategories = [
  { value: 'mobile', label: '手机' },
  { value: 'tablet', label: '平板' },
  { value: 'pc', label: 'PC' },
  { value: 'custom', label: '自定义' },
];

export const BOARD_RADIUS_PRESETS = [0, 8, 12, 16, 24, 32, 44, 55];
export const BOARD_DEFAULT_RADIUS_OPTION = ':default';

export function buildBoardRadiusOptions(/** @type {any} */ currentRadius) {
  const values = [...BOARD_RADIUS_PRESETS];
  if (Number.isFinite(currentRadius) && !values.includes(currentRadius)) {
    values.push(currentRadius);
    values.sort((/** @type {any} */ a, /** @type {any} */ b) => a - b);
  }
  return [
    { value: BOARD_DEFAULT_RADIUS_OPTION, label: '默认' },
    ...values.map((/** @type {any} */ value) => ({ value: String(value), label: `${value}px` })),
  ];
}

const followDefaultOption = ':follow-default';
const presetName = (/** @type {any} */ id) => (Object.hasOwn(devicePresets, id) ? devicePresets[id].label : id);
const optionFor = (/** @type {any} */ [id, { w, h }]) => ({ label: `${presetName(id)} · ${w} × ${h}`, value: id });

/**
 * 可复用的画板设备与尺寸选择器（支持 手机/平板/PC/自定义 分段、机型列表、横竖屏图标切换、W/H 编辑、圆角下拉及画布默认设备联动）。
 */
export function DeviceSelector(/** @type {any} */ {
  device,
  category: categoryOverride,
  devicePlaceholder,
  widthPlaceholder,
  heightPlaceholder,
  customDevices = {},
  orientation = 'portrait',
  isPc = false,
  orientationLocked = false,
  width,
  height,
  radius,
  radiusPlaceholder,
  hasDraftSize = false,
  followingDefault = true,
  disabled = false,
  readOnly = false,
  onCategory,
  onSelect,
  onOrientation,
  onFollowDefault,
  onWidthChange,
  onHeightChange,
  onWidthBlur,
  onHeightBlur,
  onWidthKeyDown,
  onHeightKeyDown,
  onRadiusSelect,
}) {
  const category = categoryOverride !== undefined
    ? categoryOverride
    : deviceSelectorCategory(device, customDevices, hasDraftSize);
  const showDeviceRow = category !== 'custom';
  const showOrientation = showDeviceRow && category !== 'pc' && !isPc;
  const defaults = showDeviceRow && category ? listedPresetsForCategory(category) : [];
  const profile = showDeviceRow
    ? Object.entries(customDevices).filter((/** @type {any} */ [id]) => !Object.hasOwn(devicePresets, id))
    : [];
  const sections = showDeviceRow ? [
    ...(!followingDefault && onFollowDefault
      ? [{ type: 'section', options: [{ label: '跟随画布默认', value: followDefaultOption }] }]
      : []),
    ...(defaults.length
      ? [{ type: 'section', title: /** @type {Record<string, string>} */ (deviceCategoryLabels)[category] + '机型', options: defaults.map(optionFor) }]
      : []),
    ...(profile.length ? [{ type: 'section', title: '项目预设', options: profile.map(optionFor) }] : []),
  ] : [];
  const inOptions = showDeviceRow && typeof device === 'string' &&
    (defaults.some((/** @type {any} */ [id]) => id === device) || profile.some((/** @type {any} */ [id]) => id === device));
  const value = inOptions ? device : '';
  const placeholder = devicePlaceholder ?? (typeof device === 'string'
    ? presetName(device)
    : `${Math.round(Number(width) || 0)} × ${Math.round(Number(height) || 0)}`);
  const nextOrientation = orientation === 'landscape' ? 'portrait' : 'landscape';
  const orientationLabel = orientation === 'landscape' ? '切换为竖屏' : '切换为横屏';
  const radiusValue = radius === null
    ? BOARD_DEFAULT_RADIUS_OPTION
    : (Number.isFinite(radius) ? String(radius) : '');
  const radiusOptions = buildBoardRadiusOptions(Number.isFinite(radius) ? radius : null);

  return <>
    <Segmented shape="rounded" label="设备类别" layout="fill" className="ui-panel-grid-span-2" options={deviceCategories}
      value={category} isDisabled={disabled} onChange={onCategory} />
    {showDeviceRow && <div className="ui-board-device-row ui-panel-grid-span-2">
      <Field icon={<Glyph name="Monitor" />} className="ui-board-select">
        <Selector label="设备尺寸" isLabelHidden size="sm" variant="ghost" width="100%" value={value} options={sections}
          renderValue={(/** @type {any} */ option) => presetName(option.value)}
          placeholder={placeholder}
          isDisabled={disabled || !sections.length} onChange={(/** @type {any} */ next) => (next === followDefaultOption ? onFollowDefault?.() : onSelect?.(next))} />
      </Field>
      {showOrientation && <IconButton
        className="ui-board-orientation-btn"
        size="sm"
        variant="secondary"
        label={orientationLabel}
        title={orientationLocked ? '当前机型不支持横竖屏切换' : orientationLabel}
        data-orientation={orientation}
        aria-pressed={orientation === 'landscape'}
        icon={<MorphGlyph name={orientation === 'landscape' ? 'RectangleHorizontal' : 'RectangleVertical'} />}
        isDisabled={disabled || orientationLocked}
        onClick={() => onOrientation(nextOrientation)}
      />}
    </div>}
    <div className="ui-board-dimensions ui-panel-grid-row">
      <Field icon={<span aria-hidden="true">W</span>} aria-label="画板宽度" inputMode="decimal" value={width}
        placeholder={widthPlaceholder} readOnly={readOnly} onChange={onWidthChange} onBlur={onWidthBlur} onKeyDown={onWidthKeyDown} />
      <Field icon={<span aria-hidden="true">H</span>} aria-label="画板高度" inputMode="decimal" value={height}
        placeholder={heightPlaceholder} readOnly={readOnly} onChange={onHeightChange} onBlur={onHeightBlur} onKeyDown={onHeightKeyDown} />
    </div>
    {onRadiusSelect && <Field icon={<span aria-hidden="true">R</span>} className="ui-board-select ui-panel-grid-span-2">
      <Selector
        label="画板圆角"
        aria-label="画板圆角"
        isLabelHidden
        size="sm"
        variant="ghost"
        width="100%"
        value={radiusValue}
        placeholder={radiusPlaceholder}
        options={radiusOptions}
        isDisabled={disabled}
        onChange={(/** @type {any} */ next) => {
          if (next === BOARD_DEFAULT_RADIUS_OPTION) onRadiusSelect(null);
          else if (next !== '') onRadiusSelect(Number(next));
        }}
      />
    </Field>}
  </>;
}
