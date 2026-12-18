import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { start } from '../../server/src/server.mjs';
import { removeTempDir, waitFor, withBrowser } from './cdp.mjs';

const meta = 4;
const ctrl = 2;
const mod = process.platform === 'darwin' ? meta : ctrl;
const plane = '.canvas-plane';
const bannerSel = '[data-testid="layout-external-banner"]';
const restoreBtnSel = '[data-testid="layout-external-restore"]';
const arrangeBtnSel = '[data-testid="toolbar-auto-arrange"]';
const readJson = async file => JSON.parse(await readFile(file, 'utf8'));

const temporary = await mkdtemp(path.join(tmpdir(), 'miyoo-layout-kernel-e2e-'));
const project = path.join(temporary, 'project');
const canvasDir = path.join(project, 'canvas');
const assetsDir = path.join(project, 'assets');
await Promise.all([mkdir(canvasDir, { recursive: true }), mkdir(assetsDir, { recursive: true })]);

const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="320" height="480"><rect width="320" height="480" fill="#e2e8f0"/></svg>';
await writeFile(path.join(assetsDir, 'screen.svg'), svg);

const initialCanvas = {
  schema: 'miyoo/0',
  title: '布局内核与还原验收',
  groups: [
    { id: 'sec-a', title: '登录流程', kind: 'flow' },
    { id: 'sub-1', title: '区块一', kind: 'section', nav: false, parent: 'sec-a' },
    { id: 'sub-2', title: '区块二', kind: 'section', nav: false, parent: 'sec-a' },
  ],
  pages: [],
  scenes: [
    { id: 'b1', parent: 'sub-1', title: '登录', source: { kind: 'image', src: 'assets/screen.svg' }, device: { w: 320, h: 480 } },
    { id: 'b2', parent: 'sub-1', title: '注册', source: { kind: 'image', src: 'assets/screen.svg' }, device: { w: 320, h: 480 } },
  ],
  links: [{ id: 'l1', from: 'b1', to: 'b2', kind: 'flow' }],
};

// 刻意将 b1/b2 与 sub-2 错乱摆放，便于验证自动整理、320px Section 净距与一步撤销
const initialLayout = {
  schema: 'miyoo/0',
  nodes: {
    'sec-a': { x: 0, y: 0 },
    'sub-1': { x: 0, y: 0, w: 1040, h: 740 },
    'sub-2': { x: 1200, y: 900, w: 480, h: 360 },
    b1: { x: 420, y: 180 },
    b2: { x: 100, y: 144 },
  },
  view: { x: -80, y: -120, zoom: 0.45 },
};

const canvasFile = path.join(canvasDir, 'canvas.json');
const layoutFile = path.join(canvasDir, 'layout.json');
await Promise.all([
  writeFile(canvasFile, JSON.stringify(initialCanvas, null, 2) + '\n'),
  writeFile(layoutFile, JSON.stringify(initialLayout, null, 2) + '\n'),
]);

const app = await start({ project, port: 0 });

try {
  await withBrowser(path.join(temporary, 'chrome'), async b => {
    const errors = [];
    b.on('Runtime.exceptionThrown', params => errors.push(params.exceptionDetails.exception?.description || 'exception'));
    await b.call('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await b.call('Page.navigate', { url: app.origin + '/' + app.slug + '/?scene=sec-a' });
    await b.wait(plane + '[data-mode="preview"]');
    await b.wait(plane + '[data-board-move-enabled="true"]');
    await b.wait('[data-board="b1"]');
    await b.wait('[data-board="b2"]');

    // 1. 外部直改 canvas/layout.json（连续两次改动，累计 2 块画板位移）-> 提示准确并支持一键还原
    const ext1 = await readJson(layoutFile);
    ext1.nodes.b1 = { x: 1200, y: 900 };
    await writeFile(layoutFile, JSON.stringify(ext1, null, 2) + '\n');
    await waitFor(
      () => b.evaluate(sel => document.querySelector(sel)?.textContent?.includes('外部改动了 1 个画板位置'), bannerSel),
      '首次外部直改弹出提示（1 个画板）',
    );

    const ext2 = await readJson(layoutFile);
    ext2.nodes.b2 = { x: 1600, y: 900 };
    await writeFile(layoutFile, JSON.stringify(ext2, null, 2) + '\n');
    await waitFor(
      () => b.evaluate(sel => document.querySelector(sel)?.textContent?.includes('外部改动了 2 个画板位置'), bannerSel),
      '连续外部直改累计更新提示（2 个画板）',
    );

    // 校验「一键还原」为 primary 纯图标按钮（含 RotateCcw 与无障碍标签）并点击还原
    const restoreBtnMeta = await b.evaluate(sel => {
      const btn = document.querySelector(sel);
      if (!btn) return null;
      return {
        label: btn.getAttribute('aria-label'),
        variant: btn.getAttribute('data-variant'),
        text: btn.textContent?.trim() ?? '',
        hasGlyph: Boolean(btn.querySelector('[data-glyph="RotateCcw"]')),
      };
    }, restoreBtnSel);
    assert.deepEqual(restoreBtnMeta, {
      label: '一键还原',
      variant: 'primary',
      text: '',
      hasGlyph: true,
    });
    await b.click(restoreBtnSel);
    await waitFor(async () => {
      const l = await readJson(layoutFile);
      return l.nodes.b1?.x === 420 && l.nodes.b1?.y === 180 && l.nodes.b2?.x === 100 && l.nodes.b2?.y === 144;
    }, '一键还原完整恢复至首次外部改动前布局');
    await waitFor(() => b.evaluate(sel => !document.querySelector(sel), bannerSel), '还原后提示条关闭');

    // 等待一个轮询周期确认不触发二次误报
    await new Promise(resolve => setTimeout(resolve, 650));
    const reappeared = await b.evaluate(sel => Boolean(document.querySelector(sel)), bannerSel);
    assert.equal(reappeared, false, '还原后不得触发二次误报');

    // 2. 用户主动点击工具栏「自动整理」-> 排列整齐（相邻 Section 外框净距 320px），再按 Cmd/Ctrl+Z 一步完整还原
    const hasOuterSceneBox = await b.evaluate(() => Boolean(document.querySelector('[data-section="sec-a"]')));
    assert.equal(hasOuterSceneBox, false, '进入场景 sec-a 不得渲染外层 Section 容器框');
    await b.wait(arrangeBtnSel);
    await b.click(arrangeBtnSel);
    await waitFor(async () => {
      const l = await readJson(layoutFile);
      const s1 = l.nodes['sub-1'];
      const s2 = l.nodes['sub-2'];
      return l.nodes.b1?.x === 100 && l.nodes.b1?.y === 144 && l.nodes.b2?.x === 580 && l.nodes.b2?.y === 144
        && s1 && s2 && s2.y - (s1.y + s1.h) === 320;
    }, '点击自动整理后按连线拓扑与 Section 100px 内间距、320px 外框净距排列整齐');

    // 按 Cmd/Ctrl+Z 一步撤销自动整理
    await b.evaluate(() => document.querySelector('.canvas-plane')?.focus());
    await b.key('z', mod);
    await waitFor(async () => {
      const l = await readJson(layoutFile);
      return l.nodes.b1?.x === 420 && l.nodes.b1?.y === 180 && l.nodes.b2?.x === 100 && l.nodes.b2?.y === 144;
    }, 'Cmd/Ctrl+Z 一步撤销自动整理恢复原坐标');

    // 确认画布自身自动整理与撤销均不误触外部改动提示
    await new Promise(resolve => setTimeout(resolve, 650));
    const falseAlarm = await b.evaluate(sel => Boolean(document.querySelector(sel)), bannerSel);
    assert.equal(falseAlarm, false, '画布自身整理与撤销不得触发外部改动误报');

    assert.deepEqual(errors, [], `不应有运行时异常: ${errors.join('\n')}`);
    console.log('PASS layout-kernel.mjs');
  });
} finally {
  await app.close();
  await removeTempDir(temporary);
}
