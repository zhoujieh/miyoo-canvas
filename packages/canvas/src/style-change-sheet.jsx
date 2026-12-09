import React, { useState } from 'react';
import { Crosshair, Pencil, RotateCcw } from 'lucide-react';
import { AlertDialog } from '@astryxdesign/core/AlertDialog';
import { Badge } from '@astryxdesign/core/Badge';
import { Button } from '@astryxdesign/core/Button';
import { Card } from '@astryxdesign/core/Card';
import { Code } from '@astryxdesign/core/Code';
import { CodeBlock } from '@astryxdesign/core/CodeBlock';
import { Collapsible } from '@astryxdesign/core/Collapsible';
import { Dialog, DialogHeader } from '@astryxdesign/core/Dialog';
import { Divider } from '@astryxdesign/core/Divider';
import { Heading } from '@astryxdesign/core/Heading';
import { HStack } from '@astryxdesign/core/HStack';
import { Icon } from '@astryxdesign/core/Icon';
import { IconButton } from '@astryxdesign/core/IconButton';
import { Layout, LayoutContent, LayoutFooter, LayoutHeader } from '@astryxdesign/core/Layout';
import { MetadataList, MetadataListItem } from '@astryxdesign/core/MetadataList';
import { SegmentedControl, SegmentedControlItem } from '@astryxdesign/core/SegmentedControl';
import { Table } from '@astryxdesign/core/Table';
import { Text } from '@astryxdesign/core/Text';
import { TextInput } from '@astryxdesign/core/TextInput';
import { VStack } from '@astryxdesign/core/VStack';
import { InspectorPanel } from './inspector-panel';
import { EmptyState, Panel, PanelHeader, Pill } from './ui';
import { formatHandoffJson, formatHandoffMarkdown } from './style-handoff-model.mjs';

function DraftAction({ label, glyph, action, disabled }) {
  return <IconButton label={label} title={label} size="sm" variant="ghost" isDisabled={disabled}
    icon={<Icon icon={glyph} />} onClick={action} />;
}

function DraftCard({ page, target, styles, onEdit }) {
  return <Card padding={2}>
    <VStack gap={1.5}>
      <HStack gap={0.5} justify="between" align="center">
        <Badge label={target.tag} />
        <HStack gap={0} align="center">
          <DraftAction label="定位元素" glyph={Crosshair} action={() => styles.locate(page, target)} />
          <DraftAction label="编辑元素" glyph={Pencil} action={() => onEdit(page, target)} />
          <DraftAction label="还原元素" glyph={RotateCcw} disabled={styles.pending}
            action={() => styles.edit(page, target, {}, true)} />
        </HStack>
      </HStack>
      <Code className="handoff-selector" title={target.selector}>{target.selector}</Code>
      <Divider />
      {target.changes.map(change => <HStack key={change.prop} gap={0.5} align="start" justify="between">
        <VStack gap={0.5} className="handoff-difference">
          <Text size="sm" weight="semibold">{change.label}</Text>
          <HStack gap={0.5} align="baseline" wrap="wrap">
            <Code color="secondary" className="handoff-before">{change.before || '—'}</Code>
            <Text size="sm" color="secondary" aria-hidden="true">→</Text>
            <Code className="handoff-after">{change.after || '—'}</Code>
          </HStack>
          {change.token && <TokenValue token={change.token} />}
        </VStack>
        <DraftAction label={'还原' + change.label} glyph={RotateCcw} disabled={styles.pending}
          action={() => styles.edit(page, target, { [change.prop]: null })} />
      </HStack>)}
      <TextInput label="修改意图" isLabelHidden size="sm" value={target.note} width="100%"
        placeholder="补充修改意图，将写入修改单…" onChange={value => styles.note(page, target, value)} />
    </VStack>
  </Card>;
}

export function ChangeSheetPanel({ styles, actions, notice, canPick, onOpen, onPick, onEdit }) {
  const [confirm, setConfirm] = useState(false);
  const [message, setMessage] = useState("");
  const { summary, pages } = styles.handoff;
  const hasChanges = summary.elements > 0;
  if (!hasChanges) return <Panel className="style-handoff ui-inspector-empty" data-design-empty-inspector="">
    <PanelHeader title="修改单" className="inspector-title" titleClassName="inspector-title-label" actions={actions} />
    {notice && <p className="ui-empty-notice" role="status">{notice}</p>}
    <div data-testid="change-sheet-sidebar">
      <EmptyState title="暂无样式修改" hint={canPick ? '去选择元素并调整样式' : '打开有画板的场景后选择元素'}
        action={canPick ? '去选择元素' : undefined} onAction={onPick} />
    </div>
    <footer className="inspector-footer ui-empty-footer">
      <Pill as="button" type="button" className="ui-empty-footer-action" onClick={onOpen}>查看与导出</Pill>
      <Pill as="button" type="button" className="ui-empty-footer-action" disabled>复制修改单</Pill>
    </footer>
  </Panel>;
  return <InspectorPanel title="修改单" className="style-handoff" actions={actions} notice={notice}
    footer={<LayoutFooter padding={3} className="inspector-footer">
      <VStack gap={1}>
        {hasChanges && message && <Text type="caption" role="status" className="inspector-feedback">{message}</Text>}
        <HStack gap={1} wrap="wrap">
          <Button size="sm" label="查看与导出" variant="primary" onClick={onOpen} />
          <Button size="sm" label="复制修改单" variant="secondary" isDisabled={!hasChanges}
            onClick={async () => setMessage(await copyText(formatHandoffMarkdown(styles.handoff)) ? "已复制到剪贴板" : "复制失败，可下载文件")} />
          {hasChanges && <Button size="sm" label="清空" variant="ghost" isDisabled={styles.pending} onClick={() => setConfirm(true)} />}
        </HStack>
      </VStack>
    </LayoutFooter>}>
    <VStack padding={3} gap={3} data-testid="change-sheet-sidebar">
      <HStack gap={0.5} wrap="wrap">
        <Badge label={summary.pages + " 页面"} />
        <Badge label={summary.elements + " 元素"} />
        <Badge label={summary.properties + " 属性"} variant="info" />
      </HStack>
      {pages.map(page => <Collapsible key={page.sceneId} trigger={
        <HStack gap={1} align="center" className="handoff-page-title">
          <VStack gap={0} align="start" className="handoff-difference">
            <Text weight="semibold" size="sm" maxLines={1}>{page.sceneTitle}</Text>
            <Code color="secondary" title={page.route} className="handoff-selector">{page.route}</Code>
          </VStack>
          <Badge label={page.elements.length} />
        </HStack>}>
        <VStack gap={1.5} className="handoff-page-elements">
          {page.elements.map(target => <DraftCard key={target.id} page={page} target={target} styles={styles} onEdit={onEdit} />)}
        </VStack>
      </Collapsible>)}
      <AlertDialog isOpen={confirm} onOpenChange={setConfirm} title="清空样式修改单？"
        description="这会还原所有页面的样式草稿，并清除修改意图和本次样式编辑历史。"
        cancelLabel="取消" actionLabel="确认清空" actionVariant="destructive" isActionLoading={styles.pending}
        onAction={async () => { if (await styles.clear()) { setConfirm(false); setMessage(""); } }} />
    </VStack>
  </InspectorPanel>;
}

function TokenValue({ token }) {
  return <Text size="sm" color="secondary"><Code>{token.reference}</Code> · {token.value}</Text>;
}

const columns = [
  { key: 'label', header: '属性' },
  { key: 'before', header: '原值', renderCell: change => <Code className="handoff-before" color="secondary">{change.before || '—'}</Code> },
  { key: 'after', header: '新值', renderCell: change => <VStack gap={0.5}>
    <Code className="handoff-after">{change.after || '—'}</Code>
    {change.token && <TokenValue token={change.token} />}
  </VStack> },
];
const codeLocation = ({ path, line }) => path + (line ? ':' + line : '');

function StructuredSheet({ pages }) {
  return <VStack gap={3} data-testid="change-sheet-structured">
    {pages.map(page => <VStack key={page.sceneId} gap={2}>
      <Heading level={3}>{page.sceneTitle}</Heading>
      <MetadataList orientation="horizontal">
        <MetadataListItem label="路由"><Code>{page.route}</Code></MetadataListItem>
        <MetadataListItem label="尺寸">{page.device.w} × {page.device.h}</MetadataListItem>
        {page.code?.map((location, index) => <MetadataListItem key={index} label="代码">
          <Code>{codeLocation(location)}</Code>
        </MetadataListItem>)}
      </MetadataList>
      {page.elements.map(target => <Card key={target.id} padding={2}>
        <VStack gap={2}>
          <HStack gap={1} align="center">
            <Badge label={target.tag} />
            <Code className="handoff-selector" title={target.selector}>{target.selector}</Code>
          </HStack>
          {target.note && <MetadataList label={{ position: 'top' }}>
            <MetadataListItem label="修改意图">{target.note}</MetadataListItem>
          </MetadataList>}
          <Table aria-label={'样式差异 ' + target.selector} data={target.changes} columns={columns} density="compact" />
        </VStack>
      </Card>)}
    </VStack>)}
  </VStack>;
}

async function copyText(value) {
  try {
    await navigator.clipboard.writeText(value);
    return true;
  } catch {
    const active = document.activeElement;
    const field = document.createElement('textarea');
    field.value = value;
    field.setAttribute('readonly', '');
    field.style.cssText = 'position:fixed;opacity:0;pointer-events:none';
    (active?.closest('dialog') ?? document.body).append(field);
    try {
      field.select();
      return document.execCommand('copy');
    } catch {
      return false;
    } finally {
      field.remove();
      active?.focus();
    }
  }
}

function download(value, extension) {
  const blob = new Blob([value], { type: extension === 'json' ? 'application/json' : 'text/markdown' });
  const href = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = href;
  link.download = 'miyoo-style-handoff.' + extension;
  link.click();
  setTimeout(() => URL.revokeObjectURL(href), 1000);
}

export function ChangeSheetDialog({ handoff, open, setOpen }) {
  const [view, setView] = useState('structured');
  const [message, setMessage] = useState('');
  const json = view === 'json';
  const text = json ? formatHandoffJson(handoff) : formatHandoffMarkdown(handoff);
  const title = '样式修改单';
  const changeOpen = next => {
    setMessage('');
    setView('structured');
    setOpen(next);
  };
  return <Dialog isOpen={open} onOpenChange={changeOpen} aria-label={title}
    width="min(760px, calc(100vw - 2 * var(--spacing-3)))" maxHeight="90dvh" padding={0}>
    <Layout height="fill" padding={0} defaultHasDividers
      header={<LayoutHeader padding={3} hasDivider>
        <DialogHeader title={title} onOpenChange={changeOpen} />
      </LayoutHeader>}
      content={<LayoutContent padding={3} isScrollable>
        <VStack gap={3}>
          <HStack justify="between" align="center" gap={1} wrap="wrap">
            <SegmentedControl label="修改单格式" size="sm" value={view}
              onChange={value => { setView(value); setMessage(''); }}>
              <SegmentedControlItem value="structured" label="结构化清单" />
              <SegmentedControlItem value="markdown" label="Markdown" />
              <SegmentedControlItem value="json" label="JSON" />
            </SegmentedControl>
            <Badge variant="info" label={handoff.summary.elements + ' 个元素 · ' + handoff.summary.properties + ' 项属性'} />
          </HStack>
          {view === 'structured' ? <StructuredSheet pages={handoff.pages} /> :
            <CodeBlock code={text} language={view} width="100%" isWrapped hasCopyButton={false} />}
        </VStack>
      </LayoutContent>}
      footer={<LayoutFooter padding={3} hasDivider>
        <HStack gap={1} wrap="wrap" justify="between" align="center">
          <Text size="sm" color="secondary" role="status" data-testid="handoff-copy-status">{message || (view === 'structured' ? '清单以 Markdown 复制或下载' : '')}</Text>
          <HStack gap={1} wrap="wrap">
            <Button size="sm" variant="secondary" label="下载文件" onClick={() => download(text, json ? 'json' : 'md')} />
            <Button size="sm" variant="primary" label="复制当前格式"
              onClick={async () => setMessage(await copyText(text) ? '已复制到剪贴板' : '复制失败，可下载文件')} />
          </HStack>
        </HStack>
      </LayoutFooter>} />
  </Dialog>;
}
