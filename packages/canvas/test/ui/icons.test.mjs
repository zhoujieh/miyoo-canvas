import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { loadBundledModule } from '../helpers/esbuild-test-helper.mjs';

test('[业务] Glyph：未加载 lucide chunk 时渲染扩展图标 → 输出安全占位不抛错（#194）', async () => {
  const { Glyph } = await loadBundledModule('src/ui/icons.jsx', {
    shimReactDom: true,
    jsx: 'automatic',
  });

  for (const name of ['ArrowUpFromLine', 'FileEdit']) {
    const html = renderToStaticMarkup(React.createElement(Glyph, { name, size: 16, className: 'nav-ico' }));
    assert.match(html, /^<span\b/);
    assert.ok(html.includes(`data-glyph="${name}"`), `${name} 应保留 data-glyph`);
    assert.ok(html.includes('data-glyph-size="16"'), `${name} 应保留 data-glyph-size`);
    assert.ok(html.includes('aria-hidden="true"'), `${name} 应保留 aria-hidden`);
    assert.ok(html.includes('class="nav-ico"'), `${name} 应保留 className`);
  }
});

test('[业务] Glyph：传入未知图标名、空字符串或 undefined → 输出安全占位不抛错（#194）', async () => {
  const { Glyph } = await loadBundledModule('src/ui/icons.jsx', {
    shimReactDom: true,
    jsx: 'automatic',
  });

  for (const name of ['not-an-icon', '', undefined]) {
    const html = renderToStaticMarkup(React.createElement(Glyph, { name, size: 20 }));
    assert.match(html, /^<span\b/);
    assert.ok(html.includes('data-glyph-size="20"'), `${String(name)} 应保留 data-glyph-size`);
    assert.ok(html.includes('aria-hidden="true"'), `${String(name)} 应保留 aria-hidden`);
  }
});
