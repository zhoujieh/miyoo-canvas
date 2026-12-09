import React, { useEffect, useId, useRef, useState } from 'react';
import { Button } from '@astryxdesign/core/Button';
import { Icon } from '@astryxdesign/core/Icon';
import { IconButton } from '@astryxdesign/core/IconButton';
import { HStack, VStack } from '@astryxdesign/core/Layout';
import { Popover } from '@astryxdesign/core/Popover';
import { Selector, useCombobox } from '@astryxdesign/core/Selector';
import { Text } from '@astryxdesign/core/Text';
import { Tooltip } from '@astryxdesign/core/Tooltip';
import { Check, LayoutGrid, Search, X } from 'lucide-react';
import { colorProperties, isStyleValue } from './style-handoff-model.mjs';

const patterns = {
  left: /left|inset|offset|position|space/,
  top: /top|inset|offset|position|space/,
  width: /size|width/,
  height: /size|height/,
  margin: /space|spacing|padding|margin|gap/,
  gap: /space|spacing|padding|margin|gap/,
  padding: /space|spacing|padding|margin|gap/,
  opacity: /opacity|alpha/,
  borderRadius: /radius|corner/,
  fontWeight: /font[-_]?weight|weight/,
  fontSize: /font[-_]?size|text[-_]?size/,
  lineHeight: /line[-_]?height|leading/,
  letterSpacing: /tracking|letter[-_]?spacing/,
  textAlign: /text[-_]?align/,
  borderWidth: /border[-_]?width|stroke[-_]?width/,
};

const colorGroups = [
  ['文字', /text|foreground|font/],
  ['背景', /background|surface|canvas|layer/],
  ['边框', /border|stroke|outline|divider/],
  ['状态与品牌', /brand|accent|primary|success|error|warning|danger|info|status/],
  ['其他颜色', /./],
];

export const tokenReference = token => 'var(' + token.name + ')';

export function tokenGroups(tokens, properties) {
  return Object.entries(properties).map(([property, label]) => ({
    property, label,
    tokens: tokens.filter(({ name, value }) =>
      /^--[a-z\d_-]+$/i.test(name) && isStyleValue(property, value) &&
      (colorProperties.has(property) ? CSS.supports('color', value) : patterns[property]?.test(name.toLowerCase()))),
  })).filter(group => group.tokens.length);
}

function TokenOptions({ group, value, heading, propertySelector, onSelect }) {
  const [query, setQuery] = useState('');
  const listboxId = useId();
  const tokens = new Map(group.tokens.map(token => [tokenReference(token), token]));
  const color = colorProperties.has(group.property);
  const options = group.tokens.map(token => ({
    label: token.name, value: tokenReference(token), description: token.value,
  }));
  const sections = color ? colorGroups.map(([title], index) => ({
    title,
    options: options.filter(option => colorGroups.findIndex(([, pattern]) => pattern.test(option.label.toLowerCase())) === index),
  })) : [{ options }];
  const terms = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const results = sections.map(section => ({
    ...section,
    options: section.options.filter(option => {
      const searchable = [option.label, option.value, option.description, section.title].join(' ').toLowerCase();
      return terms.every(term => searchable.includes(term));
    }),
  })).filter(section => section.options.length);
  const items = results.flatMap(section => section.options);
  const indices = new Map(items.map((option, index) => [option.value, index]));
  const combobox = useCombobox({
    selectableItems: items, isOpen: true, hasSearch: true, listboxId, value,
    onOpen: () => {}, onClose: () => {},
    onSelect: reference => onSelect(tokens.get(reference)),
  });
  const { onKeyDown, ...fieldProps } = combobox.getFieldProps();
  const activeId = fieldProps['aria-activedescendant'];
  useEffect(() => {
    if (activeId) document.getElementById(activeId)?.scrollIntoView({ block: 'nearest' });
  }, [activeId]);

  return <VStack gap={2}>
    <HStack gap={2} vAlign="center" className="canvas-token-search">
      <Icon icon={Search} size="sm" />
      <input {...fieldProps} type="text" aria-label="搜索 Token" placeholder="搜索名称、用途或值"
        value={query} autoComplete="off" data-autofocus
        onChange={event => {
          setQuery(event.target.value);
          combobox.setHighlightedIndex(event.target.value.trim() ? 0 : -1);
        }}
        onKeyDown={event => {
          if (['ArrowDown', 'ArrowUp', 'Enter'].includes(event.key)) onKeyDown(event);
        }} />
    </HStack>
    {propertySelector}
    <div role="status" className="canvas-token-result-status">
      {query.trim() && (items.length ? `${items.length} 个匹配的 Token` : '没有匹配的 Token')}
    </div>
    {items.length ? <div {...combobox.getListboxProps()} aria-label={group.label + ' Token'} className="canvas-token-options">
      {results.map(section => <div key={section.title || group.property} role="group" aria-label={section.title}>
        {section.title && <Text type="caption" color="secondary" className="canvas-token-group">{section.title}</Text>}
        {section.options.map(option => {
          const index = indices.get(option.value);
          const selected = option.value === value;
          const name = option.label;
          return <div key={option.value} {...combobox.getOptionProps(index)}
            aria-label={color && option.description ? name + ' · ' + option.description : undefined}
            aria-selected={selected} className="canvas-token-option"
            data-active={index === combobox.highlightedIndex || undefined}>
            {color && <Tooltip content={option.description} isEnabled={Boolean(option.description)} hasHoverIndication={false}>
              <span aria-hidden="true" className="canvas-token-swatch"
                style={{ '--canvas-token-color': tokens.get(option.value)?.value }} />
            </Tooltip>}
            <Text type="label" className="canvas-token-option-text" maxLines={1}>{name}</Text>
            {!color && <Text type="caption" color="secondary" maxLines={1}>{option.description}</Text>}
            {selected && <Icon icon={Check} size="sm" />}
          </div>;
        })}
      </div>)}
    </div> : <Text type="caption" color="secondary">没有匹配的 Token</Text>}
    {heading}
  </VStack>;
}

export function TokenPicker({ groups, title, boundName, getValue, onSelect }) {
  const [isOpen, setOpen] = useState(false);
  const [chosenProperty, setChosenProperty] = useState('');
  const triggerRef = useRef(null);
  const [anchor, setAnchor] = useState(null);
  const group = groups.find(item => item.property === chosenProperty) || groups[0];
  if (!group) return null;
  const value = group && getValue(group.property);
  const label = '为' + title + '选择 Token';
  function changeOpen(next) {
    if (next) {
      const trigger = triggerRef.current;
      const sidebar = trigger?.closest('[role="complementary"]');
      const edge = sidebar?.getBoundingClientRect().left || 0;
      const top = trigger?.getBoundingClientRect().top || 0;
      setAnchor(edge >= 256 ? { edge, top } : null);
    }
    setOpen(next);
  }

  const picker = <Popover label={label} placement="start" alignment="start" presentation="adaptive" width={240}
    className={anchor ? 'canvas-token-picker--sidebar' : undefined}
    style={anchor ? { '--canvas-token-edge': anchor.edge + 'px', '--canvas-token-top': anchor.top + 'px' } : undefined}
    isOpen={isOpen} onOpenChange={changeOpen}
    content={isOpen && (
      <TokenOptions key={group.property} group={group} value={value}
        heading={<HStack gap={1} vAlign="center" justify="between" className="canvas-token-picker-heading">
          <Text type="label" weight="semibold">{title}</Text>
          <IconButton size="sm" variant="ghost" label="关闭 Token 选择" icon={<Icon icon={X} size="sm" />}
            onClick={() => setOpen(false)} />
        </HStack>}
        propertySelector={groups.length > 1 && <Selector size="sm" width="100%" label="应用到属性" isLabelHidden
          value={group.property} options={groups.map(({ property, label }) => ({ label, value: property }))}
          onChange={setChosenProperty} />}
        onSelect={token => {
          onSelect(group.property, token);
          setOpen(false);
        }} />)}>
    {boundName
      ? <Button size="sm" variant="ghost" label={boundName} aria-label={label + ' · ' + boundName}
        className="canvas-token-bound-value" />
      : <IconButton size="sm" variant="ghost" label={label} tooltip={label} icon={<Icon icon={LayoutGrid} size="sm" />} />}
  </Popover>;
  return <span ref={triggerRef} className={boundName ? 'canvas-token-value-trigger' : 'canvas-token-section-trigger'}>{picker}</span>;
}
