import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { loadBundledModule } from '../helpers/esbuild-test-helper.mjs';
import { mountHook } from '../helpers/react-hook-harness.mjs';

function findElement(node, pred) {
  if (!node || typeof node !== 'object') return null;
  if (Array.isArray(node)) {
    for (const child of node) {
      const hit = findElement(child, pred);
      if (hit) return hit;
    }
    return null;
  }
  if (pred(node)) return node;
  return findElement(node.props?.children, pred);
}

test('[业务] WorkspaceRightPane：按 active 与 collapsed 精确透传 paneActive', async () => {
  const { WorkspaceRightPane } = await loadBundledModule('src/workspace/workspace-right-pane.jsx', {
    shimReactDom: true,
    jsx: 'automatic',
  });
  const tabs = [
    { id: 't-comp', kind: 'component-library', title: '组件库' },
    { id: 't-req', kind: 'requirement-board', title: '需求看板' },
  ];

  const expandedStates = new Map();
  renderToStaticMarkup(React.createElement(WorkspaceRightPane, {
    tabs,
    activeTabId: 't-comp',
    collapsed: false,
    renderTabContent: (tab, state) => {
      expandedStates.set(tab.id, state);
      return null;
    },
  }));
  assert.deepEqual(expandedStates.get('t-comp'), { active: true, paneActive: true });
  assert.deepEqual(expandedStates.get('t-req'), { active: false, paneActive: false });

  // 右栏折叠态下即使是当前激活 Tab，paneActive 也必须为 false
  const collapsedStates = new Map();
  renderToStaticMarkup(React.createElement(WorkspaceRightPane, {
    tabs,
    activeTabId: 't-comp',
    collapsed: true,
    renderTabContent: (tab, state) => {
      collapsedStates.set(tab.id, state);
      return null;
    },
  }));
  assert.deepEqual(collapsedStates.get('t-comp'), { active: true, paneActive: false });
  assert.deepEqual(collapsedStates.get('t-req'), { active: false, paneActive: false });
});

test('[业务] ComponentDemoFrame：失活超过 3000ms 自动卸载跨源 iframe，切回无缝恢复并保留选中 Demo 索引', async () => {
  const { ComponentDemoFrame, DEMO_IFRAME_HIBERNATE_MS } = await loadBundledModule(
    'src/component-library/component-demo-frame.jsx',
    { shimReactDom: true, jsx: 'automatic' },
  );
  assert.equal(DEMO_IFRAME_HIBERNATE_MS, 3000);

  const component = {
    id: 'button',
    name: 'Button',
    zhName: '按钮',
    previewDemos: [
      { label: '基础用法', url: 'http://127.0.0.1:48001/demo/button-basic' },
      { label: '禁用态', url: 'http://127.0.0.1:48001/demo/button-disabled' },
    ],
  };

  // 接管定时器以零等待验证 3000ms 休眠阈值与提前取消行为
  const origSetTimeout = globalThis.setTimeout;
  const origClearTimeout = globalThis.clearTimeout;
  let nextTimerId = 1;
  const timers = new Map();
  globalThis.setTimeout = (fn, delay) => {
    const id = nextTimerId++;
    timers.set(id, { fn, delay });
    return /** @type {any} */ (id);
  };
  globalThis.clearTimeout = id => {
    timers.delete(id);
  };

  try {
    const baseProps = {
      component,
      allowedFrameOrigins: ['http://127.0.0.1:48001'],
      windowOrigin: 'http://127.0.0.1:47632',
      fullHeight: true,
    };
    const mounted = mountHook(
      paneActive => ComponentDemoFrame({ ...baseProps, paneActive }),
      [true],
    );
    mounted.flush();

    // 1) 激活态：挂载第 0 个 Demo iframe，并手动切到第 1 个 Demo（禁用态）
    const firstIframe = findElement(mounted.result, el => el?.type === 'iframe');
    assert.equal(firstIframe?.props?.src, 'http://127.0.0.1:48001/demo/button-basic');

    const tabsEl = findElement(mounted.result, el => typeof el?.type === 'function' && el.type.name === 'ComponentDemoTabs');
    assert.ok(tabsEl?.props?.onSelect, '应渲染多 Demo 切换条');
    tabsEl.props.onSelect(1);
    mounted.render([true], { flushEffects: true });
    assert.equal(
      findElement(mounted.result, el => el?.type === 'iframe')?.props?.src,
      'http://127.0.0.1:48001/demo/button-disabled',
    );

    // 2) 切走 Tab 或折叠右栏：3000ms 内仍保持 iframe 挂载，登记 3000ms 定时器
    mounted.render([false], { flushEffects: true });
    assert.equal(timers.size, 1);
    const [pendingId, pendingTask] = [...timers.entries()][0];
    assert.equal(pendingTask.delay, 3000);
    assert.ok(findElement(mounted.result, el => el?.type === 'iframe'), '未满 3000ms 前不提前卸载');

    // 3) 3000ms 之内切回：自动取消定时器且 iframe 全程未卸载
    mounted.render([true], { flushEffects: true });
    assert.equal(timers.has(pendingId), false);
    assert.equal(
      findElement(mounted.result, el => el?.type === 'iframe')?.props?.src,
      'http://127.0.0.1:48001/demo/button-disabled',
    );

    // 4) 再次失活并触发 3000ms 定时器：自动卸载跨源 iframe 并标记 data-hibernated="true"
    mounted.render([false], { flushEffects: true });
    assert.equal(timers.size, 1);
    const [[hibernateId, hibernateTask]] = [...timers.entries()];
    timers.delete(hibernateId);
    hibernateTask.fn();
    mounted.render([false], { flushEffects: true });
    assert.equal(findElement(mounted.result, el => el?.type === 'iframe'), null);
    const wrapEl = findElement(mounted.result, el => el?.props?.['data-hibernated'] === 'true');
    assert.ok(wrapEl, '休眠后容器应标记 data-hibernated="true"');

    // 5) 切回该 Tab 或展开右栏：无缝恢复渲染并保留之前选中的第 1 个 Demo（禁用态）
    mounted.render([true], { flushEffects: true });
    const restoredIframe = findElement(mounted.result, el => el?.type === 'iframe');
    assert.equal(restoredIframe?.props?.src, 'http://127.0.0.1:48001/demo/button-disabled');
    assert.equal(findElement(mounted.result, el => el?.props?.['data-hibernated'] === 'true'), null);
    mounted.unmount();
  } finally {
    globalThis.setTimeout = origSetTimeout;
    globalThis.clearTimeout = origClearTimeout;
  }
});
