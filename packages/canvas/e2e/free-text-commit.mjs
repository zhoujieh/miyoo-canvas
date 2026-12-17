import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { start } from '../../server/src/server.mjs';
import { removeTempDir, waitFor, withBrowser } from './cdp.mjs';

// 回归 #109：文字工具打字后点空白提交不丢字、编辑态无背景、默认宽 800、刷新后仍在。
// 无画板空项目（落在总览视图，元素不带 scene）与分组项目（分组视图，元素带 scene）各覆盖一次。
const readJson = async file => JSON.parse(await readFile(file, 'utf8'));
const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="390" height="844"><rect width="390" height="844" fill="#e2e8f0"/></svg>';

async function runCase(label, grouped) {
  const temporary = await mkdtemp(path.join(tmpdir(), 'miyoo-free-text-'));
  const project = path.join(temporary, 'project');
  const canvasDir = path.join(project, 'canvas');
  await mkdir(path.join(canvasDir, 'assets'), { recursive: true });
  await writeFile(path.join(canvasDir, 'assets', 'screen.svg'), svg);
  const scene = { id: 'b1', title: '首页', status: 'ready', source: { kind: 'image', src: 'assets/screen.svg' }, device: 'phone' };
  const canvas = {
    schema: 'miyoo/0',
    title: '文本提交 E2E',
    groups: grouped ? [{ id: 'flow-main', title: '主流程', kind: 'flow' }] : [],
    pages: [],
    scenes: grouped ? [{ ...scene, parent: 'flow-main' }] : [],
    links: [],
  };
  const layout = {
    schema: 'miyoo/0',
    nodes: grouped ? { 'flow-main': { x: 0, y: 0 }, b1: { x: 0, y: 0 } } : {},
    view: { x: 0, y: 0, zoom: 0.6, ...(grouped ? { focus: 'b1' } : {}) },
  };
  const canvasFile = path.join(canvasDir, 'canvas.json');
  const layoutFile = path.join(canvasDir, 'layout.json');
  await Promise.all([
    writeFile(canvasFile, JSON.stringify(canvas, null, 2) + '\n'),
    writeFile(layoutFile, JSON.stringify(layout, null, 2) + '\n'),
  ]);
  const app = await start({ project, port: 0 });
  try {
    await withBrowser(path.join(temporary, 'chrome'), async b => {
      const errors = [];
      b.on('Runtime.exceptionThrown', params => errors.push(params.exceptionDetails.exception?.description || 'exception'));
      await b.call('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
      await b.call('Page.navigate', { url: app.origin + '/' + app.slug + '/' });
      await b.wait('.canvas-plane[data-mode="preview"]');
      if (grouped) await b.wait('[data-board="b1"]');
      const slot = '.canvas-scene-slot:not([inert])';
      const expectedScene = grouped ? 'flow-main' : undefined;

      for (const [index, how] of ['空白提交', 'Esc 提交'].entries()) {
        const text = `${label}${how}`;
        // 通过工具栏文字按钮进入文字模式，点画布打字
        await b.click('button[aria-label="文本"]');
        await b.wait(slot + ' .canvas-plane[data-mode="text"]');
        await b.clickAt(820, 260 + index * 120);
        await b.wait('[data-testid="free-text-editor"]');
        await waitFor(async () => b.evaluate(() => document.activeElement?.dataset?.testid === 'free-text-editor'), '编辑器聚焦');
        await b.call('Input.insertText', { text });
        const style = await b.evaluate(() => {
          const cs = getComputedStyle(document.querySelector('[data-testid="free-text-editor"]'));
          return { bg: cs.backgroundColor, border: cs.borderTopWidth };
        });
        assert.equal(style.bg, 'rgba(0, 0, 0, 0)', '编辑态输入框背景应透明');
        assert.equal(style.border, '0px');
        if (how === '空白提交') await b.clickAt(1200, 700);
        else await b.key('Escape');
        await waitFor(async () => (await readJson(canvasFile)).elements?.some(e => e.text === text), `文本已落盘：${text}`);
        const saved = (await readJson(canvasFile)).elements.find(e => e.text === text);
        assert.equal(saved.scene, expectedScene);
        await waitFor(async () => {
          const node = (await readJson(layoutFile)).nodes?.[saved.id];
          return Boolean(node && Number.isFinite(node.x) && Number.isFinite(node.y) && node.w === undefined);
        }, '自动宽度文本布局已落盘');
        const visible = () => b.evaluate((id, t) => {
          const el = document.querySelector(`.canvas-scene-slot:not([inert]) [data-element="${id}"]`);
          const body = el?.querySelector('.canvas-free-text-body');
          const r = el?.getBoundingClientRect();
          return Boolean(body && body.textContent === t && r.width > 0 && r.height > 0);
        }, saved.id, text);
        await waitFor(visible, `提交后文本可见：${text}`);
        assert.equal(await b.evaluate(() => document.querySelector('[data-testid="free-text-editor"]') === null), true, '编辑器应关闭且未另起新草稿');
        assert.equal((await readJson(canvasFile)).elements.length, index + 1, '点空白不应产生额外元素');
        await b.call('Page.reload', { ignoreCache: true });
        await b.wait('.canvas-plane[data-mode="preview"]');
        await waitFor(visible, `刷新后文本仍可见：${text}`);
      }
      assert.deepEqual(errors, []);
    });
  } finally {
    app.server.closeAllConnections();
    await app.close();
    await removeTempDir(temporary);
  }
}

await runCase('总览', false);
await runCase('分组', true);
