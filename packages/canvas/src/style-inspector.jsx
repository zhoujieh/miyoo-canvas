import React, { useEffect, useRef, useState } from 'react';
import { AlignCenter, AlignJustify, AlignLeft, AlignRight, ArrowDownUp, ArrowLeftRight,
  Code as CodeIcon, MousePointer2, RotateCcw, Scan, Square, SquareSquare } from 'lucide-react';
import { Badge } from '@astryxdesign/core/Badge';
import { Button } from '@astryxdesign/core/Button';
import { Card } from '@astryxdesign/core/Card';
import { Code } from '@astryxdesign/core/Code';
import { EmptyState } from '@astryxdesign/core/EmptyState';
import { HStack, StackItem } from '@astryxdesign/core/Layout';
import { Icon } from '@astryxdesign/core/Icon';
import { IconButton } from '@astryxdesign/core/IconButton';
import { SegmentedControl, SegmentedControlItem } from '@astryxdesign/core/SegmentedControl';
import { Text } from '@astryxdesign/core/Text';
import { Selector } from '@astryxdesign/core/Selector';
import { VStack } from '@astryxdesign/core/VStack';
import { colorProperties, elementDraft, styleGroups } from './style-handoff-model.mjs';

import { AxisInput, CssInput, InspectorField, InspectorSection, numericValue, Swatch } from './canvas-inspector-controls';
import { TokenPicker, tokenGroups, tokenReference } from './token-picker';

const weights = ['100','200','300','400','500','600','700','800','900'];
const alignments = [
  ['start', '左对齐', AlignLeft],
  ['center', '居中对齐', AlignCenter],
  ['end', '右对齐', AlignRight],
  ['justify', '两端对齐', AlignJustify],
];
function fieldMark(mark) {
  return function FieldMark(props) {
    return <svg {...props} viewBox="0 0 16 16" aria-hidden="true">
      <text x="8" y="8" textAnchor="middle" dominantBaseline="central" fill="currentColor"
        fontSize={mark.length === 1 ? 12 : 8}>{mark}</text>
    </svg>;
  };
}

const XMark = fieldMark('X');
const YMark = fieldMark('Y');
const WMark = fieldMark('W');
const HMark = fieldMark('H');
const SizeMark = fieldMark('Aa');
const HeightMark = fieldMark('↕');
const TrackingMark = fieldMark('↔');
const WeightMark = fieldMark('字重');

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
    min={min} max={opacity ? 100 : max}
    onChange={(value, group) => onChange(opacity ? String(value / 100) : value + unit, group)} />;
}

function PaddingRow({ item, onChange, children }) {
  const [perSide, setPerSide] = useState(false);
  const parts = item.value.split(/\s+/);
  const [top, right = top, bottom = top, left = right] = parts;
  const compact = parts.length <= 4 && top === bottom && right === left
    && [top, right].every(part => numericValue(part) !== null);
  const valueFor = (vertical, horizontal) => vertical === horizontal ? vertical : vertical + ' ' + horizontal;
  return <InspectorField label={item.label}>
    {perSide || !compact ? <CssInput item={item} onChange={onChange} /> : <>
      <AxisInput disabled={item.disabled} icon={ArrowLeftRight} label="水平内边距" min={0} value={numericValue(right)}
        onChange={(value, group) => onChange(valueFor(top, value + 'px'), group)} />
      <AxisInput disabled={item.disabled} icon={ArrowDownUp} label="垂直内边距" min={0} value={numericValue(top)}
        onChange={(value, group) => onChange(valueFor(value + 'px', right), group)} />
    </>}
    {compact && <IconButton label="编辑内边距 CSS 值" tooltip="编辑内边距 CSS 值" size="sm"
      variant="ghost" aria-pressed={perSide} icon={<Icon icon={SquareSquare} />}
      onClick={() => setPerSide(value => !value)} />}
    {children}
  </InspectorField>;
}

function WeightField({ item, onChange }) {
  const value = { normal: '400', bold: '700' }[item.value] || item.value;
  const options = weights.includes(value) ? weights : [...weights, value];
  return <StackItem size="fill">
    <Selector label={item.label} isLabelHidden isDisabled={item.disabled} startIcon={WeightMark} size="sm" width="100%" value={value}
      options={options.map(weight => ({ label: weight, value: weight }))} onChange={onChange} />
  </StackItem>;
}

function AlignmentField({ item, onChange }) {
  const value = { left: 'start', right: 'end' }[item.value] || item.value;
  if (!alignments.some(([candidate]) => candidate === value)) return <CssInput item={item} onChange={onChange} />;
  return <StackItem size="fill">
    <SegmentedControl label={item.label} size="sm" layout="fill" value={value} isDisabled={item.disabled} onChange={onChange}>
      {alignments.map(([id, label, icon]) => <SegmentedControlItem key={id} value={id} label={label}
        isLabelHidden icon={<Icon icon={icon} size="sm" />} />)}
    </SegmentedControl>
  </StackItem>;
}

const numbers = {
  left: { icon: XMark }, top: { icon: YMark }, width: { icon: WMark, min: 0 }, height: { icon: HMark, min: 0 },
  gap: { min: 0 }, opacity: { icon: Square, min: 0 }, borderRadius: { icon: Scan, min: 0 },
  fontSize: { icon: SizeMark, steppers: true, min: 0 },
  lineHeight: { icon: HeightMark, steppers: true, min: 0 },
  letterSpacing: { icon: TrackingMark, steppers: true }, borderWidth: { min: 0 },
};

function StyleSections({ css, element, changes, disabled, onChange, onRestore }) {
  const getValue = property => {
    const style = element.styles[property];
    const authored = changes.find(change => change.prop === property)?.value ?? style.inline;
    return authored || style.computed;
  };
  const bind = (property, token) => onChange(property, tokenReference(token));

  return <VStack gap={0} className="canvas-style-inspector">
    {styleGroups.map(([title, props]) => {
      const groups = tokenGroups(element.tokens ?? [], props);
      function field(property) {
        const style = element.styles[property];
        const value = getValue(property);
        const label = props[property];
        const change = changes.find(candidate => candidate.prop === property);
        const group = groups.find(candidate => candidate.property === property);
        const token = group?.tokens.find(token => tokenReference(token) === value);
        const item = { property, label, value, original: change?.before ?? style.computed, disabled, tokens: element.tokens };
        const update = (input, interaction) => onChange(property, input, interaction);
        const reset = change && <IconButton size="sm" variant="ghost" label={'还原' + label} tooltip={'还原' + label}
          isDisabled={disabled} icon={<Icon icon={RotateCcw} size="sm" />} onClick={() => update(null)} />;
        const picker = !css && token && !disabled && <TokenPicker title={label} groups={[group]}
          boundName={token.name} getValue={getValue} onSelect={bind} />;
        if (!css && !picker && property === 'padding') {
          return <PaddingRow key={property} item={item} onChange={update}>{reset}</PaddingRow>;
        }
        const number = numbers[property];
        const color = colorProperties.has(property);
        const showLabel = css || picker || (!number?.icon && property !== 'fontWeight');
        return <InspectorField key={property} label={showLabel ? label : undefined}>
          {!css && color && <Swatch item={item} previewValue={style.computed} onChange={update} onRestore={onRestore} />}
          {picker || (css ? <CssInput item={item} onChange={update} />
            : number ? <NumberField item={item} onChange={update} {...number} />
              : property === 'fontWeight' ? <WeightField item={item} onChange={update} />
                : property === 'textAlign' ? <AlignmentField item={item} onChange={update} />
                  : <CssInput item={item} onChange={update} />)}
          {reset}
        </InspectorField>;
      }
      const names = Object.keys(props);
      const paired = title === '位置' || title === '外观' ? 2 : title === '布局' || title === '排版' ? 4 : 0;
      return <InspectorSection key={title} title={title}
        action={!disabled && <TokenPicker title={title} groups={groups} getValue={getValue} onSelect={bind} />}>
        {paired > 0 && <div className="canvas-inspector-columns">{names.slice(0, paired).map(field)}</div>}
        {names.slice(paired).map(field)}
      </InspectorSection>;
    })}
  </VStack>;
}

export function StyleInspector({ board, styles, onChooseBoard, onPick }) {
  const [css, setCss] = useState(false);
  const { frame, element, selectedPage, refreshed, pending, wantsInspect } = styles;
  const pickIcon = <Icon icon={MousePointer2} />;
  if (!frame?.ready) {
    const live = board?.source.kind === 'url';
    const direct = live && !board.source.service;
    const title = !board ? '选择一个画板' : direct ? '直连页面未接入页面桥'
      : live ? '等待页面桥就绪' : '此画板没有实时页面';
    const description = !board ? '在画布上选择需要检查的实时页面。' : direct || !live
      ? '切换到已接入页面桥的实时画板即可点选元素。' : '加载完成后，可以在页面内点选元素。';
    return <VStack padding={3}><EmptyState isCompact title={title} description={description} icon={pickIcon}
      actions={<Button size="sm" variant="secondary" label="查看画板属性" onClick={onChooseBoard} />} /></VStack>;
  }

  const target = element && elementDraft(styles.drafts, board.id, element.selector);
  return <VStack padding={3} gap={3} data-testid="element-editor">
    <VStack gap={1}>
      <Button size="sm" label={wantsInspect ? '结束元素点选' : '点选页面元素'}
        variant={wantsInspect ? 'primary' : 'secondary'} icon={pickIcon} aria-pressed={wantsInspect}
        onClick={wantsInspect ? styles.dismissSelection : onPick} />
      {wantsInspect && <Text size="sm" color="secondary">在画板内悬停并点击元素</Text>}
    </VStack>
    {refreshed && <Card padding={2} variant="muted">
      <VStack gap={1}>
        <Text role="status" size="sm">页面已刷新</Text>
        <Button size="sm" label="重新应用草稿" variant="secondary" isLoading={pending} onClick={styles.reapply} />
      </VStack>
    </Card>}
    {element ? <>
      <Card padding={2}>
        <VStack gap={1} data-testid="selected-element">
          <HStack gap={1} justify="between" align="center">
            <Badge label={element.tag} />
            <Text size="sm" color="secondary">{Math.round(element.rect.w)} × {Math.round(element.rect.h)}</Text>
          </HStack>
          <Code className="handoff-selector" title={element.selector}>{element.selector}</Code>
          {element.text && <Text size="sm" color="secondary" maxLines={2}>{element.text}</Text>}
          <HStack gap={1} wrap="wrap">
            <Button size="sm" label="重选" variant="secondary" onClick={onPick} />
            <IconButton size="sm" variant="ghost" label="编辑 CSS 值" tooltip="编辑 CSS 值" aria-pressed={css}
              icon={<Icon icon={CodeIcon} />} onClick={() => setCss(value => !value)} />
            <Button size="sm" label="重置元素" variant="ghost" isDisabled={!target || pending}
              onClick={() => styles.edit(selectedPage, element, {}, true)} />
          </HStack>
        </VStack>
      </Card>
      <StyleSections key={frame.documentKey + ':' + element.selector} css={css} element={element}
        changes={target?.changes ?? []} disabled={refreshed} onRestore={styles.restore}
        onChange={(property, value, group) => styles.edit(selectedPage, element, { [property]: value }, false, group)} />
    </> : <EmptyState isCompact title="尚未选择元素" icon={pickIcon}
      description={wantsInspect ? '点击页面内要调整的元素。' : '开启点选后，点击页面内要调整的元素。'} />}
  </VStack>;
}
