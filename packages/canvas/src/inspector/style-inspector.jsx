import React, { useEffect, useId, useRef, useState } from 'react';
import { Glyph } from '../ui/icons';
import { AgentTargetIcon } from '../agents/agent-status-pill';
import { AgentSendPicker } from '../agents/agent-send-picker';
import { Button, HStack, IconButton, Popover, Selector, StackItem, Text, VStack } from '../ui/controls';
import { colorProperties, elementDraft, styleGroups } from './style-handoff-model.mjs';
import { sameStyleRoute, selectDeliverableItems } from './change-sheet-model.mjs';

import { AxisInput, ColorField, CssInput, FourSideRow, InspectorField, InspectorSection, isTransparentColor, numericValue, parseFourSides, prefixIcon, stepNumericValue, Swatch } from './canvas-inspector-controls';
import { InspectorPanel } from './inspector-panel';
import { TokenPicker, tokenGroups, tokenReference } from './token-picker';
import { changedFields, defaultInspectorGroups } from '../ui/panel-state.mjs';
import { usePanelState } from '../ui/use-panel-state';
import { Field, Segmented } from '../ui';
import { safeRandomUUID } from '@miyoo/schema/uuid';

const weights = ['100','200','300','400','500','600','700','800','900'];
const fontSizePresets = ['10', '11', '12', '13', '14', '15', '16', '18', '20', '24', '28', '32', '36', '48', '64'];
const lineHeightPresets = [
  { value: 'normal', label: '常规' },
  ...['16', '20', '22', '24', '28', '32', '36', '40', '48'].map(size => ({ value: size + 'px', label: size })),
];
const alignments = [
  ['start', '左对齐', 'AlignLeft'],
  ['center', '居中对齐', 'AlignCenter'],
  ['end', '右对齐', 'AlignRight'],
  ['justify', '两端对齐', 'AlignJustify'],
];
function fieldMark(mark) {
  return <span className="astryx-icon ui-field-mark" aria-hidden="true">{mark}</span>;
}

function NumberField({ item, onChange, icon, min, max }) {
  if (!item) return null;
  const opacity = item.property === 'opacity';
  const percent = item.value.endsWith('%');
  const unit = percent ? '%' : 'px';
  const value = item.property === 'letterSpacing' && item.value === 'normal' ? '0px' : item.value;
  const numeric = numericValue(value, opacity && !percent ? '' : unit);
  const keyword = { normal: '常规', auto: '自动' }[value];
  if (numeric === null && !keyword) return <CssInput item={item} icon={icon} onChange={onChange} />;
  const displayUnit = !keyword && (opacity || unit !== 'px') ? (opacity ? '%' : unit) : null;
  return <AxisInput icon={icon} label={item.label} units={displayUnit} disabled={item.disabled}
    value={opacity && !percent ? numeric * 100 : numeric} placeholder={keyword}
    min={min} max={opacity ? 100 : max} targetKey={item.targetKey}
    onChange={(next, group) => onChange(opacity ? String(next / 100) : next + unit, group)} />;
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

function WeightField({ item, onChange }) {
  const value = { normal: '400', bold: '700' }[item.value] || item.value;
  const options = weights.includes(value) ? weights : [...weights, value];
  return <StackItem size="fill">
    <Selector label={item.label} isLabelHidden isDisabled={item.disabled} startIcon={prefixIcon('Bold')} size="sm" width="100%" value={value}
      options={options.map(weight => ({ label: weight, value: weight }))} onChange={onChange} />
  </StackItem>;
}

const formatNumber = value => String(Number(value.toFixed(1)));
const lineHeightLabel = value => value === 'normal' ? '常规' : value.replace(/px$/i, '');

function LineHeightField({ item, onChange }) {
  const value = item.value.trim();
  const hasPreset = lineHeightPresets.some(option => option.value === value);
  const options = hasPreset
    ? lineHeightPresets
    : [{ value, label: lineHeightLabel(value) }, ...lineHeightPresets];
  return <StackItem size="fill">
    <Selector label={item.label} isLabelHidden isDisabled={item.disabled} startIcon={prefixIcon('ArrowDownUp')} size="sm" width="100%" value={value}
      options={options} onChange={onChange} />
  </StackItem>;
}

function FontSizeField({ item, onChange }) {
  const numeric = numericValue(item.value, 'px');
  const displayValue = numeric === null ? '' : formatNumber(numeric);
  const [draft, setDraft] = useState(displayValue);
  const [open, setOpen] = useState(false);
  const interaction = useRef(null);
  const lastTarget = useRef(item.targetKey);
  const inputRef = useRef(null);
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

  function commitText(text) {
    const parsed = numericValue(text.trim(), '') ?? numericValue(text.trim(), 'px');
    if (parsed === null || parsed < 0) {
      setDraft(displayValue);
      return;
    }
    const next = formatNumber(parsed);
    setDraft(next);
    if (next === displayValue) return;
    const result = onChange(next + 'px', interaction.current);
    if (result && typeof result.then === 'function') {
      result.then(ok => {
        if (ok === false && !interaction.current) setDraft(displayValue);
      }, () => {
        if (!interaction.current) setDraft(displayValue);
      });
    }
  }

  function onKeyDown(event) {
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
    onChange(formatted + 'px', interaction.current);
  }

  return <StackItem size="fill">
    <Field icon={fieldMark('Aa')} className="ui-field-combo">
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
        content={open && <div role="listbox" tabIndex={0} aria-label={item.label + '预设'} className="ui-preset-listbox"
          onKeyDown={event => {
            const items = [...event.currentTarget.querySelectorAll('[role="option"]')];
            const index = items.indexOf(document.activeElement);
            if (event.key === 'ArrowDown') {
              event.preventDefault();
              items[index < 0 ? 0 : (index + 1) % items.length]?.focus();
            } else if (event.key === 'ArrowUp') {
              event.preventDefault();
              items[index < 0 ? items.length - 1 : (index - 1 + items.length) % items.length]?.focus();
            } else if (event.key === 'Enter' || event.key === ' ') {
              event.preventDefault();
              if (index >= 0) items[index].click();
            }
          }}>
          {fontSizePresets.map(preset => {
            const selected = displayValue === preset;
            return <div key={preset} role="option" tabIndex={-1} aria-selected={selected}
              data-highlighted={selected || undefined} className="ui-preset-option"
              onClick={() => {
                setDraft(preset);
                onChange(preset + 'px');
                setOpen(false);
                inputRef.current?.focus();
              }}>
              <span>{preset}</span>
              {selected && <Glyph name="Check" />}
            </div>;
          })}
        </div>}>
        <IconButton size="sm" variant="ghost" label={'选择' + item.label + '预设'} isDisabled={item.disabled}
          className="ui-field-dropdown-trigger" icon={<Glyph name="ChevronDown" />} />
      </Popover>
    </Field>
  </StackItem>;
}

function AlignmentField({ item, onChange }) {
  const value = { left: 'start', right: 'end' }[item.value] || item.value;
  if (!alignments.some(([candidate]) => candidate === value)) return <CssInput item={item} icon="AlignLeft" onChange={onChange} />;
  return <StackItem size="fill">
    <Segmented label={item.label} layout="fill" value={value} isDisabled={item.disabled} onChange={onChange}
      options={alignments.map(([value, label, icon]) => ({ value, label, icon }))} />
  </StackItem>;
}

const numbers = {
  left: { icon: fieldMark('X') }, top: { icon: fieldMark('Y') }, width: { icon: fieldMark('W'), min: 0 }, height: { icon: fieldMark('H'), min: 0 },
  margin: { icon: 'SquareDashed' }, gap: { icon: 'BetweenHorizontalStart', min: 0 },
  opacity: { icon: 'Square', min: 0, max: 100 }, borderRadius: { icon: 'Scan', min: 0 },
  letterSpacing: { icon: 'ArrowLeftRight' }, borderWidth: { icon: 'Square', min: 0 },
};
const span2Properties = new Set(['textAlign', ...colorProperties]);
const fieldIcons = { margin: 'SquareDashed', padding: 'SquareSquare', fontWeight: 'Bold', fontSize: fieldMark('Aa'),
  lineHeight: 'ArrowDownUp', textAlign: 'AlignLeft',
  color: 'Type', backgroundColor: 'PaintBucket', fill: 'Palette', borderColor: 'Square', stroke: 'SquareDashed' };

const columnPairs = {
  位置: [["left", "top"]],
  布局: [["width", "height"], ["margin", "gap"]],
  排版: [["fontWeight", "fontSize"], ["lineHeight", "letterSpacing"]],
};

export function StyleSections({ css, element, targetKey, changes, disabled, onChange, onPatch, onRestore, fontFamilyRow = null }) {
  const [expanded, setExpanded] = usePanelState('miyoo-inspector-groups', defaultInspectorGroups);
  const getValue = property => {
    const style = element.styles[property];
    const authored = changes.find(change => change.prop === property)?.value ?? style.inline;
    return authored || style.computed;
  };
  const applyPatch = onPatch ?? ((patch, group) => {
    for (const [property, value] of Object.entries(patch)) onChange(property, value, group);
  });
  const bind = (property, token) => onChange(property, tokenReference(token));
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
    if (sides) return sides.some(side => side > 0);
    return Boolean(widthValue && widthValue !== '0px');
  };
  const isPropertyVisible = property => {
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
    {styleGroups.map(([title, props]) => {
      const available = Object.keys(props).filter(isPropertyVisible);
      if (!available.length) return null;
      const visibleProps = Object.fromEntries(available.map(name => [name, props[name]]));
      const groups = tokenGroups(element.tokens ?? [], visibleProps);
      const changed = changedFields(changes, visibleProps);
      const open = css || expanded.includes(title);
      function field(property, { leadingField = null, singleColumn = false } = {}) {
        if (!isPropertyVisible(property)) return null;
        const style = element.styles[property];
        const value = getValue(property);
        const label = props[property];
        const change = changes.find(candidate => candidate.prop === property);
        const group = groups.find(candidate => candidate.property === property);
        const token = group?.tokens.find(token => tokenReference(token) === value);
        const item = { property, label, value, original: change?.before ?? style.computed, disabled, tokens: element.tokens, targetKey };
        const update = (input, interaction) => onChange(property, input, interaction);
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
            : number ? <NumberField item={item} onChange={update} {...number} />
              : property === 'fontWeight' ? <WeightField item={item} onChange={update} />
                : property === 'fontSize' ? <FontSizeField item={item} onChange={update} />
                  : property === 'lineHeight' ? <LineHeightField item={item} onChange={update} />
                    : property === 'textAlign' ? <AlignmentField item={item} onChange={update} />
                      : <CssInput item={item} icon={icon} onChange={update} />)}
        </InspectorField>;
      }
      const borderRadiusToken = !css && !disabled && element.styles?.borderRadius &&
        groups.find(candidate => candidate.property === 'borderRadius')?.tokens
          .find(token => tokenReference(token) === getValue('borderRadius'));
      const pairAppearance = title === '外观' && !css && !borderRadiusToken &&
        Boolean(element.styles?.borderRadius) && Boolean(parseFourSides(getValue('borderRadius')));
      const pairs = title === '外观' ? (css ? [['opacity', 'borderRadius']] : []) : (columnPairs[title] ?? []);
      const paired = [...pairs.flat(), ...(pairAppearance ? ['opacity'] : [])];
      // 排版首行为字体族预留坑位（fontFamilyRow 默认 null，本期不渲染）。
      const reservedFontFamily = title === '排版' ? fontFamilyRow : null;
      return <InspectorSection key={title} title={title} count={changed.size ? '已改 ' + changed.size : undefined}
        expanded={open} onToggle={css ? undefined : () => setExpanded(open ? expanded.filter(item => item !== title) : [...expanded, title])}
        action={!disabled && <TokenPicker title={title} groups={groups} getValue={getValue} onSelect={bind} />}>
        {reservedFontFamily}
        {pairs.map(pair => {
          const items = pair.map(name => field(name)).filter(Boolean);
          return items.length ? <div key={pair[0]} className="canvas-inspector-columns ui-panel-grid-row">{items}</div> : null;
        })}
        {available.filter(name => !paired.includes(name)).map(name =>
          field(name, name === 'borderRadius' && pairAppearance ? { leadingField: field('opacity', { singleColumn: true }) } : undefined)
        )}
      </InspectorSection>;
    })}
  </VStack>;
}

export function DraftRefresh({ styles }) {
  return styles.refreshed && <HStack className="inspector-fields inspector-feedback" gap={1} align="center" justify="between" wrap="wrap">
    <Text role="status" type="caption" color="secondary">页面已刷新</Text>
    <Button size="sm" label="重新应用草稿" variant="secondary" isLoading={styles.pending} onClick={styles.reapply} />
  </HStack>;
}

export function StyleInspector({
  styles,
  notice,
  changeItems = [],
  agents = [],
  targetAgent = null,
  needsAgentPick = false,
  canCreateSession = false,
  launchContext = null,
  onSelectTargetAgent = null,
  onDirectDispatch,
  onDirectLaunch = null,
  onExpandElement = null,
  expandingElement = false,
}) {
  const [dispatching, setDispatching] = useState(false);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [pickerView, setPickerView] = useState('create');
  const [pickerFocusNonce, setPickerFocusNonce] = useState(0);
  const { frame, element, selectedPage, refreshed } = styles;
  const target = elementDraft(styles.drafts, selectedPage.sceneId, element.selector, selectedPage.route);
  const name = element.text?.trim() || (element.label !== element.tag ? element.label : null) || '所选元素';
  const elementItems = (changeItems ?? []).filter(item =>
    item.kind === 'style'
    && item.sceneId === selectedPage.sceneId
    && item.selector === element.selector
    && sameStyleRoute(item, selectedPage.route)
    && !item.removedFromSource
    && !item.legacyResolved,
  );
  const deliverableIds = selectDeliverableItems({ items: elementItems }).map(item => item.id);
  const hasPendingLocalChanges = Boolean(target?.changes?.some(change => {
    const existing = elementItems.find(item => item.prop === change.prop);
    if (!existing) return true;
    return existing.status === 'pending'
      || Boolean(existing.hasUnverifiedFollowUp)
      || (existing.revision ?? 1) > (existing.deliveredRevision ?? 0)
      || (existing.after ?? '') !== (change.after ?? '');
  }));
  const canDirectDispatch = Boolean(onDirectDispatch) && !refreshed && (deliverableIds.length > 0 || hasPendingLocalChanges);

  const hasWakeable = agents.some(agent => agent?.canWake);
  const canLaunchInline = Boolean(launchContext?.launchState?.available && onDirectLaunch);
  const shouldOpenPopoverOnClick = needsAgentPick && (canLaunchInline || hasWakeable);

  async function handleDirectDispatch(targetAgentOverride = null) {
    if (!canDirectDispatch || dispatching) return;
    const isDomEvent = Boolean(targetAgentOverride?.preventDefault || targetAgentOverride?.nativeEvent);
    const override = isDomEvent ? null : targetAgentOverride;
    const overrideId = typeof override?.agentId === 'string' ? override.agentId : null;
    const createNewSession = Boolean(override?.createNewSession);
    if (!overrideId && !createNewSession && shouldOpenPopoverOnClick) {
      setPickerView(canLaunchInline ? 'create' : 'sessions');
      setPickerFocusNonce(n => n + 1);
      setPickerOpen(true);
      return;
    }
    setDispatching(true);
    try {
      await styles.flush?.();
      await onDirectDispatch({
        sceneId: selectedPage.sceneId,
        route: selectedPage.route,
        selector: element.selector,
        serviceId: selectedPage.serviceId ?? null,
        ...(overrideId ? { targetAgentId: overrideId } : {}),
        ...(createNewSession ? { createNewSession: true } : {}),
      });
    } finally {
      setDispatching(false);
    }
  }

  async function handleConfirmLaunch(launchConfig) {
    if (!canDirectDispatch || !onDirectLaunch) return { ok: false, message: '当前没有可发送的修改' };
    setDispatching(true);
    try {
      return await onDirectLaunch({
        sceneId: selectedPage.sceneId,
        route: selectedPage.route,
        selector: element.selector,
        serviceId: selectedPage.serviceId ?? null,
        launchConfig,
      });
    } finally {
      setDispatching(false);
    }
  }

  const canExpand = Boolean(element.expandable && onExpandElement);

  return <InspectorPanel title={name} subtitle={[element.tag, element.selector].filter(Boolean).join(' · ')}
    className="canvas-style-inspector" notice={notice} actions={
    (styles.sharedCount > 1 || canExpand || onDirectDispatch) && (
      <HStack gap={0.5} align="center">
        {styles.sharedCount > 1 && (
          <span data-testid="shared-style-count" className="inspector-shared-count" style={{ fontSize: 11, fontVariantNumeric: 'tabular-nums', opacity: 0.72, padding: '0 4px' }}>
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
        {onDirectDispatch && (
          <AgentSendPicker
            agents={agents}
            targetAgent={targetAgent}
            canSend={canDirectDispatch && !dispatching}
            placement="below"
            alignment="end"
            open={pickerOpen}
            onOpenChange={setPickerOpen}
            view={pickerView}
            onViewChange={setPickerView}
            focusNonce={pickerFocusNonce}
            preventAnchorCloseOnClick={shouldOpenPopoverOnClick}
            launchState={launchContext?.launchState ?? null}
            currentGroupId={launchContext?.currentGroupId ?? null}
            currentGroupTitle={launchContext?.currentGroupTitle ?? null}
            storage={launchContext?.storage ?? null}
            confirmLabel="新建并发送"
            onSelectAgent={agent => onSelectTargetAgent?.(agent, selectedPage.sceneId)}
            onConfirmLaunch={canLaunchInline ? handleConfirmLaunch : null}
            onCreateSession={canCreateSession ? () => {
              void handleDirectDispatch({ createNewSession: true });
            } : null}
            onSendToAgent={agent => {
              setPickerOpen(false);
              onSelectTargetAgent?.(agent, selectedPage.sceneId);
              void handleDirectDispatch(agent);
            }}>
            <IconButton size="sm" variant="secondary" label="交给 Agent"
              tooltip={hasWakeable || pickerOpen
                ? undefined
                : (targetAgent
                  ? `交给 ${targetAgent.displayName || targetAgent.brandLabel}`
                  : (canCreateSession ? '新建 Agent 会话并发送' : '交给 Agent'))}
              data-testid="inspector-direct-dispatch"
              data-target-agent-id={targetAgent?.agentId || undefined}
              data-target-agent-brand={targetAgent ? (targetAgent.brand || 'fallback') : undefined}
              icon={<AgentTargetIcon agent={targetAgent} size={14} fallback={<Glyph name="SendHorizontal" />} />}
              isLoading={dispatching}
              isDisabled={!canDirectDispatch || dispatching}
              onClick={handleDirectDispatch} />
          </AgentSendPicker>
        )}
      </HStack>
    )
  }>
    <VStack gap={0} data-testid="element-editor">
      <DraftRefresh styles={styles} />
      <StyleSections css={false} element={element} targetKey={frame.documentKey + ':' + element.selector}
        changes={target?.changes ?? []} disabled={refreshed} onRestore={styles.restore}
        onPatch={(patch, group) => styles.edit(selectedPage, element, patch, false, group)}
        onChange={(property, value, group) => styles.edit(selectedPage, element, { [property]: value }, false, group)} />
    </VStack>
  </InspectorPanel>;
}
