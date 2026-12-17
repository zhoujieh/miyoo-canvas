import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { start } from '../../server/src/server.mjs';
import { removeTempDir, waitFor, withBrowser } from './cdp.mjs';

const meta = 4;
const ctrl = 2;
const shift = 8;
const mod = process.platform === 'darwin' ? meta : ctrl;
const plane = '.canvas-plane';
const readJson = async file => JSON.parse(await readFile(file, 'utf8'));

const temporary = await mkdtemp(path.join(tmpdir(), 'miyoo-free-elements-'));
const project = path.join(temporary, 'project');
const canvasDir = path.join(project, 'canvas');
const assetsDir = path.join(canvasDir, 'assets');
await Promise.all([mkdir(canvasDir, { recursive: true }), mkdir(assetsDir, { recursive: true })]);

const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="390" height="844"><rect width="390" height="844" fill="#e2e8f0"/></svg>';
await writeFile(path.join(assetsDir, 'screen.svg'), svg);

const initialCanvas = {
  schema: 'miyoo/0',
  title: '自由元素 E2E',
  groups: [{ id: 'flow-main', title: '主流程', kind: 'flow' }],
  pages: [],
  scenes: [
    { id: 'b1', parent: 'flow-main', title: '首页', status: 'ready', source: { kind: 'image', src: 'assets/screen.svg' }, device: 'phone' },
  ],
  links: [],
};
const initialLayout = {
  schema: 'miyoo/0',
  nodes: { 'flow-main': { x: 0, y: 0 }, b1: { x: 0, y: 0 } },
  view: { x: 0, y: 0, zoom: 0.6 },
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
    await b.call('Page.navigate', { url: app.origin + '/' + app.slug + '/' });
    await b.wait(plane + '[data-mode="preview"]');
    await b.wait('[data-board="b1"]');

    // 1. 焦点在画布时粘贴文本，不产生新画板或分组
    await b.evaluate(() => {
      document.querySelector('.canvas-plane')?.focus();
      const dt = new DataTransfer();
      dt.setData('text/plain', '粘贴的自由文本');
      window.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
    });
    await b.wait('[data-element-kind="text"]');
    await waitFor(async () => {
      const saved = await readJson(canvasFile);
      return saved.elements?.length === 1 && saved.elements[0].text === '粘贴的自由文本';
    }, '粘贴文本已写入 canvas.json');
    const afterTextCanvas = await readJson(canvasFile);
    assert.equal(afterTextCanvas.groups.length, 1);
    assert.equal(afterTextCanvas.scenes.length, 1);

    // 2. 焦点在画布时粘贴图片，文件存入项目 canvas/assets/
    await b.evaluate(async () => {
      const canvas = document.createElement('canvas');
      canvas.width = 120;
      canvas.height = 80;
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = '#3b82f6';
      ctx.fillRect(0, 0, 120, 80);
      const blob = await new Promise(resolve => canvas.toBlob(resolve, 'image/png'));
      const file = new File([blob], 'pasted.png', { type: 'image/png' });
      const dt = new DataTransfer();
      dt.items.add(file);
      window.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
    });
    await b.wait('[data-element-kind="image"]');
    await waitFor(async () => {
      const saved = await readJson(canvasFile);
      return saved.elements?.length === 2 && saved.elements[1].kind === 'image';
    }, '粘贴图片已写入 canvas.json');
    const assetFiles = await readdir(assetsDir);
    assert.ok(assetFiles.some(name => name.startsWith('pasted-') && name.endsWith('.png')), '图片文件应存入项目 assets 目录');

    // 3. 按 T 进入文本模式，点画布打字并用 Esc 结束，再双击编辑
    await b.evaluate(() => {
      document.querySelector('.canvas-plane')?.focus();
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 't', bubbles: true, cancelable: true }));
    });
    await b.wait(plane + '[data-mode="text"]');
    await b.call('Input.dispatchMouseEvent', { type: 'mousePressed', x: 450, y: 200, button: 'left', clickCount: 1 });
    await b.call('Input.dispatchMouseEvent', { type: 'mouseReleased', x: 450, y: 200, button: 'left', clickCount: 1 });
    await b.wait('[data-testid="free-text-editor"]');
    await waitFor(async () => b.evaluate(() => document.activeElement?.dataset?.testid === 'free-text-editor'), '等待文本编辑器聚焦');
    await b.call('Input.insertText', { text: '直接打字内容' });
    await b.call('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape' });
    await b.call('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape' });
    await waitFor(async () => {
      const saved = await readJson(canvasFile);
      return saved.elements?.length === 3 && saved.elements[2].text === '直接打字内容';
    }, 'T 工具打字已保存');

    // 4. 拖动与刷新持久化验证
    const txtId = (await readJson(canvasFile)).elements[2].id;
    await b.wait(`[data-element="${txtId}"]:not([data-element-editing="true"])`);
    await waitFor(async () => Boolean((await readJson(layoutFile)).nodes?.[txtId]), '等待新文本元素布局落盘');
    const beforeRect = (await readJson(layoutFile)).nodes[txtId];
    await waitFor(async () => b.evaluate((id, w) => document.querySelector(`[data-element="${id}"]`)?.style.width === `${w}px`, txtId, beforeRect.w), '等待新文本元素布局同步到画布');
    const box = await b.evaluate(id => {
      const r = document.querySelector(`[data-element="${id}"]`).getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    }, txtId);
    await b.mouse('mouseMoved', box.x, box.y, 'none');
    await b.mouse('mousePressed', box.x, box.y, 'left', 1);
    await b.mouse('mouseMoved', box.x + 80, box.y + 40, 'left', 1);
    await b.mouse('mouseReleased', box.x + 80, box.y + 40, 'left');
    await waitFor(async () => {
      const afterRect = (await readJson(layoutFile)).nodes[txtId];
      return afterRect && afterRect.x !== beforeRect.x;
    }, '自由元素拖动已保存');

    await b.call('Page.reload', { ignoreCache: true });
    await b.wait('[data-element="' + txtId + '"]');

    // 4b. 双击再编辑文本
    const txtBox = await b.evaluate(id => {
      const r = document.querySelector(`[data-element="${id}"]`).getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    }, txtId);
    await b.mouse('mouseMoved', txtBox.x, txtBox.y, 'none');
    await b.call('Input.dispatchMouseEvent', { type: 'mousePressed', x: txtBox.x, y: txtBox.y, button: 'left', clickCount: 1 });
    await b.call('Input.dispatchMouseEvent', { type: 'mouseReleased', x: txtBox.x, y: txtBox.y, button: 'left', clickCount: 1 });
    await b.call('Input.dispatchMouseEvent', { type: 'mousePressed', x: txtBox.x, y: txtBox.y, button: 'left', clickCount: 2 });
    await b.call('Input.dispatchMouseEvent', { type: 'mouseReleased', x: txtBox.x, y: txtBox.y, button: 'left', clickCount: 2 });
    await b.wait('[data-testid="free-text-editor"]');
    await waitFor(async () => b.evaluate(() => document.activeElement?.dataset?.testid === 'free-text-editor'), '等待再编辑文本框聚焦');
    await b.call('Input.insertText', { text: '·已改' });
    await b.call('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape' });
    await b.call('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape' });
    await waitFor(async () => (await readJson(canvasFile)).elements[2]?.text === '直接打字内容·已改', '双击再编辑已保存');
    await b.wait(`[data-element="${txtId}"]:not([data-element-editing="true"])`);

    // 4c. 选中并缩放图片元素
    const imgId = (await readJson(canvasFile)).elements[1].id;
    const beforeImgRect = (await readJson(layoutFile)).nodes[imgId];
    await b.evaluate(id => {
      document.querySelector(`[data-element="${id}"]`)?.click();
    }, imgId);
    await b.wait(`[data-element="${imgId}"][data-element-selected="true"] [data-element-resize-handle="se"]`);
    const handlePoint = await b.evaluate(id => {
      const r = document.querySelector(`[data-element="${id}"] [data-element-resize-handle="se"]`).getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    }, imgId);
    await b.mouse('mouseMoved', handlePoint.x, handlePoint.y, 'none');
    await b.mouse('mousePressed', handlePoint.x, handlePoint.y, 'left', 1);
    await b.mouse('mouseMoved', handlePoint.x + 60, handlePoint.y + 40, 'left', 1);
    await b.mouse('mouseReleased', handlePoint.x + 60, handlePoint.y + 40, 'left');
    await waitFor(async () => {
      const afterImgRect = (await readJson(layoutFile)).nodes[imgId];
      return afterImgRect && afterImgRect.w > beforeImgRect.w;
    }, '图片元素缩放已保存');

    // 5. 选中删除与撤销重做
    await b.evaluate(id => {
      document.querySelector(`[data-element="${id}"]`)?.click();
    }, txtId);
    await b.wait(`[data-element="${txtId}"][data-element-selected="true"]`);
    await b.call('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Backspace', code: 'Backspace' });
    await b.call('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Backspace', code: 'Backspace' });
    await waitFor(async () => (await readJson(canvasFile)).elements.length === 2, '删除自由元素生效');
    await waitFor(async () => !(await b.query(`[data-element="${txtId}"]`)), '删除自由元素 DOM 同步');

    await b.call('Input.dispatchKeyEvent', { type: 'keyDown', key: 'z', code: 'KeyZ', modifiers: mod });
    await b.call('Input.dispatchKeyEvent', { type: 'keyUp', key: 'z', code: 'KeyZ', modifiers: mod });
    await waitFor(async () => (await readJson(canvasFile)).elements.length === 3, '撤销删除生效');
    await b.wait(`[data-element="${txtId}"]`);

    await b.call('Input.dispatchKeyEvent', { type: 'keyDown', key: 'z', code: 'KeyZ', modifiers: mod | shift });
    await b.call('Input.dispatchKeyEvent', { type: 'keyUp', key: 'z', code: 'KeyZ', modifiers: mod | shift });
    await waitFor(async () => (await readJson(canvasFile)).elements.length === 2, '重做删除生效');

    // 6. 焦点在输入框时不触发画布粘贴
    await b.evaluate(() => {
      const input = document.createElement('input');
      document.body.appendChild(input);
      input.focus();
      const dt = new DataTransfer();
      dt.setData('text/plain', '不应落入画布');
      input.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
      input.remove();
    });
    await new Promise(resolve => setTimeout(resolve, 250));
    assert.equal((await readJson(canvasFile)).elements.length, 2);
    assert.deepEqual(errors, []);
  });
} finally {
  app.server.closeAllConnections();
  await app.close();
  await removeTempDir(temporary);
}
