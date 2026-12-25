import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { canvasRoot, loadBundledModule } from '../helpers/esbuild-test-helper.mjs';

test('#154 AxisInput 具备乐观值与 pendingInput 复位契约，失焦与异步回写不再弹回原值', async () => {
  const [controlsSrc, inspectorSrc] = await Promise.all([
    readFile(path.join(canvasRoot, 'src/inspector/canvas-inspector-controls.jsx'), 'utf8'),
    readFile(path.join(canvasRoot, 'src/inspector/style-inspector.jsx'), 'utf8'),
  ]);

  // AxisInput 维护乐观提交值并在 Enter / Shift+上下键时重置 NumberInput 残留 pendingInput 且保持焦点
  assert.match(controlsSrc, /const \[optimistic, setOptimistic\] = useState\(null\)/);
  assert.match(controlsSrc, /const \[resetEpoch, setResetEpoch\] = useState\(0\)/);
  assert.match(controlsSrc, /onEnter=\{\(\) => \{[\s\S]*setResetEpoch\(epoch => epoch \+ 1\)/);
  assert.match(controlsSrc, /commitValue\(next, \{ resetPending: true \}\)/);
  assert.match(controlsSrc, /key=\{`\$\{targetKey \?\? ''\}:\$\{resetEpoch\}`\}/);
  // FourSideRow 透传 onChange 返回的 Promise，确保 AxisInput 能感知异步提交完成与失败回滚
  assert.match(controlsSrc, /return onChange\(formatFourSides\(updated\), group\)/);
  assert.match(controlsSrc, /return onChange\(formatFourSides\(latestSides\.current\), group\)/);
  // CssInput 失焦时不覆盖已提交的合法输入
  assert.match(controlsSrc, /if \(invalid \|\| !pendingValid\.current\)/);
  // FontSizeField 异步提交失败时回退至原值，且保留当前多端单位
  assert.match(inspectorSrc, /const result = onChange\(next \+ nextUnit, interaction\.current\)/);
});

test('#154 AxisInput 渲染 NumberInput 并正确透传 value、units、min/max 与 formatValue', async () => {
  const savedWindow = globalThis.window;
  const savedCss = globalThis.CSS;
  const savedRaf = globalThis.requestAnimationFrame;
  const savedCancelRaf = globalThis.cancelAnimationFrame;
  globalThis.window = {
    document: { documentElement: { dataset: {} } },
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
  };
  globalThis.CSS = { supports: () => true };
  globalThis.requestAnimationFrame = () => 0;
  globalThis.cancelAnimationFrame = () => {};
  try {
    const { AxisInput } = await loadBundledModule('src/inspector/canvas-inspector-controls.jsx');
    const html = renderToStaticMarkup(React.createElement(AxisInput, {
      icon: 'Scan',
      label: '圆角',
      value: 16,
      min: 0,
      max: 100,
      units: '%',
      targetKey: 'doc:#btn',
      onChange: () => Promise.resolve(true),
    }));
    assert.ok(html.includes('role="spinbutton"'));
    assert.ok(html.includes('value="16"'));
    assert.ok(html.includes('aria-valuenow="16"'));
    assert.ok(html.includes('aria-valuemin="0"'));
    assert.ok(html.includes('aria-valuemax="100"'));
    assert.ok(html.includes('%'));
  } finally {
    globalThis.window = savedWindow;
    globalThis.CSS = savedCss;
    globalThis.requestAnimationFrame = savedRaf;
    globalThis.cancelAnimationFrame = savedCancelRaf;
  }
});

test('#154 style-drafts hydrate 同步回滚时保留编辑错误提示，避免静默闪回', async () => {
  const draftsSrc = await readFile(path.join(canvasRoot, 'src/inspector/style-drafts.jsx'), 'utf8');
  assert.match(draftsSrc, /function run\(operation, \{ preserveNotice = false \} = \{\}\)/);
  assert.match(draftsSrc, /if \(!preserveNotice\) setNotice\(''\);/);
  assert.match(draftsSrc, /\}, \{ preserveNotice: true \}\);/);
});
