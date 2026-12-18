import React from 'react';
import { Glyph, MorphGlyph } from '../ui/icons';
import { Button, IconButton, Selector } from '../ui/controls';
import { Field, Segmented } from '../ui';
import {
  deviceCategoryLabels,
  devicePresets,
  deviceSelectorCategory,
  listedPresetsForCategory,
} from './devices.mjs';

export const deviceCategories = [
  { value: 'mobile', label: '手机' },
  { value: 'tablet', label: '平板' },
  { value: 'pc', label: 'PC' },
  { value: 'custom', label: '自定义' },
];

export const BOARD_RADIUS_PRESETS = [0, 8, 12, 16, 24, 32, 44, 55];
export const BOARD_DEFAULT_RADIUS_OPTION = ':default';

export function buildBoardRadiusOptions(currentRadius) {
  const values = [...BOARD_RADIUS_PRESETS];
  if (Number.isFinite(currentRadius) && !values.includes(currentRadius)) {
    values.push(currentRadius);
    values.sort((a, b) => a - b);
  }
  return [
    { value: BOARD_DEFAULT_RADIUS_OPTION, label: '默认' },
    ...values.map(value => ({ value: String(value), label: `${value}px` })),
  ];
}

const followDefaultOption = ':follow-default';
const presetName = id => (Object.hasOwn(devicePresets, id) ? devicePresets[id].label : id);
const optionFor = ([id, { w, h }]) => ({ label: `${presetName(id)} · ${w} × ${h}`, value: id });

/**
 * 可复用的画板设备与尺寸选择器（支持 手机/平板/PC/自定义 分段、机型列表、横竖屏图标切换、W/H 编辑、圆角下拉及画布默认设备联动）。
 */
export function DeviceSelector({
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
  canSetAsDefault = false,
  disabled = false,
  readOnly = false,
  onCategory,
  onSelect,
  onOrientation,
  onFollowDefault,
  onSetAsDefault,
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
    ? Object.entries(customDevices).filter(([id]) => !Object.hasOwn(devicePresets, id))
    : [];
  const sections = showDeviceRow ? [
    ...(!followingDefault && onFollowDefault
      ? [{ type: 'section', options: [{ label: '跟随画布默认', value: followDefaultOption }] }]
      : []),
    ...(defaults.length
      ? [{ type: 'section', title: deviceCategoryLabels[category] + '机型', options: defaults.map(optionFor) }]
      : []),
    ...(profile.length ? [{ type: 'section', title: '项目预设', options: profile.map(optionFor) }] : []),
  ] : [];
  const inOptions = showDeviceRow && typeof device === 'string' &&
    (defaults.some(([id]) => id === device) || profile.some(([id]) => id === device));
  const value = inOptions ? device : '';
  const placeholder = devicePlaceholder ?? (typeof device === 'string'
    ? presetName(device)
    : `${Math.round(Number(width) || 0)} × ${Math.round(Number(height) || 0)}`);
  const nextOrientation = orientation === 'landscape' ? 'portrait' : 'landscape';
  const orientationLabel = orientation === 'landscape' ? '切换为竖屏' : '切换为横屏';
  const showFollowAction = !followingDefault && Boolean(onFollowDefault);
  const showDefaultActions = showFollowAction || Boolean(onSetAsDefault);
  const radiusValue = radius === null
    ? BOARD_DEFAULT_RADIUS_OPTION
    : (Number.isFinite(radius) ? String(radius) : '');
  const radiusOptions = buildBoardRadiusOptions(Number.isFinite(radius) ? radius : null);

  return <>
    <Segmented label="设备类别" layout="fill" className="ui-panel-grid-span-2" options={deviceCategories}
      value={category} isDisabled={disabled} onChange={onCategory} />
    {showDeviceRow && <div className="ui-board-device-row ui-panel-grid-span-2">
      <Field icon={<Glyph name="Monitor" />} className="ui-board-select">
        <Selector label="设备尺寸" isLabelHidden size="sm" variant="ghost" width="100%" value={value} options={sections}
          renderValue={option => presetName(option.value)}
          placeholder={placeholder}
          isDisabled={disabled || !sections.length} onChange={next => (next === followDefaultOption ? onFollowDefault?.() : onSelect?.(next))} />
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
        onChange={next => {
          if (next === BOARD_DEFAULT_RADIUS_OPTION) onRadiusSelect(null);
          else if (next !== '') onRadiusSelect(Number(next));
        }}
      />
    </Field>}
    {showDefaultActions && <div className="ui-board-default-actions ui-panel-grid-span-2">
      {showFollowAction && <Button size="sm" variant="ghost" data-board-follow-default="" isDisabled={disabled}
        onClick={onFollowDefault}>跟随画布默认</Button>}
      {onSetAsDefault && <Button size="sm" variant="ghost" data-board-set-default=""
        isDisabled={disabled || !canSetAsDefault} onClick={onSetAsDefault}>设为画布默认</Button>}
    </div>}
  </>;
}
