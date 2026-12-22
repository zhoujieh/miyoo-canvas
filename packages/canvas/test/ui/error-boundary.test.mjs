import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { loadBundledModule } from '../helpers/esbuild-test-helper.mjs';

test('[业务] ErrorBoundary：子组件正常时透传渲染，捕获异常后输出兜底页与脱敏日志（#194）', async () => {
  const { ErrorBoundary } = await loadBundledModule('src/ui/error-boundary.jsx', {
    shimReactDom: true,
    jsx: 'automatic',
  });

  const okHtml = renderToStaticMarkup(
    React.createElement(ErrorBoundary, { project: 'demo-shop' }, React.createElement('div', null, 'normal-content')),
  );
  assert.ok(okHtml.includes('normal-content'));

  const samplePath = ['', 'var', 'app', 'index.js:12'].join('/');
  const error = new Error(`Element type is invalid token=secret123 at ${samplePath}`);
  const nextState = ErrorBoundary.getDerivedStateFromError(error);
  assert.equal(nextState.hasError, true);
  assert.doesNotMatch(nextState.summary, /secret123|\/var\/app/);
  assert.match(nextState.summary, /\[REDACTED\]/);
  assert.match(nextState.summary, /\[PATH\]/);

  const logged = [];
  const originalError = console.error;
  console.error = (...args) => logged.push(args.join(' '));
  try {
    const boundary = new ErrorBoundary({
      kind: 'canvas-open-failed',
      project: 'demo-shop',
      isPublicReview: false,
      onReload: () => {},
      onBackToProjects: () => {},
    });
    boundary.state = nextState;
    boundary.componentDidCatch(error);

    assert.equal(logged.length, 1);
    assert.match(logged[0], /^\[miyoo-canvas\]/);
    assert.doesNotMatch(logged[0], /secret123|\/var\/app/);

    const fallbackHtml = renderToStaticMarkup(boundary.render());
    assert.ok(fallbackHtml.includes('暂时无法打开画布'));
    assert.ok(fallbackHtml.includes('重新加载'));
    assert.ok(fallbackHtml.includes('返回项目列表'));
    assert.ok(fallbackHtml.includes('复制给AI'));

    const publicBoundary = new ErrorBoundary({
      kind: 'canvas-open-failed',
      project: 'demo-shop',
      isPublicReview: true,
      onReload: () => {},
      onBackToProjects: () => {},
    });
    publicBoundary.state = nextState;
    const publicHtml = renderToStaticMarkup(publicBoundary.render());
    assert.ok(publicHtml.includes('重新加载'));
    assert.equal(publicHtml.includes('复制给AI'), false);
    assert.equal(publicHtml.includes('返回项目列表'), false);
  } finally {
    console.error = originalError;
  }
});
