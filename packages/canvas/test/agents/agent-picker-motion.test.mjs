import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { distCssDeclarations, distCssHasRule } from '../helpers/dist-css-contract.mjs';
import { loadBundledModule } from '../helpers/esbuild-test-helper.mjs';

test('AgentPickerPanel 使用 popLayout 与平滑尺寸过渡容器，在会话列表与新建模型面板间正常渲染切换', async () => {
  assert.equal(distCssDeclarations('.agent-picker-viewport').get('position'), 'relative', 'viewport 需相对定位以承载 popLayout 退出视图');
  assert.ok(distCssHasRule(/\.agent-picker-rail-indicator\b/), 'CSS 需定义左侧 Rail 滑动选中指示器样式');
  const botItem = distCssDeclarations('.agent-picker-bot-item');
  assert.equal(botItem.get('min-block-size'), '34px', '第一层 Bot 行需与会话/底部动作行统一 34px 行高');
  assert.equal(botItem.get('padding'), '6px var(--spacing-sm)');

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

  const sessionsHtml = renderToStaticMarkup(React.createElement(AgentPickerPanel, {
    ...baseProps,
    view: 'sessions',
    selectedAgentId: 'a1',
  }));
  assert.match(sessionsHtml, /class="agent-picker-viewport"/);
  assert.match(sessionsHtml, /data-agent-picker-active-view="sessions"/);
  assert.match(sessionsHtml, /新建会话/);
  assert.doesNotMatch(sessionsHtml, /新建连接会话/);
  assert.match(sessionsHtml, /class="agent-picker-session-check"/);
  assert.match(sessionsHtml, /aria-checked="true"/);

  const createHtml = renderToStaticMarkup(React.createElement(AgentPickerPanel, { ...baseProps, view: 'create' }));
  assert.match(createHtml, /data-agent-picker-active-view="create"/);
  assert.match(createHtml, /data-testid="agent-launch-submit"/);
  assert.match(createHtml, /agent-picker-rail-indicator/);
  assert.doesNotMatch(createHtml, /agent-picker-bot-tab|agent-picker-bot-rail-top|agent-picker-bot-desc|agent-picker-bot-status/);
  assert.match(createHtml, /新建会话/);

  const { computeAnchoredPopoverStyle } = await loadBundledModule('src/agents/agent-launch-model.mjs');
  const bottomRightAnchor = { left: 1180, right: 1250, top: 750, bottom: 782, width: 70, height: 32 };
  const sessionsAbove = computeAnchoredPopoverStyle(bottomRightAnchor, {
    placement: 'above', alignment: 'end', popoverWidth: 280, popoverHeight: 240, viewportWidth: 1280, viewportHeight: 800, anchorEdges: true,
  });
  const createAbove = computeAnchoredPopoverStyle(bottomRightAnchor, {
    placement: 'above', alignment: 'end', popoverWidth: 360, popoverHeight: 316, viewportWidth: 1280, viewportHeight: 800, anchorEdges: true,
  });
  assert.equal(sessionsAbove.style.left, 'auto');
  assert.equal(sessionsAbove.style.top, 'auto');
  assert.equal(sessionsAbove.style.right, createAbove.style.right, '一级/二级切换时 right 锚定边保持不变');
  assert.equal(sessionsAbove.style.bottom, createAbove.style.bottom, '一级/二级切换时 bottom 锚定边保持不变');

  const rightToolbarAnchor = { left: 1232, right: 1264, top: 120, bottom: 152, width: 32, height: 32 };
  const sessionsLeft = computeAnchoredPopoverStyle(rightToolbarAnchor, {
    placement: 'left', alignment: 'start', popoverWidth: 280, popoverHeight: 240, viewportWidth: 1280, viewportHeight: 800, anchorEdges: true,
  });
  const createLeft = computeAnchoredPopoverStyle(rightToolbarAnchor, {
    placement: 'left', alignment: 'start', popoverWidth: 360, popoverHeight: 316, viewportWidth: 1280, viewportHeight: 800, anchorEdges: true,
  });
  assert.equal(sessionsLeft.style.left, 'auto');
  assert.equal(sessionsLeft.style.bottom, 'auto');
  assert.equal(sessionsLeft.style.right, createLeft.style.right, '右侧工具栏切换时 right 锚定边保持不变');
  assert.equal(sessionsLeft.style.top, createLeft.style.top, '右侧工具栏切换时 top 锚定边保持不变');

  // matchAnchorWidth 启用时，胶囊（368px）与完整形态追问框（388px）均按输入框宽度撑满，且受视口安全边距钳制
  const capsuleRect = { left: 120, right: 488, top: 80, bottom: 124, width: 368, height: 44 };
  const capsuleMatched = computeAnchoredPopoverStyle(capsuleRect, {
    placement: 'above', alignment: 'start', popoverWidth: 280, popoverHeight: 240, viewportWidth: 1280, viewportHeight: 800, anchorEdges: true, matchAnchorWidth: true,
  });
  assert.equal(capsuleMatched.style.width, '368px');
  assert.equal(capsuleMatched.style.left, '120px');

  const cardComposerRect = { left: 200, right: 588, top: 620, bottom: 664, width: 388, height: 44 };
  const cardMatched = computeAnchoredPopoverStyle(cardComposerRect, {
    placement: 'above', alignment: 'start', popoverWidth: 280, popoverHeight: 240, viewportWidth: 1280, viewportHeight: 800, anchorEdges: true, matchAnchorWidth: true,
  });
  assert.equal(cardMatched.style.width, '388px');
  assert.equal(cardMatched.style.left, '200px');

  assert.ok(distCssHasRule(/\.agent-picker-popover\[data-match-anchor-width=true\]/), 'CSS 需为等宽锚定弹层放开各视图宽度');
  assert.equal(
    distCssDeclarations('.agent-picker-popover-layer[data-motion-presence="menu-above-start"] > .agent-picker-popover').get('transform-origin'),
    'bottom left',
  );
  assert.equal(
    distCssDeclarations('.agent-picker-popover-layer[data-motion-presence="menu-below-start"] > .agent-picker-popover').get('transform-origin'),
    'top left',
  );
});

test('[业务] AgentPickerPopover 未点开（open=false）时不挂载重型内部面板，0 空跑 fetchBots / 0 Portal 渲染', async () => {
  const { AgentPickerPopover } = await loadBundledModule('src/agents/agent-picker-popover.jsx', {
    shimReactDom: true,
    jsx: 'automatic',
  });
  const prevDoc = globalThis.document;
  let fetchBotsCalls = 0;
  try {
    globalThis.document = { body: { nodeType: 1 } };
    const html = renderToStaticMarkup(React.createElement(AgentPickerPopover, {
      open: false,
      anchorRef: { current: null },
      launchState: {
        available: true,
        agents: [{ id: 'codex', displayName: 'Codex', brand: 'codex', isDefault: true }],
        fetchBots: async () => {
          fetchBotsCalls += 1;
          return [];
        },
      },
    }));
    assert.equal(html, '', '未打开时不应渲染 Portal 或内部重面板');
    assert.equal(fetchBotsCalls, 0, '未打开时不应触发任何 fetchBots 副作用');
  } finally {
    globalThis.document = prevDoc;
  }
});
