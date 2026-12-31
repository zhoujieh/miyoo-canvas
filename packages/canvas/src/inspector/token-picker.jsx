// @ts-check
import React, { useEffect, useId, useRef, useState } from 'react';
import { Glyph } from '../ui/icons';
import { SlidingHighlightPill, useListSlidingHighlight } from '../ui/sliding-highlight';
import { Button, HStack, IconButton, Popover, SearchInput, Selector, Text, Tooltip, VStack, useCombobox } from '../ui/controls';
import { colorProperties, isStyleValue } from './style-handoff-model.mjs';

const patterns = /** @type {Record<string, any>} */ ({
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
});

const colorGroups = [
  ['文字', /text|foreground|font/],
  ['背景', /background|surface|canvas|layer/],
  ['边框', /border|stroke|outline|divider/],
  ['状态与品牌', /brand|accent|primary|success|error|warning|danger|info|status/],
  ['其他颜色', /./],
];

export const tokenReference = (/** @type {any} */ token) => 'var(' + token.name + ')';

export function tokenGroups(/** @type {any} */ tokens, /** @type {any} */ properties) {
  return Object.entries(properties).map((/** @type {any} */ [property, label]) => ({
    property, label,
    tokens: tokens.filter((/** @type {any} */ { name, value }) =>
      /^--[a-z\d_-]+$/i.test(name) && isStyleValue(property, value) &&
      (colorProperties.has(property) ? CSS.supports('color', value) : patterns[property]?.test(name.toLowerCase()))),
  })).filter(group => group.tokens.length);
}

function TokenOptions(/** @type {any} */ { group, value, heading, propertySelector, onSelect }) {
  const [query, setQuery] = useState('');
  const listboxId = useId();
  const tokens = new Map(group.tokens.map((/** @type {any} */ token) => [tokenReference(token), token]));
  const color = colorProperties.has(group.property);
  const options = group.tokens.map((/** @type {any} */ token) => ({
    label: token.name, value: tokenReference(token), description: token.value,
  }));
  /** @type {any[]} */
  const sections = color ? colorGroups.map((/** @type {any} */ [title], index) => ({
    title,
    options: options.filter((/** @type {any} */ option) => colorGroups.findIndex((/** @type {any} */ [, pattern]) => pattern.test(option.label.toLowerCase())) === index),
  })) : [{ title: '', options }];
  const terms = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const results = sections.map(section => ({
    ...section,
    options: section.options.filter((/** @type {any} */ option) => {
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
  const listboxProps = combobox.getListboxProps();
  const activeId = fieldProps['aria-activedescendant'];
  const optionHighlight = useListSlidingHighlight({
    itemSelector: '.canvas-token-option',
    enabled: items.length > 0,
  });
  const { highlightElement: highlightOption, hide: hideOptionHighlight } = optionHighlight;
  useEffect(() => {
    if (!activeId) {
      hideOptionHighlight();
      return;
    }
    const activeEl = document.getElementById(activeId);
    if (activeEl) {
      activeEl.scrollIntoView({ block: 'nearest' });
      highlightOption(activeEl);
    }
  }, [activeId, highlightOption, hideOptionHighlight]);

  return <VStack gap={2} className="canvas-token-picker-body">
    <SearchInput
      {...fieldProps}
      shape="rounded"
      size="sm"
      width="100%"
      label="搜索 Token"
      isLabelHidden
      placeholder="搜索名称、用途或值"
      value={query}
      autoComplete="off"
      hasAutoFocus
      hasClear
      onChange={(/** @type {string} */ nextValue) => {
        setQuery(nextValue);
        combobox.setHighlightedIndex(nextValue.trim() ? 0 : -1);
      }}
      onKeyDown={(/** @type {any} */ event) => {
        if (['ArrowDown', 'ArrowUp', 'Enter'].includes(event.key)) onKeyDown(event);
      }}
    />
    {propertySelector}
    <div role="status" className="canvas-token-result-status">
      {query.trim() && (items.length ? `${items.length} 个匹配的 Token` : '没有匹配的 Token')}
    </div>
    {items.length ? <div
      {...listboxProps}
      {...optionHighlight.containerProps}
      ref={/** @type {any} */ (optionHighlight.containerRef)}
      data-sliding-pill-owner="self"
      aria-label={group.label + ' Token'}
      className="canvas-token-options ui-popover-pill-host"
    >
      <SlidingHighlightPill pillProps={optionHighlight.pillProps} />
      {results.map(section => <div key={section.title || group.property} role="group" aria-label={section.title}>
        {section.title && <Text type="caption" color="secondary" className="canvas-token-group">{section.title}</Text>}
        {section.options.map((/** @type {any} */ option) => {
          const index = indices.get(option.value);
          const selected = option.value === value;
          const name = option.label;
          return <div key={option.value} {...combobox.getOptionProps(/** @type {number} */ (index))}
            aria-label={color && option.description ? name + ' · ' + option.description : undefined}
            aria-selected={selected} className="canvas-token-option"
            data-active={index === combobox.highlightedIndex || undefined}>
            {color && <Tooltip content={option.description} isEnabled={Boolean(option.description)} hasHoverIndication={false}>
              <span aria-hidden="true" className="canvas-token-swatch"
                style={/** @type {any} */ ({ '--canvas-token-color': tokens.get(option.value)?.value })} />
            </Tooltip>}
            <Text type="label" className="canvas-token-option-text" maxLines={1}>{name}</Text>
            {!color && <Text type="caption" color="secondary" maxLines={1}>{option.description}</Text>}
            {selected && <Glyph name="Check" />}
          </div>;
        })}
      </div>)}
    </div> : <Text type="caption" color="secondary" className="canvas-token-empty">没有匹配的 Token</Text>}
    {heading}
  </VStack>;
}

export function TokenPicker(/** @type {any} */ { groups, title, boundName, getValue, onSelect }) {
  const [isOpen, setOpen] = useState(false);
  const [chosenProperty, setChosenProperty] = useState('');
  const triggerRef = useRef(/** @type {any} */ (null));
  const [anchor, setAnchor] = useState(/** @type {any} */ (null));
  const group = groups.find((/** @type {any} */ item) => item.property === chosenProperty) || groups[0];
  if (!group) return null;
  const value = group && getValue(group.property);
  const label = '为' + title + '选择 Token';
  function changeOpen(/** @type {any} */ next) {
    if (next) {
      const trigger = triggerRef.current;
      const sidebar = trigger?.closest('.workspace-inspector');
      const edge = sidebar?.getBoundingClientRect().left || 0;
      const top = trigger?.getBoundingClientRect().top || 0;
      setAnchor(edge >= 256 ? { edge, top } : null);
    }
    setOpen(next);
  }

  const picker = <Popover label={label} placement="start" alignment="start" presentation="adaptive" width={248} padding={2}
    className={anchor ? 'canvas-token-picker--sidebar' : undefined}
    style={anchor ? /** @type {any} */ ({ '--canvas-token-edge': anchor.edge + 'px', '--canvas-token-top': anchor.top + 'px' }) : undefined}
    isOpen={isOpen} onOpenChange={changeOpen}
    content={isOpen && (
      <TokenOptions key={group.property} group={group} value={value}
        heading={<HStack gap={1} vAlign="center" justify="between" className="canvas-token-picker-heading">
          <Text type="label" weight="semibold">{title}</Text>
          <IconButton size="sm" variant="ghost" label="关闭 Token 选择" icon={<Glyph name="X" />}
            onClick={() => setOpen(false)} />
        </HStack>}
        propertySelector={groups.length > 1 && <Selector size="sm" width="100%" label="应用到属性" isLabelHidden
          value={group.property} options={groups.map((/** @type {any} */ { property, label }) => ({ label, value: property }))}
          onChange={setChosenProperty} />}
        onSelect={(/** @type {any} */ token) => {
          onSelect(group.property, token);
          setOpen(false);
        }} />)}>
    {boundName
      ? <Button size="sm" variant="ghost" label={boundName} aria-label={label + ' · ' + boundName}
        className="canvas-token-bound-value" />
      : <IconButton size="sm" variant="ghost" label={label} tooltip={label} icon={<Glyph name="LayoutGrid" />} />}
  </Popover>;
  return <span ref={triggerRef} className={boundName ? 'canvas-token-value-trigger' : 'canvas-token-section-trigger'}>{picker}</span>;
}
