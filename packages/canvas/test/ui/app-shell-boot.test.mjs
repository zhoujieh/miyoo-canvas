import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createValidatedNoopCssPlugin } from '../../build.mjs';
import { loadBundledModule } from '../helpers/esbuild-test-helper.mjs';

const canvasRoot = fileURLToPath(new URL('../..', import.meta.url));

test('[机制] app-shell-boot: BootThemeShell 注入浅深色主题属性且不依赖 MiYooProvider', async () => {
  const { BootThemeShell } = await loadBundledModule('src/ui/app-shell-boot.jsx', {
    jsx: 'automatic',
  });

  const lightHtml = renderToStaticMarkup(
    React.createElement(BootThemeShell, { mode: 'light' }, React.createElement('span', null, 'loading')),
  );
  assert.match(lightHtml, /data-astryx-theme="canvas"/);
  assert.match(lightHtml, /data-theme="light"/);
  assert.match(lightHtml, /color-scheme:light/);

  const darkHtml = renderToStaticMarkup(
    React.createElement(BootThemeShell, { mode: 'dark' }, React.createElement('span', null, 'loading')),
  );
  assert.match(darkHtml, /data-astryx-theme="canvas"/);
  assert.match(darkHtml, /data-theme="dark"/);
  assert.match(darkHtml, /color-scheme:dark/);
});

test('[机制] app-entry 首屏启动壳静态闭包门禁：零 MiYooProvider/motion/zh-CN 依赖且原始体积受控', async () => {
  const result = await build({
    absWorkingDir: canvasRoot,
    entryPoints: { workspace: 'src/app-entry.jsx' },
    bundle: true,
    minify: true,
    splitting: true,
    format: 'esm',
    publicPath: '/ui',
    loader: { '.svg': 'file', '.woff2': 'file', '.woff': 'file', '.ttf': 'file' },
    outdir: path.join(canvasRoot, '.tmp-boot-meta-check'),
    entryNames: '[name]',
    chunkNames: 'chunk-[hash]',
    assetNames: '[name]-[hash]',
    metafile: true,
    write: false,
    plugins: [createValidatedNoopCssPlugin()],
  });

  const outputs = result.metafile.outputs;
  const entryKey = Object.keys(outputs).find(key => key.endsWith('/workspace.js'));
  assert.ok(entryKey, '应生成 workspace.js 入口');

  /** @type {Set<string>} */
  const visited = new Set();
  /** @param {string} key */
  const walk = key => {
    if (visited.has(key) || !outputs[key]) return;
    visited.add(key);
    for (const imp of outputs[key].imports || []) {
      if (imp.kind === 'import-statement') walk(imp.path);
    }
  };
  walk(entryKey);

  let totalBytes = 0;
  /** @type {string[]} */
  const inputFiles = [];
  for (const key of visited) {
    totalBytes += outputs[key].bytes;
    inputFiles.push(...Object.keys(outputs[key].inputs || {}));
  }

  // 严禁首屏启动壳静态打入 MiYooProvider、motion/react、全量词表或 @astryxdesign/core
  const forbidden = inputFiles.filter(file =>
    /MiYooProvider|motion\/react|zh-CN\.generated|@astryxdesign\/core|@zhoujieh\/miyoo-design/.test(file),
  );
  assert.deepEqual(forbidden, [], `首屏启动壳不得静态引入重型依赖：${forbidden.join(', ')}`);

  // React 19 + react-dom/client 生产包约 186KB，启动壳总静态闭包须严控在 250KB 以内
  assert.ok(
    totalBytes < 250 * 1024,
    `首屏启动壳静态闭包体积超标：${(totalBytes / 1024).toFixed(1)}KB（上限 250KB）`,
  );
});
