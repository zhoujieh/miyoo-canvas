import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { loadBundledModule } from '../helpers/esbuild-test-helper.mjs';
import {
  buildAiErrorPrompt,
  copyTextWithFallback,
  resolveStateViewSpec,
  sanitizeDiagnosticText,
} from '../../src/ui/state-view-model.mjs';

const ALL_KINDS = [
  'upstream-down',
  'page-load-failed',
  'preview-offline',
  'image-failed',
  'unconnected',
  'canvas-open-failed',
  'project-list-failed',
];

test('[业务] 7 种错误态均输出纯人话文案且不外露技术细节，公网模式隐藏复制给 AI', async () => {
  const { StateView } = await loadBundledModule('src/ui/state-view.jsx', {
    shimReactDom: true,
    jsx: 'automatic',
  });
  const diagnostic = {
    project: 'demo-shop',
    scene: 'main',
    boardTitle: '首页',
    boardId: 'home',
    service: 'web',
    target: 'http://127.0.0.1:5173',
    port: '5173',
    route: '/home',
    filePath: 'assets/missing.png',
    summary: 'connect ECONNREFUSED 127.0.0.1:5173\nError stack line',
  };

  for (const kind of ALL_KINDS) {
    const localHtml = renderToStaticMarkup(React.createElement(StateView, {
      kind,
      isCompact: true,
      isPublicReview: false,
      diagnostic,
      onRetry: () => {},
      onOpenExternal: () => {},
      onReload: () => {},
      onBackToProjects: () => {},
    }));
    const spec = resolveStateViewSpec(kind, { isPublicReview: false });
    assert.ok(localHtml.includes(spec.title), `${kind} 缺少标题`);
    assert.ok(localHtml.includes(spec.description), `${kind} 缺少引导语`);
    assert.ok(localHtml.includes('复制给AI'), `${kind} 本地模式应显示复制给AI`);
    assert.doesNotMatch(localHtml, /ECONNREFUSED|5173|502|Error stack|details/i, `${kind} 不得在界面外露技术细节`);

    const publicHtml = renderToStaticMarkup(React.createElement(StateView, {
      kind,
      isCompact: true,
      isPublicReview: true,
      diagnostic,
      onRetry: () => {},
      onOpenExternal: () => {},
      onReload: () => {},
      onBackToProjects: () => {},
    }));
    assert.ok(!publicHtml.includes('复制给AI'), `${kind} 公网模式必须隐藏复制给AI`);
    assert.ok(!publicHtml.includes('新窗口打开'), `${kind} 公网模式不得显示新窗口打开`);
    assert.ok(!publicHtml.includes('返回项目列表'), `${kind} 公网模式不得显示返回项目列表`);
    assert.doesNotMatch(publicHtml, /本地|127\.0\.0\.1|5173|ECONNREFUSED/, `${kind} 公网模式不得泄露内部信息`);
  }
});

test('[鉴权] buildAiErrorPrompt 与 sanitizeDiagnosticText 保留定位上下文并彻底脱敏凭据', () => {
  const dirty = 'ECONNREFUSED Cookie: sid=abc123; Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.xxx token=secret-val X-Miyoo-Page-Token: tok999';
  const cleaned = sanitizeDiagnosticText(dirty);
  assert.doesNotMatch(cleaned, /abc123|eyJhbGciOiJIUzI1NiJ9|secret-val|tok999/);
  assert.match(cleaned, /\[REDACTED\]/);

  const prompt = buildAiErrorPrompt({
    kind: 'upstream-down',
    project: 'demo-shop',
    scene: 'checkout',
    boardTitle: '结算页',
    boardId: 'checkout',
    service: 'web',
    target: 'http://127.0.0.1:5173',
    port: '5173',
    route: '/checkout',
    summary: dirty,
  });
  assert.match(prompt, /服务还没有启动/);
  assert.match(prompt, /demo-shop/);
  assert.match(prompt, /结算页（checkout）/);
  assert.match(prompt, /5173/);
  assert.match(prompt, /\/checkout/);
  assert.doesNotMatch(prompt, /abc123|eyJhbGciOiJIUzI1NiJ9|secret-val|tok999/);
});

test('[业务] copyTextWithFallback 支持 Clipboard API 与 execCommand 回退', async () => {
  let copied = '';
  const ok1 = await copyTextWithFallback('hello', {
    clipboard: { writeText: async text => { copied = text; } },
  }, null);
  assert.equal(ok1, true);
  assert.equal(copied, 'hello');

  let removed = false;
  let fallbackValue = '';
  const fakeDoc = {
    body: { appendChild: () => {} },
    createElement: () => ({
      value: '',
      style: {},
      setAttribute() {},
      select() { fallbackValue = this.value; },
      remove() { removed = true; },
    }),
    execCommand: cmd => cmd === 'copy',
  };
  const ok2 = await copyTextWithFallback('fallback-text', {
    clipboard: { writeText: async () => { throw new Error('denied'); } },
  }, fakeDoc);
  assert.equal(ok2, true);
  assert.equal(fallbackValue, 'fallback-text');
  assert.equal(removed, true);
});

test('[业务] StateView 与 EmptyScenesGuide 直接向原生 EmptyState actions 槽传标准按钮（#158 #170）', async () => {
  const { StateView } = await loadBundledModule('src/ui/state-view.jsx', { shimReactDom: true, jsx: 'automatic' });
  const { EmptyScenesGuide } = await loadBundledModule('src/workspace/empty-scenes-guide.jsx', { shimReactDom: true, jsx: 'automatic' });

  for (const kind of ['upstream-down', 'page-load-failed', 'preview-offline', 'image-failed', 'unconnected']) {
    const html = renderToStaticMarkup(React.createElement(StateView, {
      kind, isCompact: true, isPublicReview: false, onRetry: () => {}, onOpenExternal: () => {},
    }));
    assert.equal(html.includes('ui-state-view-actions'), false, '不应再包一层冲突的 .ui-state-view-actions');
    assert.equal(html.includes('>重试<'), false, `${kind} 不应再展示重试按钮`);
    assert.ok(html.includes('复制给AI'), `${kind} 应保留复制给AI 按钮`);
    assert.equal(resolveStateViewSpec(kind, { isPublicReview: true }).allowedActions.includes('retry'), false, `${kind} 公网模式同样不含重试`);
  }

  for (const kind of ['canvas-open-failed', 'project-list-failed']) {
    const html = renderToStaticMarkup(React.createElement(StateView, {
      kind, isPublicReview: false, onReload: () => {}, onBackToProjects: () => {},
    }));
    assert.ok(html.includes('重新加载') && html.includes('返回项目列表') && html.includes('复制给AI'), `${kind} 应保留入口级按钮`);
    const pubHtml = renderToStaticMarkup(React.createElement(StateView, {
      kind, isPublicReview: true, onReload: () => {}, onBackToProjects: () => {},
    }));
    assert.ok(pubHtml.includes('重新加载') && !pubHtml.includes('复制给AI'), `${kind} 公网模式保留重新加载并隐藏复制给AI`);
  }

  const egHtml = renderToStaticMarkup(React.createElement(EmptyScenesGuide, {
    canEditCanvas: true, onCreateScene: () => {},
  }));
  assert.ok(egHtml.includes('用 AI 创建') && egHtml.includes('手动新建场景'));
  assert.ok(egHtml.includes('empty-scenes-ai-btn') && egHtml.includes('empty-scenes-manual-btn'));
  assert.ok(egHtml.indexOf('empty-scenes-manual-btn') < egHtml.indexOf('empty-scenes-ai-btn'), '手动新建场景应排在用 AI 创建上方');

  const roHtml = renderToStaticMarkup(React.createElement(EmptyScenesGuide, { canEditCanvas: false }));
  assert.equal(roHtml.includes('手动新建场景'), false);
  assert.equal(roHtml.includes('用 AI 创建'), false);
});

test('[业务] ScenePanelHeader 通过 renderTrigger 正确渲染右上角 + 新建入口（#160）', async () => {
  const { ScenePanelHeader } = await loadBundledModule('src/workspace/workspace-header.jsx', { shimReactDom: true, jsx: 'automatic' });
  const html = renderToStaticMarkup(React.createElement(ScenePanelHeader, {
    narrow: false, onToggle: () => {}, onCreateScene: () => {}, onCreateCategory: () => {},
  }));
  assert.ok(html.includes('data-testid="scene-nav-add-group"'), '+ 按钮必须实际渲染到 DOM');
  assert.ok(html.includes('aria-label="新建"'));

  const roHtml = renderToStaticMarkup(React.createElement(ScenePanelHeader, {
    narrow: false, onToggle: () => {},
  }));
  assert.equal(roHtml.includes('scene-nav-add-group'), false, '只读模式隐藏新建入口');
});
