import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { canvasRoot, loadBundledModule } from './esbuild-test-helper.mjs';

test('AgentPickerPanel 使用 popLayout 与平滑尺寸过渡容器，在会话列表与新建模型面板间正常渲染切换', async () => {
  const pickerSource = readFileSync(path.join(canvasRoot, 'src/agents/agent-picker-popover.jsx'), 'utf8');
  const agentCss = readFileSync(path.join(canvasRoot, 'src/ui/agent-presence.css'), 'utf8');
  assert.match(pickerSource, /<AnimatePresence\s+mode="popLayout"/, '应使用 AnimatePresence mode="popLayout" 避免切换硬切顿挫');
  assert.match(pickerSource, /className="agent-picker-viewport"/, '应保留外层尺寸过渡容器');
  assert.match(agentCss, /\.agent-picker-viewport\s*\{[^}]*position:\s*relative/, 'viewport 需相对定位以承载 popLayout 退出视图');

  const { AgentPickerPanel } = await loadBundledModule('src/agents/agent-picker-popover.jsx', {
    shimReactDom: true,
    jsx: 'automatic',
  });
  const baseProps = {
    launchState: {
      available: true,
      defaultAgentId: 'codex',
      agents: [{ id: 'codex', displayName: 'Codex', brand: 'codex', isDefault: true }],
      modelsByAgent: { codex: [{ id: 'gpt-5', label: 'GPT-5' }] },
      effortsByAgent: {},
    },
    agents: [{ agentId: 'a1', displayName: 'Codex', brand: 'codex', connectionMode: 'mcp', canWake: true }],
    confirmLabel: '新建会话',
    onConfirmLaunch: () => {},
    onViewChange: () => {},
  };

  const sessionsHtml = renderToStaticMarkup(React.createElement(AgentPickerPanel, { ...baseProps, view: 'sessions' }));
  assert.match(sessionsHtml, /data-agent-picker-active-view="sessions"/);
  assert.match(sessionsHtml, /新建连接会话/);

  const createHtml = renderToStaticMarkup(React.createElement(AgentPickerPanel, { ...baseProps, view: 'create' }));
  assert.match(createHtml, /data-agent-picker-active-view="create"/);
  assert.match(createHtml, /data-testid="agent-launch-submit"/);
  assert.match(createHtml, /新建会话/);
});
