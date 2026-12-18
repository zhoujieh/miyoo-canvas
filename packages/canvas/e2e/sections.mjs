import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { start } from '../../server/src/server.mjs';
import { removeTempDir, waitFor, withBrowser } from './cdp.mjs';

const meta = 4;
const ctrl = 2;
const shift = 8;
const mod = process.platform === 'darwin' ? meta : ctrl;
const plane = '.canvas-plane';
const inspector = '#canvas-inspector:not([inert])';
const sectionSel = id => `[data-section="${id}"]`;
const sectionTitle = id => `${sectionSel(id)} [data-testid="section-title"]`;
const boardTitle = id => `[data-board="${id}"] .board-title`;
const readJson = async file => JSON.parse(await readFile(file, 'utf8'));

const temporary = await mkdtemp(path.join(tmpdir(), 'miyoo-sections-e2e-'));
const project = path.join(temporary, 'project');
const canvasDir = path.join(project, 'canvas');
const assetsDir = path.join(project, 'assets');
await Promise.all([mkdir(canvasDir, { recursive: true }), mkdir(assetsDir, { recursive: true })]);

const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="320" height="480"><rect width="320" height="480" fill="#e2e8f0"/></svg>';
await writeFile(path.join(assetsDir, 'screen.svg'), svg);

const initialCanvas = {
  schema: 'miyoo/0',
  title: 'Section 验收',
  groups: [
    { id: 'sec-a', title: '登录流程', kind: 'flow' },
    { id: 'sec-empty', title: '空分组' },
  ],
  pages: [],
  scenes: [
    { id: 'b1', parent: 'sec-a', title: '登录', source: { kind: 'image', src: 'assets/screen.svg' }, device: { w: 320, h: 480 } },
    { id: 'b2', parent: 'sec-a', title: '注册', source: { kind: 'image', src: 'assets/screen.svg' }, device: { w: 320, h: 480 } },
  ],
  links: [{ id: 'l1', from: 'b1', to: 'b2', kind: 'flow' }],
};

const initialLayout = {
  schema: 'miyoo/0',
  nodes: {
    'sec-a': { x: 0, y: 0, w: 920, h: 660 },
    b1: { x: 48, y: 92 },
    b2: { x: 520, y: 92 },
    'sec-empty': { x: 1080, y: 0, w: 480, h: 360 },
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

async function dblClick(b, selector) {
  await b.wait(selector);
  const [x, y] = await b.point(selector);
  await b.call('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'none', buttons: 0 });
  await b.call('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', buttons: 1, clickCount: 1 });
  await b.call('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', buttons: 0, clickCount: 1 });
  await b.call('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', buttons: 1, clickCount: 2 });
  await b.call('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', buttons: 0, clickCount: 2 });
}

async function dragBy(b, selector, dx, dy) {
  await b.wait(selector);
  const [x, y] = await b.point(selector);
  await b.call('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'none', buttons: 0 });
  await b.call('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', buttons: 1, clickCount: 1 });
  const steps = 6;
  for (let i = 1; i <= steps; i++) {
    await b.call('Input.dispatchMouseEvent', {
      type: 'mouseMoved',
      x: x + (dx * i) / steps,
      y: y + (dy * i) / steps,
      button: 'left',
      buttons: 1,
    });
  }
  await b.call('Input.dispatchMouseEvent', { type: 'mouseReleased', x: x + dx, y: y + dy, button: 'left', buttons: 0, clickCount: 1 });
}

try {
  await withBrowser(path.join(temporary, 'chrome'), async b => {
    const errors = [];
    b.on('Runtime.exceptionThrown', params => errors.push(params.exceptionDetails.exception?.description || 'exception'));
    await b.call('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await b.call('Page.navigate', { url: app.origin + '/' + app.slug + '/?scene=.' });
    await b.wait(plane + '[data-mode="preview"]');
    await b.wait(plane + '[data-board-move-enabled="true"]');

    // 1. 总览视角渲染 Section 容器与空分组虚线框
    await b.wait(sectionSel('sec-a'));
    await b.wait(sectionSel('sec-empty') + '[data-section-empty="true"]');
    const emptyBorderStyle = await b.evaluate(() => getComputedStyle(document.querySelector('[data-section="sec-empty"] .section-surface')).borderStyle);
    assert.equal(emptyBorderStyle, 'dashed', '空分组应渲染为虚线框');

    // 2. 双击画板标题打开右侧面板并聚焦全选「标题」；再次双击保持打开不误关
    await dblClick(b, boardTitle('b1'));
    await b.wait(inspector);
    await waitFor(() => b.evaluate(() => {
      const el = document.activeElement;
      return el?.tagName === 'INPUT' && el.getAttribute('aria-label') === '标题' && el.selectionStart === 0 && el.selectionEnd === el.value.length;
    }), '双击画板标题后自动聚焦并全选标题输入框');

    await dblClick(b, boardTitle('b1'));
    await waitFor(() => b.evaluate(() => Boolean(document.querySelector('#canvas-inspector:not([inert])'))), '面板已打开时再次双击保持打开');

    // 3. 双击分组标题打开分组面板、聚焦全选并重命名，再撤销
    await dblClick(b, sectionTitle('sec-a'));
    await b.wait(`${inspector} [data-group-properties="sec-a"]`);
    await waitFor(() => b.evaluate(() => {
      const el = document.activeElement;
      return el?.tagName === 'INPUT' && el.getAttribute('aria-label') === '标题' && el.value === '登录流程' && el.selectionStart === 0 && el.selectionEnd === el.value.length;
    }), '双击分组标题后自动聚焦并全选分组标题');

    await b.call('Input.insertText', { text: '账号认证' });
    await b.key('Enter');
    await waitFor(async () => (await readJson(canvasFile)).groups.find(g => g.id === 'sec-a')?.title === '账号认证', '分组重命名落盘');
    await waitFor(() => b.evaluate(() => !document.querySelector('[data-group-properties] button[type="submit"]')), '重命名提交按钮消失');

    // 取消聚焦并关闭面板，然后 Cmd+Z 撤销重命名
    await b.key('Escape');
    await waitFor(() => b.evaluate(() => !document.querySelector('#canvas-inspector:not([inert])')), '关闭分组属性面板');
    await b.evaluate(() => document.querySelector('.canvas-plane')?.focus());
    await b.wait('button[aria-label="撤销属性修改"]:not(:disabled)');
    await b.key('z', mod);
    await waitFor(async () => (await readJson(canvasFile)).groups.find(g => g.id === 'sec-a')?.title === '登录流程', 'Cmd+Z 撤销分组重命名');

    // 4. 整组拖动 Section 标题胶囊：仅更新 Section 自身坐标，子画板相对坐标不变
    const beforeLayout = await readJson(layoutFile);
    await dragBy(b, sectionTitle('sec-a'), 90, 45);
    await waitFor(async () => {
      const next = await readJson(layoutFile);
      return next.nodes['sec-a'].x !== beforeLayout.nodes['sec-a'].x || next.nodes['sec-a'].y !== beforeLayout.nodes['sec-a'].y;
    }, '拖动 Section 后坐标落盘');
    const afterDrag = await readJson(layoutFile);
    assert.deepEqual(afterDrag.nodes.b1, beforeLayout.nodes.b1, '显式 Section 整组平移不应改动子画板相对坐标');

    // Cmd+Z 撤销整组拖动
    await b.evaluate(() => document.querySelector('.canvas-plane')?.focus());
    await b.key('z', mod);
    await waitFor(async () => {
      const next = await readJson(layoutFile);
      return next.nodes['sec-a'].x === beforeLayout.nodes['sec-a'].x && next.nodes['sec-a'].y === beforeLayout.nodes['sec-a'].y;
    }, 'Cmd+Z 撤销 Section 拖动');

    // 5. 选中空分组按 Delete 删除，再 Cmd+Z 恢复
    await b.click(sectionTitle('sec-empty'));
    await b.wait(sectionSel('sec-empty') + '[data-section-selected="true"]');
    await b.key('Delete');
    await waitFor(async () => {
      const [c, l] = await Promise.all([readJson(canvasFile), readJson(layoutFile)]);
      return !c.groups.some(g => g.id === 'sec-empty') && !l.nodes['sec-empty'];
    }, 'Delete 删除空分组');
    await waitFor(() => b.evaluate(() => !document.querySelector('[data-section="sec-empty"]')), '空分组 DOM 移除');
    await b.wait('button[aria-label="撤销属性修改"]:not(:disabled)');
    await b.evaluate(() => document.querySelector('.canvas-plane')?.focus());
    await b.key('z', mod);
    await b.wait('[data-section="sec-empty"]');
    await b.wait('[data-section="sec-a"]');

    // 6. 解散分组保留画板，再 Cmd+Z 恢复
    await b.click(`${sectionSel('sec-a')} [data-testid="section-title-info"]`);
    await b.wait(`${inspector} [data-group-dissolve]:not(:disabled)`);
    await b.click(`${inspector} [data-group-dissolve]`);
    await waitFor(async () => {
      const [c, l] = await Promise.all([readJson(canvasFile), readJson(layoutFile)]);
      return !c.groups.some(g => g.id === 'sec-a') && c.scenes.length === 2 && !c.scenes[0].parent && !l.nodes['sec-a'];
    }, '解散分组后保留画板并转为未分组');
    await waitFor(() => b.evaluate(() => !document.querySelector('[data-section="sec-a"]')), '解散后外框 DOM 移除');
    await b.wait('button[aria-label="撤销属性修改"]:not(:disabled)');
    await b.evaluate(() => document.querySelector('.canvas-plane')?.focus());
    await b.key('z', mod);
    await waitFor(async () => {
      const [c, l] = await Promise.all([readJson(canvasFile), readJson(layoutFile)]);
      return c.groups.some(g => g.id === 'sec-a') && Boolean(l.nodes['sec-a']);
    }, 'Cmd+Z 撤销解散分组');
    await b.wait('[data-section="sec-a"]');
    await b.wait('button[aria-label="重做属性修改"]:not(:disabled)');

    // 7. 删除含画板的分组（连同画板与连线一起删除），再 Cmd+Z 恢复
    await b.click(`${sectionSel('sec-a')} [data-testid="section-title-info"]`);
    await b.wait(`${inspector} [data-group-delete]:not(:disabled)`);
    await b.click(`${inspector} [data-group-delete]`);
    await waitFor(async () => {
      const [c, l] = await Promise.all([readJson(canvasFile), readJson(layoutFile)]);
      return !c.groups.some(g => g.id === 'sec-a') && c.scenes.length === 0 && c.links.length === 0 && !l.nodes['sec-a'] && !l.nodes.b1 && !l.nodes.b2;
    }, '删除含画板的分组连同画板与连线一并删除');
    await waitFor(() => b.evaluate(() => !document.querySelector('[data-section="sec-a"]')), '删除后分组 DOM 移除');
    await b.wait('button[aria-label="撤销属性修改"]:not(:disabled)');
    await b.evaluate(() => document.querySelector('.canvas-plane')?.focus());
    await b.key('z', mod);
    await waitFor(async () => {
      const [c, l] = await Promise.all([readJson(canvasFile), readJson(layoutFile)]);
      return c.groups.some(g => g.id === 'sec-a') && c.scenes.length === 2 && c.links.length === 1 && Boolean(l.nodes['sec-a']);
    }, 'Cmd+Z 撤销删除分组后完整恢复画板与连线');

    // 8. 多选画板一键建组（Shift+Click + 批量面板「创建分组」）
    await b.wait(boardTitle('b1'));
    await b.wait(boardTitle('b2'));
    await b.wait('button[aria-label="撤销属性修改"]:not(:disabled)').catch(() => {});
    const shiftClick = async selector => {
      const [x, y] = await b.point(selector);
      await b.call('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'none', buttons: 0, modifiers: shift });
      await b.call('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', buttons: 1, clickCount: 1, modifiers: shift });
      await b.call('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', buttons: 0, clickCount: 1, modifiers: shift });
    };
    await b.click(boardTitle('b1'));
    await b.wait('[data-board="b1"][data-board-selected="true"]');
    await shiftClick(boardTitle('b2'));
    await b.wait('[data-board="b2"][data-board-selected="true"]');
    await b.wait(`${inspector} [data-batch-group]:not(:disabled)`);
    await b.click(`${inspector} [data-batch-group]`);
    await waitFor(async () => (await readJson(canvasFile)).groups.length === 3, '多选画板一键创建新分组');

    // 9. 左侧栏新建空分组按钮
    await b.wait('[data-testid="scene-nav-add-group"]');
    await b.click('[data-testid="scene-nav-add-group"]');
    await waitFor(async () => (await readJson(canvasFile)).groups.length === 4, '左侧栏新建空分组');

    assert.deepEqual(errors, [], `不应有运行时异常: ${errors.join('\n')}`);
    console.log('PASS sections.mjs');
  });
} finally {
  await app.close();
  await removeTempDir(temporary);
}
