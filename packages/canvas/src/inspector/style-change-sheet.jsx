import React, { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { Glyph, MorphGlyph } from '../ui/icons';
import { Badge, Button, Code, CodeBlock, Collapsible, Dialog, HStack, Heading, IconButton, LayoutFooter, MetadataList, MetadataListItem, StackItem, Text, TextInput, VStack } from '../ui/controls';
import { InspectorPanel } from './inspector-panel';
import { EmptyState, PanelShell, PanelAlertDialog, PanelHeader, Pill, Segmented } from '../ui';
import { formatHandoffJson, formatHandoffMarkdown, stylePageKey } from './style-handoff-model.mjs';
import { isLowContrastSwatch } from '../workspace/color-contrast.mjs';
import { themeStore } from '../workspace/theme.mjs';

function DraftAction({ label, glyph, action, disabled }) {
  return <IconButton label={label} title={label} size="sm" variant="ghost" isDisabled={disabled}
    icon={<Glyph name={glyph} />} onClick={action} />;
}

function DraftHeading({ target }) {
  return <header className="ui-draft-heading" data-draft-heading={target.selector}>
    <Text type="title" data-draft-name="">{target.text?.trim() || '所选元素'}</Text>
    <Code color="secondary" data-draft-identifier="">{target.tag} · {target.selector}</Code>
    <span className="ui-draft-count" data-draft-count="">{target.changes.length}</span>
  </header>;
}

function DraftCard({ page, target, styles, onEdit }) {
  return <section className="ui-draft-group" aria-label={target.selector}>
    <VStack gap={1}>
      <DraftHeading target={target} />
      {target.changes.map(change => <div key={change.prop} className="ui-diff-action">
        <Difference change={change} />
        <DraftAction label={'还原' + change.label} glyph="RotateCcw" disabled={styles.pending}
          action={() => styles.edit(page, target, { [change.prop]: null })} />
      </div>)}
      <HStack gap={1} align="center">
        <StackItem size="fill">
          <TextInput label="修改意图" isLabelHidden size="sm" value={target.note} width="100%" title={target.note || '补充修改意图，将写入修改单'}
            placeholder="修改意图" onChange={value => styles.note(page, target, value)} />
        </StackItem>
        <HStack gap={0} align="center" className="ui-draft-actions">
          <DraftAction label="定位元素" glyph="Crosshair" action={() => styles.locate(page, target)} />
          <DraftAction label="编辑元素" glyph="Pencil" action={() => onEdit(page, target)} />
          <DraftAction label="还原元素" glyph="RotateCcw" disabled={styles.pending}
            action={() => styles.edit(page, target, {}, true)} />
        </HStack>
      </HStack>
    </VStack>
  </section>;
}

function CopyButton({ label, variant, getText, onMessage }) {
  const [copied, setCopied] = useState(false);
  const reset = useRef(null);
  useEffect(() => () => clearTimeout(reset.current), []);
  async function copy() {
    const success = await copyText(getText());
    onMessage(success ? '已复制到剪贴板' : '复制失败，可下载文件');
    clearTimeout(reset.current);
    setCopied(success);
    if (success) reset.current = setTimeout(() => setCopied(false), 1200);
  }
  return <Button size="sm" label={label} variant={variant} onClick={copy}
    icon={<MorphGlyph kind="copy" name={copied ? 'Check' : 'Copy'} />} />;
}

export function ChangeSheetPanel({ styles, notice, canPick, onOpen, onPick, onEdit }) {
  const [confirm, setConfirm] = useState(false);
  const [message, setMessage] = useState("");
  const { summary, pages } = styles.handoff;
  const hasChanges = summary.elements > 0;
  if (!hasChanges) return <PanelShell className="style-handoff ui-inspector-empty" data-design-empty-inspector=""
    header={<PanelHeader title="修改单" className="inspector-title" titleClassName="inspector-title-label" />}>
    {notice && <p className="ui-empty-notice" role="status">{notice}</p>}
    <div data-testid="change-sheet-sidebar">
      <EmptyState title="暂无样式修改" hint={canPick ? '去选择元素' : undefined}
        action={canPick ? '去选择元素' : undefined} onAction={onPick} />
    </div>
    <footer className="inspector-footer ui-empty-footer">
      <Pill as="button" type="button" className="ui-empty-footer-action" disabled>查看与导出</Pill>
      <Pill as="button" type="button" className="ui-empty-footer-action" disabled>复制修改单</Pill>
    </footer>
  </PanelShell>;
  return <InspectorPanel title="修改单" className="style-handoff" notice={notice}
    footer={<LayoutFooter padding={0} className="inspector-footer style-handoff-footer">
      <VStack gap={1}>
        {hasChanges && message && <Text type="caption" role="status" className="inspector-feedback">{message}</Text>}
        <div className="style-handoff-actions">
          <Button size="sm" label="查看与导出" variant="primary" onClick={onOpen} />
          <CopyButton label="复制修改单" variant="secondary" onMessage={setMessage}
            getText={() => formatHandoffMarkdown(styles.handoff)} />
          {hasChanges && <Button size="sm" label="清空" variant="ghost" isDisabled={styles.pending} onClick={() => setConfirm(true)} />}
        </div>
      </VStack>
    </LayoutFooter>}>
    <VStack gap={3} data-testid="change-sheet-sidebar">
      <HStack gap={0.5} wrap="wrap">
        <Badge label={summary.pages + " 页面"} />
        <Badge label={summary.elements + " 元素"} />
        <Badge label={summary.properties + " 属性"} variant="info" />
      </HStack>
      {pages.map(page => <Collapsible key={stylePageKey(page)} trigger={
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
      <PanelAlertDialog isOpen={confirm} onOpenChange={setConfirm} title="清空样式修改单？"
        description="这会还原所有页面的样式草稿，并清除修改意图和本次样式编辑历史。"
        actionLabel="确认清空" isActionLoading={styles.pending}
        onAction={async () => { if (await styles.clear()) { setConfirm(false); setMessage(""); } }} />
    </VStack>
  </InspectorPanel>;
}

function TokenValue({ token }) {
  return <Text size="sm" color="secondary"><Code>{token.reference}</Code> · {token.value}</Text>;
}

function StyleValue({ property, value }) {
  const mode = useSyncExternalStore(themeStore.subscribe, themeStore.getSnapshot).mode;
  const color = /color/i.test(property) && CSS.supports('color', value);
  const lowContrast = color && isLowContrastSwatch(value, mode);
  return <>{color && <span className="ui-diff-swatch" data-low-contrast={lowContrast ? 'true' : undefined}
    style={{ '--diff-swatch-color': value }} aria-hidden="true" />}{value || '—'}</>;
}

function Difference({ change }) {
  return <div className="ui-diff-row">
    <Text size="sm" title={change.label}>{change.label}</Text>
    <div className="ui-diff-values">
      <Code className="handoff-before" title={change.before}><StyleValue property={change.prop} value={change.before} /></Code>
      <span aria-hidden="true" className="ui-diff-arrow">→</span>
      <Code className="handoff-after" title={change.after}><StyleValue property={change.prop} value={change.after} /></Code>
    </div>
    {change.token && <div className="ui-diff-token"><TokenValue token={change.token} /></div>}
  </div>;
}
const codeLocation = ({ path, line }) => path + (line ? ':' + line : '');

function StructuredSheet({ pages }) {
  return <VStack gap={3} data-testid="change-sheet-structured">
    {pages.map(page => <VStack key={stylePageKey(page)} gap={2}>
      <Heading level={3}>{page.sceneTitle}</Heading>
      <MetadataList orientation="horizontal">
        <MetadataListItem label="路由"><Code>{page.route}</Code></MetadataListItem>
        <MetadataListItem label="尺寸">{page.device.w} × {page.device.h}</MetadataListItem>
        {page.code?.map((location, index) => <MetadataListItem key={index} label="代码">
          <Code>{codeLocation(location)}</Code>
        </MetadataListItem>)}
      </MetadataList>
      {page.elements.map(target => <section key={target.id} className="ui-draft-group" aria-label={'样式差异 ' + target.selector}>
        <DraftHeading target={target} />
        {target.note && <Text size="sm" className="ui-draft-note">{target.note}</Text>}
        {target.changes.map(change => <Difference key={change.prop} change={change} />)}
      </section>)}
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
  return <Dialog className="style-handoff-dialog" isOpen={open} onOpenChange={changeOpen} aria-label={title}
    width="min(760px, calc(100vw - 2 * var(--spacing-3)))" maxHeight="90dvh" padding={0}>
    <PanelShell header={<PanelHeader title={title} onClose={() => changeOpen(false)} />}>
      <VStack gap={3}>
        <HStack justify="between" align="center" gap={1} wrap="wrap">
          <Segmented label="修改单格式" value={view} onChange={value => { setView(value); setMessage(''); }}
            options={[{ value: 'structured', label: '结构化清单' }, { value: 'markdown', label: 'Markdown' }, { value: 'json', label: 'JSON' }]} />
          <Badge variant="info" label={handoff.summary.elements + ' 个元素 · ' + handoff.summary.properties + ' 项属性'} />
        </HStack>
        {view === 'structured' ? <StructuredSheet pages={handoff.pages} /> :
          <CodeBlock code={text} language={view} width="100%" isWrapped hasCopyButton={false} />}
      </VStack>
      <LayoutFooter padding={0} className="ui-dialog-actions" hasDivider>
        <HStack gap={1} wrap="wrap" justify="between" align="center">
          <Text size="sm" color="secondary" role="status" data-testid="handoff-copy-status">{message}</Text>
          <HStack gap={1} wrap="wrap">
            <Button size="sm" variant="secondary" label="下载文件" onClick={() => download(text, json ? 'json' : 'md')} />
            <CopyButton label="复制当前格式" variant="primary" onMessage={setMessage} getText={() => text} />
          </HStack>
        </HStack>
      </LayoutFooter>
    </PanelShell>
  </Dialog>;
}
