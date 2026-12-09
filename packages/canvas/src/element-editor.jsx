import React, { useEffect, useRef, useState } from 'react';
import { MousePointer2, RotateCcw } from 'lucide-react';
import { Badge } from '@astryxdesign/core/Badge';
import { Button } from '@astryxdesign/core/Button';
import { Card } from '@astryxdesign/core/Card';
import { Code } from '@astryxdesign/core/Code';
import { Divider } from '@astryxdesign/core/Divider';
import { EmptyState } from '@astryxdesign/core/EmptyState';
import { HStack } from '@astryxdesign/core/HStack';
import { Icon } from '@astryxdesign/core/Icon';
import { IconButton } from '@astryxdesign/core/IconButton';
import { SegmentedControl, SegmentedControlItem } from '@astryxdesign/core/SegmentedControl';
import { Text } from '@astryxdesign/core/Text';
import { TextInput } from '@astryxdesign/core/TextInput';
import { VStack } from '@astryxdesign/core/VStack';
import { elementDraft, styleGroups } from './style-handoff-model.mjs';

const alignments = { left: '左', center: '居中', right: '右', justify: '两端' };

function StyleInput({ value, label, onCommit, prop, disabled }) {
  const [draft, setDraft] = useState(null);
  const timer = useRef();
  const next = useRef(null);
  const version = useRef(0);
  useEffect(() => () => {
    clearTimeout(timer.current);
    version.current += 1;
  }, []);

  async function commit() {
    clearTimeout(timer.current);
    if (next.current === null) return;
    const input = next.current.trim();
    next.current = null;
    const revision = ++version.current;
    await onCommit(input);
    if (revision === version.current) setDraft(null);
  }

  function change(text) {
    version.current += 1;
    next.current = text;
    setDraft(text);
    clearTimeout(timer.current);
    timer.current = setTimeout(commit, 350);
  }

  return <TextInput label={label} isLabelHidden size="sm" width="100%" value={draft ?? value}
    placeholder={value || '输入 CSS 值'} isDisabled={disabled} data-style-property={prop}
    onChange={change} onBlur={commit} onEnter={commit} hasSpellCheck={false} />;
}

function StyleField({ prop, label, style, change, onCommit, disabled }) {
  const value = change?.value ?? style.computed;
  const align = value === 'start' ? 'left' : value === 'end' ? 'right' : value;
  return <VStack gap={0.5}>
    <HStack gap={1} align="center" justify="between">
      <HStack gap={1} align="center">
        <Text size="sm" weight="medium">{label}</Text>
        {change && <Badge label="已修改" variant="info" />}
      </HStack>
      {change && <IconButton label={'还原' + label} size="sm" variant="ghost" isDisabled={disabled}
        icon={<Icon icon={RotateCcw} />} onClick={() => onCommit(null)} />}
    </HStack>
    {prop === 'textAlign' ? <SegmentedControl label={label} layout="fill" size="sm" value={align}
      isDisabled={disabled} onChange={onCommit}>
      {Object.entries(alignments).map(([option, name]) => <SegmentedControlItem key={option} value={option} label={name} />)}
    </SegmentedControl> : <HStack align="center" gap={1}>
      {(prop === 'color' || prop === 'backgroundColor') &&
        <Text as="span" aria-hidden="true" className="element-color-swatch"
          style={{ backgroundColor: style.computed }} />}
      <StyleInput value={value} label={label} onCommit={onCommit} prop={prop} disabled={disabled} />
    </HStack>}
  </VStack>;
}

export function ElementEditor({ board, styles, onChooseBoard, onPick }) {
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
            <Button size="sm" label="重置元素" variant="ghost" isDisabled={!target || pending}
              onClick={() => styles.edit(selectedPage, element, {}, true)} />
          </HStack>
        </VStack>
      </Card>
      {styleGroups.map(([group, props]) => <VStack gap={1.5} key={element.selector + ':' + group}>
        <Text as="h3" size="sm" weight="semibold">{group}</Text>
        <Divider />
        {Object.entries(props).map(([prop, label]) => <StyleField key={prop} prop={prop} label={label}
          disabled={refreshed} style={element.styles[prop]} change={target?.changes.find(change => change.prop === prop)}
          onCommit={value => styles.edit(selectedPage, element, { [prop]: value })} />)}
      </VStack>)}
    </> : <EmptyState isCompact title="尚未选择元素" icon={pickIcon}
      description={wantsInspect ? '点击页面内要调整的元素。' : '开启点选后，点击页面内要调整的元素。'} />}
  </VStack>;
}
