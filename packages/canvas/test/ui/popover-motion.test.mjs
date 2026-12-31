import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import React from 'react';
import { nestedHasViolations } from '../../audit/ui-boundary.mjs';
import { distCssDeclarations, loadDistCss } from '../helpers/dist-css-contract.mjs';
import { loadBundledModule } from '../helpers/esbuild-test-helper.mjs';
import { mountHook } from '../helpers/react-hook-harness.mjs';

function loadComponent(entry) {
  return loadBundledModule(entry, { shimReactDom: true, jsx: 'automatic' });
}

test('全局 Popover 按 placement/alignment 绑定方向动效类且编译产物规则不被基础权重压死', async () => {
  const distCss = loadDistCss();
  assert.match(distCss, /:where\(\[popover\]:not\(\[role=tooltip\]\)>/, '基础 --motion-from/--motion-to 默认规则应包在 :where() 内以免压死分方向规则');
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

test('编译产物无非法嵌套 :has() 且非 Tooltip [popover] 透明壳与单层绘制表面统一收口', () => {
  const distCss = loadDistCss();
  assert.deepEqual(
    nestedHasViolations(distCss, 'dist/workspace.css'),
    [],
    '编译后的 dist/workspace.css 不应包含任何非法嵌套 :has() 选择器',
  );
  // 1) 非 Tooltip 透明定位壳不承载毛玻璃、阴影、圆角与 transform 过渡
  assert.match(
    distCss,
    /\[popover\]:not\(\[role=tooltip\]\)\{[^}]*opacity:1[^}]*transform:none[^}]*animation:none/,
    '透明定位壳选择器应保持 opacity:1 / transform:none / animation:none',
  );
  assert.doesNotMatch(
    distCss,
    /\[popover\]:not\(:has\(>/,
    '编译产物不应再残留 [popover]:not(:has(> ...)) 兜底刷壳规则',
  );
  assert.match(
    distCss,
    /\[popover\]:not\(\[role=tooltip\]\):popover-open>:is\(div,\[role=menu\],\[role=dialog\],\[role=listbox\]\)/,
    '打开态 Depth 1 表面规则应统一覆盖 div / menu / dialog / listbox',
  );
  assert.match(
    distCss,
    /@starting-style\{[^}]*\[popover\]:not\(\[role=tooltip\]\):popover-open>:is\(div,\[role=menu\],\[role=dialog\],\[role=listbox\]\)/,
    '@starting-style 首帧规则应统一挂在 Depth 1 表面',
  );
  // 2) Depth 1 表面统一承载毛玻璃、圆角与阴影
  const depth1Surface = '[popover]:not([role="tooltip"]) > :is(div, [role="menu"], [role="dialog"], [role="listbox"]):not([hidden])';
  assert.equal(distCssDeclarations(depth1Surface).get('backdrop-filter'), 'var(--glass-filter)');
  assert.equal(distCssDeclarations(depth1Surface).get('box-shadow'), 'var(--elevation-float)');
  assert.equal(
    distCssDeclarations('[popover]:not([role="tooltip"]) > :is(div, [role="menu"], [role="dialog"], [role="listbox"])').get('border-radius'),
    'var(--rounded-lg)',
  );
  // 3) Depth 2 嵌套菜单/列表清零重复毛玻璃与阴影
  const depth2Reset = distCssDeclarations('[popover]:not([role="tooltip"]) > * :is([role="menu"], [role="listbox"])');
  assert.equal(depth2Reset.get('background-color'), 'transparent');
  assert.equal(depth2Reset.get('backdrop-filter'), 'none');
  assert.equal(depth2Reset.get('box-shadow'), 'none');
  // 4) 源码层无非法嵌套 :has() 且无 :not(:has(> 兜底
  for (const rel of [
    '../../src/ui/shell-workbench.css',
    '../../src/ui/primitives/core.css',
    '../../src/ui/primitives/toolbar.css',
    '../../src/ui/primitives/settings.css',
    '../../src/ui/primitives/agent-companion.css',
    '../../src/ui/primitives/shell-appearance.css',
    '../../src/ui/shell-overlays.css',
    '../../src/ui/motion/motion.css',
  ]) {
    const src = readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8');
    assert.deepEqual(nestedHasViolations(src, rel), [], `${rel} 不应包含非法嵌套 :has()`);
    assert.doesNotMatch(
      src,
      /\[popover\]:not\(:has\(>/,
      `${rel} 不应再包含 [popover]:not(:has(> ...)) 兜底刷壳规则`,
    );
  }
});

test('ui-boundary 嵌套 :has() 门禁：放行合法 :not(:has(...)) 与注释/字符串，拦截非法 :has(...:has(...))', () => {
  const validCss = [
    '/* [popover]:has(> div:not(:has(> [role="listbox"]))) */',
    '.ok::before { content: ":has(:has(a))"; }',
    '[popover]:not(:has(> :is(.ui-popover-motion, [role="menu"], [role="dialog"], [role="tooltip"]))) { opacity: 1; }',
    '[popover]:has(> :is(.ui-popover-motion, [role="menu"])) > :is(.ui-popover-motion, [role="menu"]) { opacity: 0; }',
  ].join('\n');
  assert.deepEqual(nestedHasViolations(validCss, 'valid.css'), []);

  const invalidCss = [
    '.ok { color: inherit; }',
    '[popover]:has(> :is([role="menu"], div:not(:has(> [role="listbox"])))) { opacity: 1; }',
  ].join('\n');
  const violations = nestedHasViolations(invalidCss, 'invalid.css');
  assert.equal(violations.length, 1);
  assert.match(violations[0], /invalid\.css:2/);
  assert.match(violations[0], /非法嵌套 :has\(\)/);
});
