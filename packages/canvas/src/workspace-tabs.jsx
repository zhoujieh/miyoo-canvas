import React, { useEffect, useRef, useState } from 'react';
import { Plus, X } from 'lucide-react';
import { Button } from '@astryxdesign/core/Button';
import { DropdownMenu } from '@astryxdesign/core/DropdownMenu';
import { HStack } from '@astryxdesign/core/HStack';
import { Icon } from '@astryxdesign/core/Icon';
import { IconButton } from '@astryxdesign/core/IconButton';
import { Markdown } from '@astryxdesign/core/Markdown';
import { Text } from '@astryxdesign/core/Text';
import { TextArea } from '@astryxdesign/core/TextArea';
import { TextInput } from '@astryxdesign/core/TextInput';
import { canvasTabId, closeWorkspaceTab, createTabRegistry, webpageUrl } from './workspace-registry.mjs';

function MarkdownTab({ title, onTitle }) {
  const [source, setSource] = useState('');
  const [preview, setPreview] = useState(false);
  const [error, setError] = useState('');
  const reading = useRef(null);
  useEffect(() => () => reading.current?.abort(), []);

  function load(event) {
    const file = event.target.files[0];
    event.target.value = '';
    if (!file) return;
    reading.current?.abort();
    setError('');
    const reader = new FileReader();
    reading.current = reader;
    reader.onload = () => {
      setSource(String(reader.result));
      onTitle(file.name.replace(/\.(md|txt)$/i, ''));
      setPreview(true);
    };
    reader.onerror = () => setError('无法读取文件，请重试。');
    reader.readAsText(file);
  }

  return <article className="workspace-document">
    <HStack className="workspace-content-actions" wrap="wrap" align="center" gap={2}>
      <TextInput aria-label="文档标题" value={title} onChange={onTitle} />
      <label className="workspace-file">
        <span>选择文件</span>
        <input type="file" accept=".md,.txt" onChange={load} />
      </label>
      <Button size="sm" variant="secondary" onClick={() => setPreview(shown => !shown)}>{preview ? '编辑' : '预览'}</Button>
    </HStack>
    {error && <Text role="alert">{error}</Text>}
    {preview
      ? <Markdown className="workspace-markdown">{source || '点击「编辑」输入文档内容，或选择本地文件。'}</Markdown>
      : <TextArea label="Markdown 内容" value={source} onChange={setSource} rows={14} />}
  </article>;
}

function WebpageTab({ onTitle }) {
  const [input, setInput] = useState('');
  const [url, setUrl] = useState('');
  const [error, setError] = useState('');

  function load(event) {
    event.preventDefault();
    const next = webpageUrl(input);
    if (!next) {
      setError('请输入有效的 http:// 或 https:// 地址。');
      return;
    }
    setError('');
    setUrl(next);
    onTitle(new URL(next).host);
  }

  return <section className="workspace-webpage" aria-label="网页">
    <form onSubmit={load}>
      <HStack className="workspace-content-actions" align="center" gap={2}>
        <TextInput aria-label="网页地址" value={input} onChange={setInput} placeholder="https://example.com" />
        <Button type="submit" size="sm" variant="secondary">加载</Button>
      </HStack>
    </form>
    {error && <Text role="alert">{error}</Text>}
    {url && <>
      <HStack className="workspace-content-actions" wrap="wrap" align="center" gap={2}>
        <Text type="caption" color="secondary">如果网站限制内嵌或页面无法加载，请在新窗口打开。</Text>
        <a className="workspace-external-link" href={url} target="_blank" rel="noopener noreferrer">在新窗口打开</a>
      </HStack>
      <iframe title="内嵌网页" src={url} sandbox="allow-scripts allow-forms" referrerPolicy="no-referrer" />
    </>}
  </section>;
}

export const TabRegistry = createTabRegistry();
TabRegistry.register({ kind: canvasTabId, label: '画布' });
TabRegistry.register({ kind: 'markdown', label: '需求文档', Panel: MarkdownTab });
TabRegistry.register({ kind: 'webpage', label: '网页', Panel: WebpageTab });

export function useWorkspaceTabs(registry) {
  const [state, setState] = useState(() => ({
    tabs: [{ id: canvasTabId, kind: canvasTabId, title: registry.get(canvasTabId).label }], active: canvasTabId,
  }));
  const sequence = useRef(0);
  return {
    ...state,
    activate: id => setState(previous => previous.active === id ? previous : { ...previous, active: id }),
    close: id => setState(previous => closeWorkspaceTab(previous, id)),
    add(kind) {
      const tab = registry.create(kind, 'extension-' + ++sequence.current);
      if (tab) {
        setState(previous => ({ tabs: [...previous.tabs, tab], active: tab.id }));
        focusTab(tab.id);
      }
    },
    rename: (id, title) => setState(previous => ({
      ...previous, tabs: previous.tabs.map(tab => tab.id === id ? { ...tab, title } : tab),
    })),
  };
}

function focusTab(id) {
  requestAnimationFrame(() => {
    const tab = document.getElementById('workspace-tab-' + id);
    tab?.focus();
    tab?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  });
}

export function WorkspaceTabs({ registry, tabs }) {
  const activeTab = tabs.tabs.find(tab => tab.id === tabs.active);
  function close(id) {
    const next = closeWorkspaceTab(tabs, id);
    tabs.close(id);
    focusTab(next.active);
  }
  function keys(event, tab, index) {
    const last = tabs.tabs.length - 1;
    const next = { ArrowLeft: (index + last) % (last + 1), ArrowRight: (index + 1) % (last + 1), Home: 0, End: last }[event.key];
    if (next !== undefined) {
      event.preventDefault();
      tabs.activate(tabs.tabs[next].id);
      focusTab(tabs.tabs[next].id);
    } else if (event.key === 'Delete' && tab.id !== canvasTabId) {
      event.preventDefault();
      close(tab.id);
    }
  }

  return <div className="workspace-tabs workspace-pill" data-viewport-edge="top">
    <div role="tablist" aria-label="工作区标签页" className="workspace-tab-list">
      {tabs.tabs.map((tab, index) => {
        const active = tab === activeTab;
        const label = tab.title.trim() || registry.get(tab.kind).label;
        return <div className="workspace-tab" data-active={active} key={tab.id}>
          <button type="button" role="tab" id={'workspace-tab-' + tab.id} aria-controls={'workspace-panel-' + tab.id}
            aria-selected={active} tabIndex={active ? 0 : -1} title={label} onClick={() => tabs.activate(tab.id)}
            onKeyDown={event => keys(event, tab, index)}>{label}</button>
          {tab.id !== canvasTabId && <IconButton size="xs" variant="ghost" icon={<Icon icon={X} />}
            label={'关闭 ' + label} onClick={() => close(tab.id)} />}
        </div>;
      })}
    </div>
    <DropdownMenu placement="below" alignment="end" presentation="popover"
      renderTrigger={trigger => <IconButton {...trigger} size="sm" variant="ghost" label="新建标签页" icon={<Icon icon={Plus} />} />}
      items={registry.addable().map(type => ({ id: type.kind, label: type.label, onClick: () => tabs.add(type.kind) }))} />
  </div>;
}

export function WorkspaceTabPanels({ registry, tabs }) {
  return tabs.tabs.filter(tab => tab.id !== canvasTabId).map(tab => {
    const { Panel } = registry.get(tab.kind);
    return <section key={tab.id} role="tabpanel" id={'workspace-panel-' + tab.id} aria-labelledby={'workspace-tab-' + tab.id}
      className="workspace-tab-content" hidden={tabs.active !== tab.id}>
      <Panel title={tab.title} onTitle={title => tabs.rename(tab.id, title)} />
    </section>;
  });
}
