import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { distCssDeclarations, loadDistCss } from '../helpers/dist-css-contract.mjs';
import { loadBundledModule } from '../helpers/esbuild-test-helper.mjs';
import { mountHook } from '../helpers/react-hook-harness.mjs';

function loadComponent(entry) {
  return loadBundledModule(entry, { shimReactDom: true, jsx: 'automatic' });
}

test('全局 Popover 按 placement/alignment 绑定方向动效类且编译产物规则不被基础权重压死', async () => {
  const distCss = loadDistCss();
  assert.match(distCss, /:where\(\[popover\]:has\(>/, '基础 --motion-from/--motion-to 默认规则应包在 :where() 内以免压死分方向规则');
  const expectedRules = [
    ['[popover]>.ui-popover-motion--above', '--motion-from:translateY(6px) scale(.96)', '--motion-origin:bottom center'],
    ['[popover]>.ui-popover-motion--above.ui-popover-motion--align-start', '--motion-origin:bottom left'],
    ['[popover]>.ui-popover-motion--above.ui-popover-motion--align-end', '--motion-origin:bottom right'],
    ['[popover]>.ui-popover-motion--below', '--motion-from:translateY(-6px) scale(.96)', '--motion-origin:top center'],
    ['[popover]>.ui-popover-motion--below.ui-popover-motion--align-start', '--motion-origin:top left'],
    ['[popover]>.ui-popover-motion--below.ui-popover-motion--align-end', '--motion-origin:top right'],
    ['[popover]>.ui-popover-motion--start', '--motion-from:translateX(6px) scale(.96)', '--motion-origin:right center'],
    ['[popover]>.ui-popover-motion--start.ui-popover-motion--align-start', '--motion-origin:right top'],
    ['[popover]>.ui-popover-motion--start.ui-popover-motion--align-end', '--motion-origin:right bottom'],
    ['[popover]>.ui-popover-motion--end', '--motion-from:translateX(-6px) scale(.96)', '--motion-origin:left center'],
    ['[popover]>.ui-popover-motion--end.ui-popover-motion--align-start', '--motion-origin:left top'],
    ['[popover]>.ui-popover-motion--end.ui-popover-motion--align-end', '--motion-origin:left bottom'],
  ];
  for (const [selector, ...decls] of expectedRules) {
    const map = distCssDeclarations(selector);
    for (const decl of decls) {
      const idx = decl.indexOf(':');
      const prop = decl.slice(0, idx);
      const val = decl.slice(idx + 1);
      assert.equal(map.get(prop), val, `${selector} 应包含 ${prop}: ${val}`);
    }
  }
  assert.match(distCss, /@media\s*\(prefers-reduced-motion:\s*reduce\)\{[^{}]*\{[^}]*--motion-from:\s*none/, '减敏模式下应归零 --motion-from');

  const { Popover } = await loadComponent('src/ui/controls.jsx');
  for (const placement of ['above', 'below', 'start', 'end']) {
    for (const alignment of ['start', 'center', 'end']) {
      const element = Popover({
        label: '测试弹层',
        placement,
        alignment,
        className: 'custom-popover',
        content: React.createElement('div', null, '内容'),
        children: React.createElement('button', { type: 'button' }, '触发'),
      });
      assert.equal(
        element.props.className,
        `ui-popover-motion ui-popover-motion--${placement} ui-popover-motion--align-${alignment} custom-popover`,
        `${placement}/${alignment} 应输出对应方向语义类并保留调用方 className`,
      );
      assert.equal(element.props.placement, placement);
      assert.equal(element.props.alignment, alignment);
    }
  }
});

test('状态栏三类 Popover 关闭态不短路卸载 content 以保留完整退场动效', async () => {
  const { SimulatorStatusItem, VoiceStatusItem } = await loadComponent('src/workspace/status-bar-menus.jsx');
  const { ConnectionStatus } = await loadComponent('src/workspace/status-bar-connection.jsx');

  const simHook = mountHook(SimulatorStatusItem, [{
    item: {
      key: 'ios', label: 'iOS', state: 'booted', stateText: '运行中', variant: 'success', pulsing: false,
      primaryDevice: 'iPhone', availableCount: 1, phaseMessage: '', error: '', hasOnlyPhysicalAndroid: false,
      canStart: false, canStop: true, canOpenWindow: true, title: 'iOS',
    },
  }]);
  assert.ok(simHook.result.props.content, 'SimulatorStatusItem 关闭态也应保留 content 节点以完成退场动画');
  simHook.unmount();

  const voiceHook = mountHook(VoiceStatusItem, [{
    voiceBadge: { state: 'ready', variant: 'success', pulsing: false, text: '语音就绪', title: '语音就绪' },
    localVoiceEnabled: true,
    commentDefaultInput: 'text',
  }]);
  assert.ok(voiceHook.result.props.content, 'VoiceStatusItem 关闭态也应保留 content 节点以完成退场动画');
  voiceHook.unmount();

  const serviceConnHook = mountHook(ConnectionStatus, [{ connected: true, hasAgents: false }]);
  const servicePopover = serviceConnHook.result.type(serviceConnHook.result.props);
  assert.ok(servicePopover.props.content, 'ServiceConnectionMenu 关闭态也应保留 content 节点以完成退场动画');
  serviceConnHook.unmount();

  const agentConnHook = mountHook(ConnectionStatus, [{
    connected: true,
    hasAgents: true,
    agents: [{ agentId: 'a1', displayName: 'Claude', status: 'idle' }],
  }]);
  const agentPopover = agentConnHook.result.type(agentConnHook.result.props);
  assert.ok(agentPopover.props.content, 'AgentConnectionMenu 关闭态也应保留 content 节点以完成退场动画');
  agentConnHook.unmount();
});
