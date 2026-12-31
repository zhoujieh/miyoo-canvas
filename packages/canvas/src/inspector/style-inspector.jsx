// @ts-check
import React, { useEffect, useId, useRef, useState } from 'react';
import { Glyph } from '../ui/icons';
import { Button, HStack, IconButton, Popover, Selector, StackItem, Text, VStack } from '../ui/controls';
import { colorProperties, elementDraft, styleGroups } from './style-handoff-model.mjs';

import { AxisInput, ColorField, CssInput, FourSideRow, InspectorField, InspectorSection, isTransparentColor, numericValue, parseFourSides, prefixIcon, stepNumericValue, Swatch } from './canvas-inspector-controls';
import { InspectorPanel } from './inspector-panel';
import { TokenPicker, tokenGroups, tokenReference } from './token-picker';
import { changedFields, defaultInspectorGroups } from '../ui/panel-state.mjs';
import { usePanelState } from '../ui/use-panel-state';
import { Field, Segmented } from '../ui';
import { SlidingHighlightPill, useListSlidingHighlight } from '../ui/sliding-highlight';
import { safeRandomUUID } from '@miyoo/schema/uuid';
import { buildUnitPresets, parseSurfaceLength } from './surface-unit-model.mjs';
import { FrameAutoSaveBadge, FrameTextEditor } from '../frame/frame-text-editor';

const weights = ['100','200','300','400','500','600','700','800','900'];
const fontSizePresets = ['10', '11', '12', '13', '14', '15', '16', '18', '20', '24', '28', '32', '36', '48', '64'];
const lineHeightNumbers = ['16', '20', '22', '24', '28', '32', '36', '40', '48'];
const alignments = [
  ['start', '左对齐', 'AlignLeft'],
  ['center', '居中对齐', 'AlignCenter'],
  ['end', '右对齐', 'AlignRight'],
  ['justify', '两端对齐', 'AlignJustify'],
];
function fieldMark(/** @type {any} */ mark) {
  return <span className="astryx-icon ui-field-mark" aria-hidden="true">{mark}</span>;
}

function NumberField(/** @type {any} */ { item, onChange, icon, min, max, defaultUnit = 'px' }) {
  if (!item) return null;
  const opacity = item.property === 'opacity';
  const rawValue = item.property === 'letterSpacing' && item.value === 'normal' ? `0${defaultUnit}` : item.value;
  const parsed = parseSurfaceLength(rawValue, opacity ? '' : defaultUnit);
  const unit = opacity ? (rawValue.endsWith('%') ? '%' : '') : (parsed?.unit ?? defaultUnit);
  const numeric = opacity
    ? numericValue(rawValue, rawValue.endsWith('%') ? '%' : '')
    : (parsed?.value ?? null);
  const keyword = /** @type {Record<string, string>} */ ({ normal: '常规', auto: '自动' })[rawValue];
  if (numeric === null && !keyword) return <CssInput item={item} icon={icon} onChange={onChange} />;
  const displayUnit = !keyword && (opacity || unit !== 'px') ? (opacity ? '%' : unit) : null;
  return <AxisInput icon={icon} label={item.label} units={displayUnit} disabled={item.disabled}
    value={opacity && !rawValue.endsWith('%') ? /** @type {number} */ (numeric) * 100 : numeric} placeholder={keyword}
    min={min} max={opacity ? 100 : max} targetKey={item.targetKey}
    onChange={(/** @type {any} */ next, /** @type {any} */ group) => onChange(opacity ? String(next / 100) : next + unit, group)} />;
}

const paddingSides = [
  { label: '上内边距', icon: fieldMark('上') },
  { label: '右内边距', icon: fieldMark('右') },
  { label: '下内边距', icon: fieldMark('下') },
  { label: '左内边距', icon: fieldMark('左') },
];
const radiusSides = [
  { label: '左上圆角', icon: fieldMark('↖'), index: 0 },
  { label: '右上圆角', icon: fieldMark('↗'), index: 1 },
  { label: '左下圆角', icon: fieldMark('↙'), index: 3 },
  { label: '右下圆角', icon: fieldMark('↘'), index: 2 },
];
const borderSides = [
  { label: '上边框宽度', icon: fieldMark('上') },
  { label: '右边框宽度', icon: fieldMark('右') },
  { label: '下边框宽度', icon: fieldMark('下') },
  { label: '左边框宽度', icon: fieldMark('左') },
];

function WeightField(/** @type {any} */ { item, onChange }) {
  const value = /** @type {Record<string, string>} */ ({ normal: '400', bold: '700' })[item.value] || item.value;
  const options = weights.includes(value) ? weights : [...weights, value];
  return <StackItem size="fill">
    <Selector label={item.label} isLabelHidden isDisabled={item.disabled} startIcon={prefixIcon('Bold')} size="sm" width="100%" value={value}
      options={options.map(weight => ({ label: weight, value: weight }))} onChange={onChange} />
  </StackItem>;
}

const formatNumber = (/** @type {any} */ value) => String(Number(value.toFixed(1)));
const lineHeightLabel = (/** @type {any} */ value) => value === 'normal' ? '常规' : value.replace(/(?:px|rpx|pt|dp|vp)$/i, '');

function LineHeightField(/** @type {any} */ { item, onChange, defaultUnit = 'px' }) {
  const value = item.value.trim();
  const parsed = parseSurfaceLength(value, defaultUnit);
  const unit = parsed?.unit ?? defaultUnit;
  const presets = [{ value: 'normal', label: '常规' }, ...buildUnitPresets(lineHeightNumbers, unit)];
  const hasPreset = presets.some(option => option.value === value);
  const options = hasPreset
    ? presets
    : [{ value, label: lineHeightLabel(value) }, ...presets];
  return <StackItem size="fill">
    <Selector label={item.label} isLabelHidden isDisabled={item.disabled} startIcon={prefixIcon('ArrowDownUp')} size="sm" width="100%" value={value}
      options={options} onChange={onChange} />
  </StackItem>;
}

function PresetListbox(/** @type {any} */ { label, displayValue, unit, onChange, onClose, inputRef }) {
  const presetHighlight = useListSlidingHighlight({
    itemSelector: '.ui-preset-option',
    enabled: true,
  });
  return (
    <div
      ref={/** @type {any} */ (presetHighlight.containerRef)}
      {...presetHighlight.containerProps}
      data-sliding-pill-owner="self"
      role="listbox"
      tabIndex={0}
      aria-label={label + '预设'}
      className="ui-preset-listbox ui-popover-pill-host"
      onKeyDown={event => {
        const items = /** @type {HTMLElement[]} */ ([...event.currentTarget.querySelectorAll('[role="option"]')]);
        const index = document.activeElement ? items.indexOf(/** @type {HTMLElement} */ (document.activeElement)) : -1;
        if (event.key === 'ArrowDown') {
          event.preventDefault();
          const target = items[index < 0 ? 0 : (index + 1) % items.length];
          target?.focus();
          presetHighlight.highlightElement(target ?? null);
        } else if (event.key === 'ArrowUp') {
          event.preventDefault();
          const target = items[index < 0 ? items.length - 1 : (index - 1 + items.length) % items.length];
          target?.focus();
          presetHighlight.highlightElement(target ?? null);
        } else if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          if (index >= 0) items[index].click();
        }
      }}
    >
      <SlidingHighlightPill pillProps={presetHighlight.pillProps} />
      {fontSizePresets.map(preset => {
        const selected = displayValue === preset;
        return (
          <div
            key={preset}
            role="option"
            tabIndex={-1}
            aria-selected={selected}
            className="ui-preset-option"
            onClick={() => {
              onChange(preset, preset + unit);
              onClose();
              inputRef.current?.focus();
            }}
          >
            <span>{preset}</span>
            {selected && <Glyph name="Check" />}
          </div>
        );
      })}
    </div>
  );
}

function FontSizeField(/** @type {any} */ { item, onChange, defaultUnit = 'px' }) {
  const parsed = parseSurfaceLength(item.value, defaultUnit);
  const unit = parsed?.unit ?? defaultUnit;
  const numeric = parsed?.value ?? null;
  const displayValue = numeric === null ? '' : formatNumber(numeric);
  const [draft, setDraft] = useState(displayValue);
  const [open, setOpen] = useState(false);
  const interaction = useRef(/** @type {any} */ (null));
  const lastTarget = useRef(item.targetKey);
  const inputRef = useRef(/** @type {any} */ (null));
  const inputId = useId();
  useEffect(() => {
    if (lastTarget.current !== item.targetKey) {
      lastTarget.current = item.targetKey;
      interaction.current = null;
      setDraft(displayValue);
    } else if (!interaction.current) {
      setDraft(displayValue);
    }
  }, [displayValue, item.targetKey]);
  if (numeric === null) return <CssInput item={item} icon={fieldMark('Aa')} onChange={onChange} />;

  function commitText(/** @type {any} */ text) {
    const nextParsed = parseSurfaceLength(text.trim(), unit);
    if (!nextParsed || nextParsed.value < 0) {
      setDraft(displayValue);
      return;
    }
    const next = formatNumber(nextParsed.value);
    const nextUnit = nextParsed.unit;
    setDraft(next);
    if (next === displayValue && nextUnit === unit) return;
    const result = onChange(next + nextUnit, interaction.current);
    if (result && typeof result.then === 'function') {
      result.then((/** @type {any} */ ok) => {
        if (ok === false && !interaction.current) setDraft(displayValue);
      }, () => {
        if (!interaction.current) setDraft(displayValue);
      });
    }
  }

  function onKeyDown(/** @type {any} */ event) {
    if (item.disabled) return;
    if (event.key === 'Enter') {
      event.preventDefault();
      commitText(event.currentTarget.value);
      return;
    }
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
    event.preventDefault();
    const raw = Number(event.currentTarget.value);
    const base = event.currentTarget.value.trim() !== '' && Number.isFinite(raw) ? raw : numeric;
    const next = stepNumericValue(base, event.key === 'ArrowUp' ? 1 : -1, { shift: event.shiftKey, min: 0 });
    const formatted = formatNumber(next);
    setDraft(formatted);
    onChange(formatted + unit, interaction.current);
  }

  return <StackItem size="fill">
    <Field icon={fieldMark('Aa')} unit={unit !== 'px' ? unit : undefined} className="ui-field-combo">
      <label className="ui-sr-only astryx-screen-reader-only" htmlFor={inputId}>{item.label}</label>
      <input ref={inputRef} id={inputId} type="text" inputMode="decimal" role="spinbutton"
        aria-valuemin={0} aria-valuenow={numeric} value={draft} disabled={item.disabled}
        onChange={event => setDraft(event.target.value)}
        onFocus={() => { interaction.current = safeRandomUUID(); }}
        onBlur={event => {
          commitText(event.currentTarget.value);
          interaction.current = null;
        }}
        onKeyDown={onKeyDown} />
      <Popover label={item.label + '预设'} placement="below" alignment="end" width={112} padding={1}
        isOpen={open} onOpenChange={setOpen}
        content={open && (
          <PresetListbox
            label={item.label}
            displayValue={displayValue}
            unit={unit}
            inputRef={inputRef}
            onClose={() => setOpen(false)}
            onChange={(/** @type {string} */ preset, /** @type {string} */ nextValue) => {
              setDraft(preset);
              onChange(nextValue);
            }}
          />
        )}>
        <IconButton size="sm" variant="ghost" label={'选择' + item.label + '预设'} isDisabled={item.disabled}
          className="ui-field-dropdown-trigger" icon={<Glyph name="ChevronDown" />} />
      </Popover>
    </Field>
  </StackItem>;
}

function AlignmentField(/** @type {any} */ { item, onChange }) {
  const value = /** @type {Record<string, string>} */ ({ left: 'start', right: 'end' })[item.value] || item.value;
  if (!alignments.some((/** @type {any} */ [candidate]) => candidate === value)) return <CssInput item={item} icon="AlignLeft" onChange={onChange} />;
  return <StackItem size="fill">
    <Segmented shape="rounded" label={item.label} layout="fill" value={value} isDisabled={item.disabled} onChange={onChange}
      options={alignments.map((/** @type {any} */ [value, label, icon]) => ({ value, label, icon }))} />
  </StackItem>;
}

const numbers = /** @type {Record<string, any>} */ ({
  left: { icon: fieldMark('X') }, top: { icon: fieldMark('Y') }, width: { icon: fieldMark('W'), min: 0 }, height: { icon: fieldMark('H'), min: 0 },
  margin: { icon: 'SquareDashed' }, gap: { icon: 'BetweenHorizontalStart', min: 0 },
  opacity: { icon: 'Square', min: 0, max: 100 }, borderRadius: { icon: 'Scan', min: 0 },
  letterSpacing: { icon: 'ArrowLeftRight' }, borderWidth: { icon: 'Square', min: 0 },
});
const span2Properties = new Set(['textAlign', ...colorProperties]);
const fieldIcons = /** @type {Record<string, any>} */ ({ margin: 'SquareDashed', padding: 'SquareSquare', fontWeight: 'Bold', fontSize: fieldMark('Aa'),
  lineHeight: 'ArrowDownUp', textAlign: 'AlignLeft',
  color: 'Type', backgroundColor: 'PaintBucket', fill: 'Palette', borderColor: 'Square', stroke: 'SquareDashed' });

const columnPairs = /** @type {Record<string, any>} */ ({
  位置: [["left", "top"]],
  布局: [["width", "height"], ["margin", "gap"]],
  排版: [["fontWeight", "fontSize"], ["lineHeight", "letterSpacing"]],
});

export function StyleSections(/** @type {any} */ { css, element, targetKey, changes, disabled, onChange, onPatch, onRestore, fontFamilyRow = null, surfaceUnit = 'px' }) {
  const effectiveUnit = element?.unit ?? surfaceUnit ?? 'px';
  const [expanded, setExpanded] = usePanelState('miyoo-inspector-groups', defaultInspectorGroups);
  const getValue = (/** @type {any} */ property) => {
    const style = element.styles[property];
    const authored = changes.find((/** @type {any} */ change) => change.prop === property)?.value ?? style.inline;
    return authored || style.computed;
  };
  const applyPatch = onPatch ?? ((/** @type {any} */ patch, /** @type {any} */ group) => {
    for (const [property, value] of Object.entries(patch)) onChange(property, value, group);
  });
  const bind = (/** @type {any} */ property, /** @type {any} */ token) => onChange(property, tokenReference(token));
  const isSvgElement = Boolean(element.isSvgGraphic ?? element.isSvg);
  const hasDirectText = element.hasDirectText !== undefined
    ? Boolean(element.hasDirectText)
    : Boolean(element.text?.trim());
  const hasVisibleBorder = () => {
    if (isSvgElement) return false;
    if (!element.styles?.borderWidth && !element.styles?.borderColor) return false;
    if (element.styles?.border && getValue('border') === 'none') return false;
    const widthValue = element.styles?.borderWidth ? getValue('borderWidth') : '';
    const sides = parseFourSides(widthValue);
    if (sides) return sides.some(side => (side ?? 0) > 0);
    return Boolean(widthValue && widthValue !== '0px');
  };
  const isPropertyVisible = (/** @type {any} */ property) => {
    if (!element.styles?.[property]) return false;
    if (css) return true;
    if (property === 'color') return hasDirectText;
    if (property === 'backgroundColor') return !isTransparentColor(getValue('backgroundColor'));
    if (property === 'fill') return isSvgElement && !isTransparentColor(getValue('fill'));
    if (property === 'stroke') return isSvgElement && !isTransparentColor(getValue('stroke'));
    if (property === 'borderColor' || property === 'borderWidth') return hasVisibleBorder();
    return true;
  };

  return <VStack gap={0} data-testid="selected-element">
    {styleGroups.map((/** @type {any} */ [title, props]) => {
      const available = Object.keys(props).filter(isPropertyVisible);
      if (!available.length) return null;
      const visibleProps = Object.fromEntries(available.map(name => [name, props[name]]));
      const groups = tokenGroups(element.tokens ?? [], visibleProps);
      const changed = changedFields(changes, visibleProps);
      const open = css || expanded.includes(title);
      function field(/** @type {any} */ property, /** @type {any} */ { leadingField = null, singleColumn = false } = {}) {
        if (!isPropertyVisible(property)) return null;
        const style = element.styles[property];
        const value = getValue(property);
        const label = props[property];
        const change = changes.find((/** @type {any} */ candidate) => candidate.prop === property);
        const group = groups.find(candidate => candidate.property === property);
        const token = group?.tokens.find((/** @type {any} */ token) => tokenReference(token) === value);
        const item = { property, label, value, original: change?.before ?? style.computed, disabled, tokens: element.tokens, targetKey };
        const update = (/** @type {any} */ input, /** @type {any} */ interaction) => onChange(property, input, interaction);
        const picker = !css && token && !disabled && <TokenPicker title={label} groups={[group]}
          boundName={token.name} getValue={getValue} onSelect={bind} />;
        if (!css && !picker && property === 'padding') {
          return <FourSideRow key={property} item={item} onChange={update}
            unifiedIcon="SquareSquare" sides={paddingSides} toggleLabel="分别设置内边距" />;
        }
        if (!css && !picker && property === 'borderRadius') {
          return <FourSideRow key={property} item={item} onChange={update}
            unifiedIcon="Scan" sides={radiusSides} toggleLabel="分别设置圆角"
            leadingField={leadingField} keepUnified />;
        }
        if (!css && !picker && property === 'borderWidth') {
          const positionField = <div className="ui-panel-field-cell">
            <Selector label="描边位置" isLabelHidden isDisabled={disabled} size="sm" width="100%" value="inside"
              options={[{ value: 'inside', label: '内部' }]} onChange={() => {}} />
          </div>;
          return <FourSideRow key={property} item={item} onChange={update}
            unifiedIcon="Square" sides={borderSides} toggleLabel="分别设置边框宽度"
            leadingField={positionField} keepUnified />;
        }
        const number = numbers[property];
        const color = colorProperties.has(property);
        const icon = number?.icon ?? fieldIcons[property];
        const removeConfig = !css && (
          property === 'backgroundColor' ? { label: '移除背景色', onClick: () => onChange('backgroundColor', 'transparent') }
            : property === 'fill' ? { label: '移除图形填色', onClick: () => onChange('fill', 'none') }
              : property === 'borderColor' ? { label: '移除边框', onClick: () => applyPatch({ border: 'none', borderColor: null, borderWidth: null }) }
                : null
        );
        if (removeConfig) {
          return <div key={property} className="canvas-inspector-field ui-panel-grid-row">
            <div className="ui-panel-grid-span-2 ui-panel-field-cell">
              {picker && color && <Swatch item={item} previewValue={style.computed} onChange={update} onRestore={onRestore} />}
              {picker || <ColorField item={item} previewValue={style.computed} onChange={update} onRestore={onRestore} />}
            </div>
            <IconButton className="ui-panel-grid-action" size="sm" variant="ghost" isDisabled={disabled}
              label={removeConfig.label} tooltip={removeConfig.label}
              icon={<Glyph name="Minus" />} onClick={removeConfig.onClick} />
          </div>;
        }
        const span = !singleColumn && (span2Properties.has(property) || picker) ? 2 : undefined;
        return <InspectorField key={property} span={span} label={!singleColumn && (picker || !icon) ? label : undefined}>
          {!css && color && picker && <Swatch item={item} previewValue={style.computed} onChange={update} onRestore={onRestore} />}
          {picker || (css ? <CssInput item={item} icon={icon} color={color} onChange={update} />
            : color ? <ColorField item={item} previewValue={style.computed} onChange={update} onRestore={onRestore} />
            : number ? <NumberField item={item} onChange={update} defaultUnit={effectiveUnit} {...number} />
              : property === 'fontWeight' ? <WeightField item={item} onChange={update} />
                : property === 'fontSize' ? <FontSizeField item={item} onChange={update} defaultUnit={effectiveUnit} />
                  : property === 'lineHeight' ? <LineHeightField item={item} onChange={update} defaultUnit={effectiveUnit} />
                    : property === 'textAlign' ? <AlignmentField item={item} onChange={update} />
                      : <CssInput item={item} icon={icon} onChange={update} />)}
        </InspectorField>;
      }
      const borderRadiusToken = !css && !disabled && element.styles?.borderRadius &&
        groups.find(candidate => candidate.property === 'borderRadius')?.tokens
          .find((/** @type {any} */ token) => tokenReference(token) === getValue('borderRadius'));
      const pairAppearance = title === '外观' && !css && !borderRadiusToken &&
        Boolean(element.styles?.borderRadius) && Boolean(parseFourSides(getValue('borderRadius')));
      const pairs = title === '外观' ? (css ? [['opacity', 'borderRadius']] : []) : (columnPairs[title] ?? []);
      const paired = [...pairs.flat(), ...(pairAppearance ? ['opacity'] : [])];
      // 排版首行为字体族预留坑位（fontFamilyRow 默认 null，本期不渲染）。
      const reservedFontFamily = title === '排版' ? fontFamilyRow : null;
      return <InspectorSection key={title} title={title} count={changed.size ? '已改 ' + changed.size : undefined}
        expanded={open} onToggle={css ? undefined : () => setExpanded(open ? expanded.filter((/** @type {any} */ item) => item !== title) : [...expanded, title])}
        action={!disabled && <TokenPicker title={title} groups={groups} getValue={getValue} onSelect={bind} />}>
        {reservedFontFamily}
        {pairs.map((/** @type {any} */ pair) => {
          const items = pair.map((/** @type {any} */ name) => field(name)).filter(Boolean);
          return items.length ? <div key={pair[0]} className="canvas-inspector-columns ui-panel-grid-row">{items}</div> : null;
        })}
        {available.filter(name => !paired.includes(name)).map(name =>
          field(name, name === 'borderRadius' && pairAppearance ? { leadingField: field('opacity', { singleColumn: true }) } : undefined)
        )}
      </InspectorSection>;
    })}
  </VStack>;
}

export function DraftRefresh(/** @type {any} */ { styles }) {
  return styles.refreshed && <HStack className="inspector-fields inspector-feedback" gap={1} align="center" justify="between" wrap="wrap">
    <Text role="status" type="caption" color="secondary">页面已刷新</Text>
    <Button size="sm" label="重新应用草稿" variant="secondary" isLoading={styles.pending} onClick={styles.reapply} />
  </HStack>;
}

export const STYLE_INSPECTOR_TITLE = '直接修改样式';

export function StyleInspector(/** @type {any} */ {
  styles,
  notice,
  onExpandElement = null,
  expandingElement = false,
}) {
  const { frame, element, selectedPage, refreshed, isLocalFrame = false } = styles;
  const target = elementDraft(styles.drafts, selectedPage.sceneId, element.selector, selectedPage.route);
  const canExpand = !isLocalFrame && Boolean(element.expandable && onExpandElement);
  const surfaceUnit = element.unit ?? selectedPage?.unit ?? 'px';
  const targetKey = frame.documentKey + ':' + element.selector;

  return <InspectorPanel title={STYLE_INSPECTOR_TITLE}
    className="canvas-style-inspector" notice={notice} actions={
    (isLocalFrame || styles.sharedCount > 1 || canExpand) && (
      <HStack gap={0.5} align="center">
        {isLocalFrame && <FrameAutoSaveBadge saveState={styles.frameSaveState} />}
        {!isLocalFrame && styles.sharedCount > 1 && (
          <span data-testid="shared-style-count" className="inspector-shared-count">
            {styles.sharedCount}
          </span>
        )}
        {canExpand && (
          <IconButton
            size="sm"
            variant="ghost"
            label="展开为新画板"
            tooltip="展开为新画板"
            data-testid="inspector-expand-board"
            icon={<Glyph name="Sparkles" />}
            isLoading={expandingElement}
            isDisabled={expandingElement || refreshed}
            onClick={() => { void onExpandElement(); }}
          />
        )}
      </HStack>
    )
  }>
    <VStack gap={0} data-testid="element-editor">
      {isLocalFrame ? <FrameTextEditor element={element} targetKey={targetKey} disabled={refreshed} onCommitText={styles.updateFrameNodeText} /> : <DraftRefresh styles={styles} />}
      <StyleSections css={false} element={element} surfaceUnit={surfaceUnit} targetKey={targetKey}
        changes={target?.changes ?? []} disabled={refreshed} onRestore={styles.restore}
        onPatch={(/** @type {any} */ patch, /** @type {any} */ group) => styles.edit(selectedPage, element, patch, false, group)}
        onChange={(/** @type {any} */ property, /** @type {any} */ value, /** @type {any} */ group) => styles.edit(selectedPage, element, { [property]: value }, false, group)} />
    </VStack>
  </InspectorPanel>;
}
