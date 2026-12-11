import React, { useState } from 'react';
import { Glyph } from '../ui/icons';
import { Button, HStack, IconButton, Selector, StackItem, Text, VStack, redoKeys, undoKeys } from '../ui/controls';
import { colorProperties, elementDraft, styleGroups } from './style-handoff-model.mjs';

import { AxisInput, CssInput, InspectorField, InspectorSection, numericValue, Swatch } from './canvas-inspector-controls';
import { InspectorPanel } from './inspector-panel';
import { ShortcutTooltip } from '../workspace/shortcut-tooltip';
import { TokenPicker, tokenGroups, tokenReference } from './token-picker';
import { changedFields, defaultInspectorGroups } from '../ui/panel-state.mjs';
import { usePanelState } from '../ui/use-panel-state';
import { Segmented, EmptyState } from '../ui';

const weights = ['100','200','300','400','500','600','700','800','900'];
const alignments = [
  ['start', '左对齐', 'AlignLeft'],
  ['center', '居中对齐', 'AlignCenter'],
  ['end', '右对齐', 'AlignRight'],
  ['justify', '两端对齐', 'AlignJustify'],
];
function fieldMark(mark) {
  return <span className="astryx-icon ui-field-mark" aria-hidden="true">{mark}</span>;
}

function NumberField({ item, onChange, icon, steppers, min, max }) {
  if (!item) return null;
  const opacity = item.property === 'opacity';
  const percent = item.value.endsWith('%');
  const unit = percent ? '%' : 'px';
  const value = item.property === 'letterSpacing' && item.value === 'normal' ? '0px' : item.value;
  const numeric = numericValue(value, opacity && !percent ? '' : unit);
  const keyword = { normal: '常规', auto: '自动' }[value];
  if (numeric === null && !keyword) return <CssInput item={item} icon={icon} onChange={onChange} />;
  return <AxisInput icon={icon} label={item.label} units={keyword ? null : opacity ? '%' : unit} disabled={item.disabled}
    value={opacity && !percent ? numeric * 100 : numeric} placeholder={keyword} steppers={steppers}
    min={min} max={opacity ? 100 : max} targetKey={item.targetKey}
    onChange={(value, group) => onChange(opacity ? String(value / 100) : value + unit, group)} />;
}

function PaddingRow({ item, onChange, children, changed }) {
  const [perSide, setPerSide] = useState(false);
  const parts = item.value.split(/\s+/);
  const [top, right = top, bottom = top, left = right] = parts;
  const compact = parts.length <= 4 && top === bottom && right === left
    && [top, right].every(part => numericValue(part) !== null);
  const valueFor = (vertical, horizontal) => vertical === horizontal ? vertical : vertical + ' ' + horizontal;
  return <InspectorField changed={changed}>
    {perSide || !compact ? <CssInput item={item} icon="SquareSquare" onChange={onChange} /> : <>
      <AxisInput disabled={item.disabled} icon="ArrowLeftRight" label="水平内边距" min={0} value={numericValue(right)} targetKey={item.targetKey}
        onChange={(value, group) => onChange(valueFor(top, value + 'px'), group)} />
      <AxisInput disabled={item.disabled} icon="ArrowDownUp" label="垂直内边距" min={0} value={numericValue(top)} targetKey={item.targetKey}
        onChange={(value, group) => onChange(valueFor(value + 'px', right), group)} />
    </>}
    {compact && <IconButton className="ui-padding-edit" label="编辑内边距 CSS 值" tooltip="编辑内边距 CSS 值" size="sm"
      variant="ghost" aria-pressed={perSide} icon={<Glyph name="SquareSquare" />}
      onClick={() => setPerSide(value => !value)} />}
    {children}
  </InspectorField>;
}

function WeightField({ item, onChange }) {
  const value = { normal: '400', bold: '700' }[item.value] || item.value;
  const options = weights.includes(value) ? weights : [...weights, value];
  return <StackItem size="fill">
    <Selector label={item.label} isLabelHidden isDisabled={item.disabled} startIcon={<Glyph name="Bold" />} size="sm" width="100%" value={value}
      options={options.map(weight => ({ label: weight, value: weight }))} onChange={onChange} />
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
  gap: { icon: 'BetweenHorizontalStart', min: 0 }, opacity: { icon: 'Square', min: 0 }, borderRadius: { icon: 'Scan', min: 0 },
  fontSize: { icon: fieldMark('Aa'), steppers: true, min: 0 },
  lineHeight: { icon: 'ArrowDownUp', steppers: true, min: 0 },
  letterSpacing: { icon: 'ArrowLeftRight', steppers: true }, borderWidth: { icon: 'Square', min: 0 },
};
const fieldIcons = { margin: 'SquareDashed', padding: 'SquareSquare', fontWeight: 'Bold', textAlign: 'AlignLeft',
  color: 'Type', backgroundColor: 'PaintBucket', fill: 'Palette', borderColor: 'Square', stroke: 'SquareDashed' };

const columnPairs = {
  位置: [["left", "top"]],
  布局: [["width", "height"], ["margin", "gap"]],
  外观: [["opacity", "borderRadius"]],
  排版: [["fontWeight", "fontSize"], ["lineHeight", "letterSpacing"]],
};

function StyleSections({ css, onlyChanges, element, targetKey, changes, disabled, onChange, onRestore }) {
  const [expanded, setExpanded] = usePanelState('miyoo-inspector-groups', defaultInspectorGroups);
  const getValue = property => {
    const style = element.styles[property];
    const authored = changes.find(change => change.prop === property)?.value ?? style.inline;
    return authored || style.computed;
  };
  const bind = (property, token) => onChange(property, tokenReference(token));

  return <VStack gap={0} data-testid="selected-element">
    {onlyChanges && !changes.length && <EmptyState title="暂无已改动字段" />}
    {styleGroups.map(([title, props]) => {
      const available = Object.keys(props).filter(name => element.styles?.[name]);
      if (!available.length) return null;
      const groups = tokenGroups(element.tokens ?? [], props);
      const changed = changedFields(changes, props);
      if (onlyChanges && !changed.size) return null;
      const open = css || onlyChanges || expanded.includes(title);
      function field(property) {
        if (!element.styles?.[property] || (onlyChanges && !changed.has(property))) return null;
        const style = element.styles[property];
        const value = getValue(property);
        const label = props[property];
        const change = changes.find(candidate => candidate.prop === property);
        const group = groups.find(candidate => candidate.property === property);
        const token = group?.tokens.find(token => tokenReference(token) === value);
        const item = { property, label, value, original: change?.before ?? style.computed, disabled, tokens: element.tokens, targetKey };
        const update = (input, interaction) => onChange(property, input, interaction);
        const reset = change && <IconButton size="sm" variant="ghost" label={'还原' + label} tooltip={'还原' + label}
          isDisabled={disabled} icon={<Glyph name="RotateCcw" />} onClick={() => update(null)} />;
        const picker = !css && token && !disabled && <TokenPicker title={label} groups={[group]}
          boundName={token.name} getValue={getValue} onSelect={bind} />;
        if (!css && !picker && property === 'padding') {
          return <PaddingRow key={property} item={item} onChange={update} changed={Boolean(change)}>{reset}</PaddingRow>;
        }
        const number = numbers[property];
        const color = colorProperties.has(property);
        const icon = number?.icon ?? fieldIcons[property];
        return <InspectorField key={property} changed={Boolean(change)} label={picker || !icon ? label : undefined}>
          {!css && color && <Swatch item={item} previewValue={style.computed} onChange={update} onRestore={onRestore} />}
          {picker || (css ? <CssInput item={item} icon={icon} color={color} onChange={update} />
            : number ? <NumberField item={item} onChange={update} {...number} />
              : property === 'fontWeight' ? <WeightField item={item} onChange={update} />
                : property === 'textAlign' ? <AlignmentField item={item} onChange={update} />
                  : <CssInput item={item} icon={color ? undefined : icon} color={color} onChange={update} />)}
          {reset}
        </InspectorField>;
      }
      const pairs = columnPairs[title] ?? [];
      const paired = pairs.flat();
      return <InspectorSection key={title} title={title} count={changed.size ? '已改 ' + changed.size : undefined}
        expanded={open} onToggle={css || onlyChanges ? undefined : () => setExpanded(open ? expanded.filter(item => item !== title) : [...expanded, title])}
        action={!disabled && <TokenPicker title={title} groups={groups} getValue={getValue} onSelect={bind} />}>
        {pairs.map(pair => <HStack key={pair[0]} className="canvas-inspector-columns">{pair.map(field)}</HStack>)}
        {available.filter(name => !paired.includes(name)).map(field)}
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

export function StyleInspector({ styles, notice }) {
  const [css, setCss] = useState(false);
  const [onlyChanges, setOnlyChanges] = useState(false);
  const { frame, element, selectedPage, refreshed, pending } = styles;
  const target = elementDraft(styles.drafts, selectedPage.sceneId, element.selector);
  const redo = styles.canRedo && <ShortcutTooltip label="重做样式修改" shortcut={redoKeys}>
    <IconButton size="sm" variant="ghost" label="重做样式修改" aria-keyshortcuts="Meta+Shift+Z Control+Shift+Z"
      isDisabled={pending} icon={<Glyph name="Redo2" />} onClick={() => styles.restore(true)} />
  </ShortcutTooltip>;
  const name = element.text?.trim() || (element.label !== element.tag ? element.label : null) || '所选元素';
  return <InspectorPanel title={name} subtitle={[element.tag, element.selector].filter(Boolean).join(' · ')}
    className="canvas-style-inspector" notice={notice} actions={
    <IconButton size="sm" variant="ghost" label="编辑 CSS 值" tooltip="编辑 CSS 值" aria-pressed={css}
      icon={<Glyph name="Code" />} onClick={() => setCss(value => !value)} />
  }>
    <VStack gap={0} data-testid="element-editor">
      <DraftRefresh styles={styles} />
      <div className="ui-change-filter">
        <Segmented label="字段筛选" value={onlyChanges ? 'changed' : 'all'} onChange={value => setOnlyChanges(value === 'changed')}
          options={[{ value: 'all', label: '全部字段' }, { value: 'changed', label: '仅看已改动' }]} />
        <ShortcutTooltip label="撤销样式修改" shortcut={undoKeys}>
          <IconButton size="sm" variant="ghost" label="撤销样式修改" aria-keyshortcuts="Meta+Z Control+Z"
            aria-disabled={pending || !styles.canUndo || undefined} icon={<Glyph name="Undo2" />}
            onClick={() => { if (styles.canUndo && !pending) styles.restore(); }} />
        </ShortcutTooltip>
        {redo}
      </div>
      <StyleSections css={css} element={element} targetKey={frame.documentKey + ':' + element.selector} onlyChanges={onlyChanges}
        changes={target?.changes ?? []} disabled={refreshed} onRestore={styles.restore}
        onChange={(property, value, group) => styles.edit(selectedPage, element, { [property]: value }, false, group)} />
    </VStack>
  </InspectorPanel>;
}
