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
// 相机可能仍在动画中：等目标矩形连续两次采样不变后再取点击坐标，避免按到过期位置（文本元素宽度随内容变化后尤为明显）。
async function settledCenter(b, read, arg) {
  let last = null;
  for (let i = 0; i < 40; i++) {
    const cur = await b.evaluate(read, arg);
    if (last && Math.abs(cur.x - last.x) < 0.5 && Math.abs(cur.y - last.y) < 0.5) return cur;
    last = cur;
    await new Promise(resolve => setTimeout(resolve, 120));
  }
  return last;
}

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
  groups: [
    { id: 'flow-main', title: '主流程', kind: 'flow' },
    { id: 'flow-b', title: '第二流程', kind: 'flow' },
  ],
  pages: [],
  scenes: [
    { id: 'b1', parent: 'flow-main', title: '首页', status: 'ready', source: { kind: 'image', src: 'assets/screen.svg' }, device: 'phone' },
    { id: 'b2', parent: 'flow-b', title: '次页', status: 'ready', source: { kind: 'image', src: 'assets/screen.svg' }, device: 'phone' },
  ],
  links: [],
};
const initialLayout = {
  schema: 'miyoo/0',
  nodes: { 'flow-main': { x: 0, y: 0 }, b1: { x: 0, y: 0 }, 'flow-b': { x: 0, y: 1200 }, b2: { x: 0, y: 0 } },
  view: { x: 0, y: 0, zoom: 0.6, focus: 'b1' },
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
    assert.equal(afterTextCanvas.groups.length, 2);
    assert.equal(afterTextCanvas.scenes.length, 2);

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
    // 等图片的布局节点也落盘（addElement 先写 canvas 再写 layout），避免紧接着的打字提交撞上「正在保存另一项修改」
    await waitFor(async () => {
      const saved = await readJson(canvasFile);
      return Boolean((await readJson(layoutFile)).nodes?.[saved.elements[1].id]);
    }, '粘贴图片布局已落盘');
    await new Promise(resolve => setTimeout(resolve, 150));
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
    await waitFor(async () => b.evaluate(() => document.querySelector('[data-testid="free-text-editor"]')?.value === '直接打字内容'), '等待直接打字内容写入输入框');
    await b.call('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
    await b.call('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
    await waitFor(async () => {
      const saved = await readJson(canvasFile);
      return saved.elements?.length === 3 && saved.elements[2].text === '直接打字内容';
    }, 'T 工具打字已保存');

    // 4. 拖动与刷新持久化验证
    const txtId = (await readJson(canvasFile)).elements[2].id;
    await b.wait(`[data-element="${txtId}"]:not([data-element-editing="true"])`);
    await waitFor(async () => Boolean((await readJson(layoutFile)).nodes?.[txtId]), '等待新文本元素布局落盘');
    const beforeRect = (await readJson(layoutFile)).nodes[txtId];
    assert.equal(beforeRect.w, undefined, '新建短文本初始为自动宽度，不落盘固定 w');
    // 自动宽短文本渲染宽度贴合内容，明显窄于默认最大宽度 800。
    await waitFor(async () => b.evaluate(id => {
      const rendered = parseFloat(document.querySelector(`[data-element="${id}"]`)?.style.width);
      return rendered > 0 && rendered < 800;
    }, txtId), '等待新文本元素按内容渲染宽度（自动宽度）');
    const box = await settledCenter(b, id => {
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

    // 4a. 回弹回归：PATCH 布局延迟 500ms 时，松手后到布局刷新前，元素渲染位置必须始终等于最终位置（不得出现旧位置帧）
    await b.evaluate(() => {
      const nativeFetch = window.fetch.bind(window);
      window.fetch = async (input, init) => {
        if (String(init?.method).toUpperCase() === 'PATCH' && String(input).includes('/api/layout')) {
          await new Promise(resolve => setTimeout(resolve, 500));
        }
        return nativeFetch(input, init);
      };
    });
    const dragStart = await settledCenter(b, id => {
      const r = document.querySelector(`[data-element="${id}"]`).getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    }, txtId);
    const beforeDelayRect = (await readJson(layoutFile)).nodes[txtId];
    await b.mouse('mouseMoved', dragStart.x, dragStart.y, 'none');
    await b.mouse('mousePressed', dragStart.x, dragStart.y, 'left', 1);
    await b.mouse('mouseMoved', dragStart.x + 60, dragStart.y + 50, 'left', 1);
    await b.mouse('mouseMoved', dragStart.x + 90, dragStart.y + 70, 'left', 1);
    await new Promise(resolve => setTimeout(resolve, 120));
    await b.evaluate(id => {
      window.__frames = [];
      window.__sampling = true;
      const node = document.querySelector(`[data-element="${id}"]`);
      const tick = () => {
        const el = document.querySelector(`[data-element="${id}"]`) ?? node;
        const r = el.getBoundingClientRect();
        window.__frames.push([Math.round(r.left * 10) / 10, Math.round(r.top * 10) / 10]);
        if (window.__sampling) requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
    }, txtId);
    await new Promise(resolve => setTimeout(resolve, 60));
    await b.mouse('mouseReleased', dragStart.x + 90, dragStart.y + 70, 'left');
    await waitFor(async () => {
      const r = (await readJson(layoutFile)).nodes[txtId];
      return r && r.x !== beforeDelayRect.x;
    }, '延迟保存后布局已落盘', 5000);
    await new Promise(resolve => setTimeout(resolve, 400));
    const frames = await b.evaluate(() => { window.__sampling = false; return window.__frames; });
    const finalFrame = frames.at(-1);
    assert.ok(frames.length > 20, `应采样到足够帧 (${frames.length})`);
    const stray = frames.filter(([x, y]) => Math.abs(x - finalFrame[0]) > 1 || Math.abs(y - finalFrame[1]) > 1);
    assert.deepEqual(stray, [], '松手后到布局刷新前不得出现与最终位置不同的帧（回弹）');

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
    await waitFor(async () => b.evaluate(() => document.querySelector('[data-testid="free-text-editor"]')?.value === '直接打字内容·已改'), '等待再编辑内容写入输入框');
    await b.call('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
    await b.call('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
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
    await new Promise(resolve => setTimeout(resolve, 100));
    const seRect = (await readJson(layoutFile)).nodes[imgId];
    assert.ok(Math.abs(seRect.w / seRect.h - 1.5) < 0.03, `图片 se 缩放应保持原始 3:2 比例 (${seRect.w}x${seRect.h})`);

    // 4d. 图片 nw 角拖到极小：最小尺寸保护且不变形；撤销还原
    await b.wait(`[data-element="${imgId}"][data-element-selected="true"] [data-element-resize-handle="nw"]`);
    const nwPoint = await b.evaluate(id => {
      const r = document.querySelector(`[data-element="${id}"] [data-element-resize-handle="nw"]`).getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    }, imgId);
    await b.mouse('mouseMoved', nwPoint.x, nwPoint.y, 'none');
    await b.mouse('mousePressed', nwPoint.x, nwPoint.y, 'left', 1);
    await b.mouse('mouseMoved', nwPoint.x + 400, nwPoint.y + 300, 'left', 1);
    await b.mouse('mouseReleased', nwPoint.x + 400, nwPoint.y + 300, 'left');
    await waitFor(async () => {
      const r = (await readJson(layoutFile)).nodes[imgId];
      return r && r.w < seRect.w;
    }, '图片 nw 缩小已保存');
    const tinyRect = (await readJson(layoutFile)).nodes[imgId];
    assert.ok(tinyRect.w >= 24 && tinyRect.h >= 24, `最小尺寸保护 (${tinyRect.w}x${tinyRect.h})`);
    assert.ok(Math.abs(tinyRect.w / tinyRect.h - 1.5) < 0.1, `极小尺寸仍保持比例 (${tinyRect.w}x${tinyRect.h})`);
    await new Promise(resolve => setTimeout(resolve, 100));
    await b.focus('.canvas-plane');
    await b.call('Input.dispatchKeyEvent', { type: 'keyDown', key: 'z', code: 'KeyZ', windowsVirtualKeyCode: 90, modifiers: mod });
    await b.call('Input.dispatchKeyEvent', { type: 'keyUp', key: 'z', code: 'KeyZ', windowsVirtualKeyCode: 90, modifiers: mod });
    await waitFor(async () => {
      const r = (await readJson(layoutFile)).nodes[imgId];
      return r && r.w === seRect.w && r.h === seRect.h;
    }, '撤销图片缩放还原宽高');
    await new Promise(resolve => setTimeout(resolve, 100));

    // 4e. 图片上传路由：带项目 slug 前缀可达，无前缀路径不可上传
    const uploadStatus = await b.evaluate(async slug => {
      const png = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
      const withSlug = await fetch(`/${slug}/api/assets`, { method: 'POST', headers: { 'Content-Type': 'image/png' }, body: png });
      const bare = await fetch('/api/assets', { method: 'POST', headers: { 'Content-Type': 'image/png' }, body: png });
      return { withSlug: withSlug.status, bare: bare.status };
    }, app.slug);
    assert.equal(uploadStatus.withSlug, 201);
    assert.equal(uploadStatus.bare, 404);

    // 5. 选中删除与撤销重做
    await b.evaluate(id => {
      document.querySelector(`[data-element="${id}"]`)?.click();
    }, txtId);
    await b.wait(`[data-element="${txtId}"][data-element-selected="true"]`);
    await b.focus('.canvas-plane');
    await b.key('Backspace');
    await waitFor(async () => (await readJson(canvasFile)).elements.length === 2, '删除自由元素生效');
    await waitFor(async () => !(await readJson(layoutFile)).nodes?.[txtId], '删除自由元素布局同步');
    await waitFor(async () => !(await b.query(`[data-element="${txtId}"]`)), '删除自由元素 DOM 同步');
    await new Promise(resolve => setTimeout(resolve, 80));

    await b.call('Input.dispatchKeyEvent', { type: 'keyDown', key: 'z', code: 'KeyZ', windowsVirtualKeyCode: 90, modifiers: mod });
    await b.call('Input.dispatchKeyEvent', { type: 'keyUp', key: 'z', code: 'KeyZ', windowsVirtualKeyCode: 90, modifiers: mod });
    await waitFor(async () => (await readJson(canvasFile)).elements.length === 3, '撤销删除生效');
    await waitFor(async () => Boolean((await readJson(layoutFile)).nodes?.[txtId]), '撤销删除布局同步');
    await b.wait(`[data-element="${txtId}"]`);
    await new Promise(resolve => setTimeout(resolve, 80));

    await b.call('Input.dispatchKeyEvent', { type: 'keyDown', key: 'z', code: 'KeyZ', windowsVirtualKeyCode: 90, modifiers: mod | shift });
    await b.call('Input.dispatchKeyEvent', { type: 'keyUp', key: 'z', code: 'KeyZ', windowsVirtualKeyCode: 90, modifiers: mod | shift });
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

    // 7. B1 & S7 回归：非首个分组粘贴后切总览坐标一致 + 框选命中自由元素
    await b.click('[data-scene-order-id="flow-b"] .scene-nav-item');
    await b.wait('.canvas-scene-slot:not([inert]) [data-board="b2"]');
    await waitFor(async () => b.evaluate(() => {
      const planeEl = document.querySelector('.canvas-scene-slot:not([inert]) .canvas-plane');
      const r = document.querySelector('.canvas-scene-slot:not([inert]) [data-board="b2"]')?.getBoundingClientRect();
      return Boolean(planeEl && !planeEl.hasAttribute('data-camera-moving') && r && r.width > 0 && r.bottom > 0 && r.top < window.innerHeight);
    }), '等待第二分组视口就位');
    const pastePt = await b.evaluate(() => {
      const b2 = document.querySelector('.canvas-scene-slot:not([inert]) [data-board="b2"]')?.getBoundingClientRect();
      const x = Math.min(window.innerWidth - 180, (b2?.right ?? 600) + 140);
      const y = Math.max(140, Math.min(window.innerHeight - 160, (b2?.top ?? 200) + 80));
      return { x, y };
    });
    await b.mouse('mouseMoved', pastePt.x, pastePt.y, 'none');
    await b.evaluate(() => {
      document.querySelector('.canvas-scene-slot:not([inert]) .canvas-plane')?.focus();
      const dt = new DataTransfer();
      dt.setData('text/plain', 'B组自由文本');
      window.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
    });
    await waitFor(async () => (await readJson(canvasFile)).elements.some(e => e.text === 'B组自由文本'), '第二分组粘贴保存');
    const gbEl = (await readJson(canvasFile)).elements.find(e => e.text === 'B组自由文本');
    assert.equal(gbEl.scene, 'flow-b');
    await waitFor(async () => Boolean((await readJson(layoutFile)).nodes?.[gbEl.id]), '第二分组元素布局落盘');
    const gbRect = (await readJson(layoutFile)).nodes[gbEl.id];

    await b.wait(`.canvas-scene-slot:not([inert]) [data-element="${gbEl.id}"]`);

    // 框选命中自由元素
    const gbBox = await b.evaluate(id => {
      const r = document.querySelector(`.canvas-scene-slot:not([inert]) [data-element="${id}"]`).getBoundingClientRect();
      return { left: r.left, top: r.top, right: r.right, bottom: r.bottom };
    }, gbEl.id);
    // 默认宽 800 的文本会压在画板上方，框选起点取画板左侧外的空白画布，拖入元素范围。
    const boardLeft = await b.evaluate(() => document.querySelector('.canvas-scene-slot:not([inert]) [data-board="b2"]').getBoundingClientRect().left);
    const marqueeStart = { x: boardLeft - 60, y: gbBox.bottom + 40 };
    await b.clickAt(marqueeStart.x, marqueeStart.y);
    await waitFor(async () => !(await b.query(`.canvas-scene-slot:not([inert]) [data-element="${gbEl.id}"][data-element-selected="true"]`)), '清空选中');
    await b.mouse('mouseMoved', marqueeStart.x, marqueeStart.y, 'none');
    await b.mouse('mousePressed', marqueeStart.x, marqueeStart.y, 'left', 1);
    await b.mouse('mouseMoved', gbBox.left + 100, gbBox.top - 10, 'left', 1);
    await b.wait('[data-testid="canvas-marquee"]');
    await b.mouse('mouseReleased', gbBox.left + 100, gbBox.top - 10);
    await b.wait(`.canvas-scene-slot:not([inert]) [data-element="${gbEl.id}"][data-element-selected="true"]`);

    // 切换到全部场景（总览），验证世界坐标与分组视图完全一致
    await b.evaluate(() => {
      const btn = [...document.querySelectorAll('.scene-nav-item')].find(el => el.textContent?.includes('全部场景'));
      btn?.click();
    });
    await b.wait(`.canvas-scene-slot:not([inert]) [data-element="${gbEl.id}"]`);
    const ovTransform = await b.evaluate(id => {
      return document.querySelector(`.canvas-scene-slot:not([inert]) [data-element="${id}"]`)?.closest('.react-flow__node')?.style.transform;
    }, gbEl.id);
    assert.equal(ovTransform, `translate(${gbRect.x}px, ${gbRect.y}px)`);

    // 8. 长文本自动换行与高度自适应：完整显示不被裁切，缩窄宽度自动撑高，撤销恢复原宽高与文本
    const longText = '这是一段用于验证画布自由文本自动换行与完整显示的中英文混合长文本内容，包含超长连续URL：https://example.com/very/long/continuous/segment/without/spaces/abcdefg1234567890。';
    await b.evaluate(text => {
      document.querySelector('.canvas-scene-slot:not([inert]) .canvas-plane')?.focus();
      const dt = new DataTransfer();
      dt.setData('text/plain', text);
      window.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
    }, longText);
    await waitFor(async () => (await readJson(canvasFile)).elements.some(e => e.text === longText), '长文本粘贴落盘');
    const longEl = (await readJson(canvasFile)).elements.find(e => e.text === longText);
    await waitFor(async () => Boolean((await readJson(layoutFile)).nodes?.[longEl.id]), '长文本布局落盘');
    const pastedLongRect = (await readJson(layoutFile)).nodes[longEl.id];
    await b.wait(`.canvas-scene-slot:not([inert]) [data-element="${longEl.id}"]`);
    const pastedMetrics = await b.evaluate(id => {
      const el = document.querySelector(`.canvas-scene-slot:not([inert]) [data-element="${id}"]`);
      const body = el?.querySelector('.canvas-free-text-body');
      const cs = body ? getComputedStyle(body) : null;
      return {
        overflow: cs?.overflow,
        textOverflow: cs?.textOverflow,
        whiteSpace: cs?.whiteSpace,
        scrollHeight: body?.scrollHeight ?? 0,
        clientHeight: body?.clientHeight ?? 0,
        scrollWidth: body?.scrollWidth ?? 0,
        clientWidth: body?.clientWidth ?? 0,
        elHeight: el?.getBoundingClientRect().height ?? 0,
      };
    }, longEl.id);
    assert.notEqual(pastedMetrics.overflow, 'hidden', '长文本展示态不应设置 overflow: hidden');
    assert.notEqual(pastedMetrics.textOverflow, 'ellipsis', '长文本不应使用 ellipsis 省略');
    assert.equal(pastedMetrics.whiteSpace, 'pre-wrap', '长文本应保留 pre-wrap 自动换行');
    assert.ok(pastedMetrics.scrollHeight <= pastedMetrics.clientHeight + 1, `长文本高度应完整撑开 (${pastedMetrics.scrollHeight} <= ${pastedMetrics.clientHeight})`);
    assert.ok(pastedMetrics.scrollWidth <= pastedMetrics.clientWidth + 1, `长连续字符串应在宽度内换行 (${pastedMetrics.scrollWidth} <= ${pastedMetrics.clientWidth})`);

    // 拖动左侧（w）手柄向右收窄最大宽度：右边缘锚定，高度应随换行增加自动撑大并落盘
    await b.evaluate(id => {
      document.querySelector(`.canvas-scene-slot:not([inert]) [data-element="${id}"]`)?.click();
    }, longEl.id);
    await b.wait(`.canvas-scene-slot:not([inert]) [data-element="${longEl.id}"][data-element-selected="true"] [data-element-resize-handle="w"]`);
    const westPt = await settledCenter(b, id => {
      const r = document.querySelector(`.canvas-scene-slot:not([inert]) [data-element="${id}"] [data-element-resize-handle="w"]`).getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    }, longEl.id);
    await b.mouse('mouseMoved', westPt.x, westPt.y, 'none');
    await b.mouse('mousePressed', westPt.x, westPt.y, 'left', 1);
    await b.mouse('mouseMoved', westPt.x + 300, westPt.y, 'left', 1);
    await b.mouse('mouseReleased', westPt.x + 300, westPt.y, 'left');
    await waitFor(async () => {
      const rect = (await readJson(layoutFile)).nodes[longEl.id];
      return rect && Number.isFinite(rect.w) && rect.w < 800 && rect.h > pastedLongRect.h;
    }, '缩窄文本宽度后设为固定宽度、自动撑高并落盘');
    const narrowedRect = (await readJson(layoutFile)).nodes[longEl.id];
    await new Promise(resolve => setTimeout(resolve, 100));

    // 撤销缩窄宽度应还原自动宽度（移除 w）与旧 h
    await b.focus('.canvas-scene-slot:not([inert]) .canvas-plane');
    await b.call('Input.dispatchKeyEvent', { type: 'keyDown', key: 'z', code: 'KeyZ', windowsVirtualKeyCode: 90, modifiers: mod });
    await b.call('Input.dispatchKeyEvent', { type: 'keyUp', key: 'z', code: 'KeyZ', windowsVirtualKeyCode: 90, modifiers: mod });
    await waitFor(async () => {
      const rect = (await readJson(layoutFile)).nodes[longEl.id];
      return rect && rect.w === undefined && rect.h === pastedLongRect.h;
    }, '撤销调宽同时还原自动宽度与 h');
    assert.ok(narrowedRect.h > pastedLongRect.h);

    // 短文本（自动宽度）同样可直接向右拉宽并切换为固定宽度
    await b.evaluate(() => {
      const dt = new DataTransfer();
      dt.setData('text/plain', '阿萨德发');
      window.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
    });
    await waitFor(async () => (await readJson(canvasFile)).elements.some(e => e.text === '阿萨德发'), '短文本粘贴落盘');
    const shortEl = (await readJson(canvasFile)).elements.find(e => e.text === '阿萨德发');
    await b.wait(`.canvas-scene-slot:not([inert]) [data-element="${shortEl.id}"][data-element-selected="true"] [data-element-resize-handle="e"]`);
    const shortInitialW = await b.evaluate(id => parseFloat(document.querySelector(`.canvas-scene-slot:not([inert]) [data-element="${id}"]`).style.width), shortEl.id);
    const eastPt = await settledCenter(b, id => {
      const r = document.querySelector(`.canvas-scene-slot:not([inert]) [data-element="${id}"] [data-element-resize-handle="e"]`).getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    }, shortEl.id);
    await b.mouse('mouseMoved', eastPt.x, eastPt.y, 'none');
    await b.mouse('mousePressed', eastPt.x, eastPt.y, 'left', 1);
    await b.mouse('mouseMoved', eastPt.x + 120, eastPt.y, 'left', 1);
    await b.mouse('mouseReleased', eastPt.x + 120, eastPt.y, 'left');
    await waitFor(async () => {
      const rect = (await readJson(layoutFile)).nodes[shortEl.id];
      const rendered = await b.evaluate(id => parseFloat(document.querySelector(`.canvas-scene-slot:not([inert]) [data-element="${id}"]`).style.width), shortEl.id);
      return Number.isFinite(rect?.w) && rect.w > shortInitialW + 40 && rendered === rect.w;
    }, '短文本向右拉宽后立即变为固定宽度并落盘');

    assert.deepEqual(errors, []);
  });
} finally {
  app.server.closeAllConnections();
  await app.close();
  await removeTempDir(temporary);
}
