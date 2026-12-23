import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { loadBundledModule } from '../helpers/esbuild-test-helper.mjs';

test('[业务] empty-scenes-guide：移除旧复制提示词 AI 按钮，仅保留手动新建场景（空场景 AI 由画布中央 MiYoo 随行入口承接）', async () => {
  const { EmptyScenesGuide } = await loadBundledModule('src/workspace/empty-scenes-guide.jsx', {
    shimReactDom: true,
    jsx: 'automatic',
  });

  const editableHtml = renderToStaticMarkup(React.createElement(EmptyScenesGuide, {
    canEditCanvas: true,
    onCreateScene: () => {},
  }));
  assert.match(editableHtml, /data-testid="empty-scenes-guide"/);
  assert.match(editableHtml, /data-testid="empty-scenes-manual-btn"/);
  assert.match(editableHtml, /手动新建场景/);
  assert.doesNotMatch(editableHtml, /empty-scenes-ai-btn|用 AI 创建/);

  const readOnlyHtml = renderToStaticMarkup(React.createElement(EmptyScenesGuide, {
    canEditCanvas: false,
  }));
  assert.doesNotMatch(readOnlyHtml, /empty-scenes-manual-btn|手动新建场景/);
  assert.doesNotMatch(readOnlyHtml, /empty-scenes-ai-btn|用 AI 创建/);
});
