import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { start } from '../../server/src/server.mjs';
import { removeTempDir, waitFor, withBrowser } from './cdp.mjs';

// 回归 #109：文字工具编辑态无 placeholder/描边/背景，初始一行，随行数增减自适应；字号调整入口。
const readJson = async file => JSON.parse(await readFile(file, 'utf8'));
const temporary = await mkdtemp(path.join(tmpdir(), 'miyoo-free-typing-'));
const project = path.join(temporary, 'project');
const canvasDir = path.join(project, 'canvas');
await mkdir(path.join(canvasDir, 'assets'), { recursive: true });
await writeFile(path.join(canvasDir, 'assets', 's.svg'), '<svg xmlns="http://www.w3.org/2000/svg" width="390" height="844"><rect width="390" height="844" fill="#e2e8f0"/></svg>');
await writeFile(path.join(canvasDir, 'canvas.json'), JSON.stringify({
  schema: 'miyoo/0', title: 'typing', groups: [{ id: 'grp', title: 'G', kind: 'flow' }], pages: [],
  scenes: [{ id: 'bd1', parent: 'grp', title: 'bd1', status: 'ready', source: { kind: 'image', src: 'assets/s.svg' }, device: 'phone' }],
  links: [],
}));
await writeFile(path.join(canvasDir, 'layout.json'), JSON.stringify({
  schema: 'miyoo/0', nodes: { grp: { x: 0, y: 0 }, bd1: { x: 0, y: 0 } }, view: { x: 0, y: 0, zoom: 1, focus: 'bd1' },
}));
const canvasFile = path.join(canvasDir, 'canvas.json');
const layoutFile = path.join(canvasDir, 'layout.json');
const app = await start({ project, port: 0 });
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

try {
  await withBrowser(path.join(temporary, 'chrome'), async b => {
    const errors = [];
    b.on('Runtime.exceptionThrown', params => errors.push(params.exceptionDetails.exception?.description || 'exception'));
    await b.call('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await b.call('Page.navigate', { url: app.origin + '/' + app.slug + '/' });
    await b.wait('[data-board="bd1"]');
    await sleep(600);

    const editorState = () => b.evaluate(() => {
      const editor = document.querySelector('[data-testid="free-text-editor"]');
      if (!editor) return null;
      const host = editor.closest('[data-element]');
      const cs = getComputedStyle(editor);
      const hs = getComputedStyle(host);
      return {
        placeholder: editor.getAttribute('placeholder'),
        rows: editor.rows,
        editorOutline: cs.outlineStyle, hostOutline: hs.outlineStyle,
        bg: cs.backgroundColor, caret: cs.caretColor, color: cs.color,
        height: editor.offsetHeight,
        hostHeight: host.offsetHeight,
        id: host.dataset.element,
      };
    });

    await b.click('button[aria-label="文本"]');
    await b.wait('.canvas-plane[data-mode="text"]');
    await b.clickAt(900, 300);
    await b.wait('[data-testid="free-text-editor"]');
    await waitFor(() => b.evaluate(() => document.activeElement?.dataset?.testid === 'free-text-editor'), '编辑器聚焦');

    // 空文本：无 placeholder、无描边、背景透明、可见光标，高度恰为一行
    let state = await editorState();
    assert.equal(state.placeholder, null, '不应有默认提示文本');
    assert.equal(state.rows, 1);
    assert.equal(state.editorOutline, 'none');
    assert.equal(state.hostOutline, 'none', '编辑中选中态轮廓不显示');
    assert.equal(state.bg, 'rgba(0, 0, 0, 0)');
    assert.equal(state.caret, state.color, '光标使用主文字色');
    assert.ok(Math.abs(state.height - 32) <= 1, `空文本初始高度应为一行 32px (${state.height})`);

    // 输入一行：仍是单行高度
    await b.call('Input.insertText', { text: '第一行文本' });
    await sleep(150);
    state = await editorState();
    assert.ok(Math.abs(state.height - 32) <= 1, `一行内容高度应为单行 (${state.height})`);
    assert.ok(Math.abs(state.hostHeight - state.height) <= 1, '外框高度与输入框一致');

    // Enter 手动换行：两行，高度约增加一个行高
    await b.key('Enter');
    await b.call('Input.insertText', { text: '第二行' });
    await sleep(150);
    state = await editorState();
    assert.ok(state.height > 32 + 20 && state.height < 32 + 28, `两行高度 (${state.height})`);

    // 删除第二行：高度缩回一行
    for (let i = 0; i < 4; i++) await b.key('Backspace');
    await sleep(150);
    state = await editorState();
    assert.ok(Math.abs(state.height - 32) <= 1, `删回一行后高度缩回 (${state.height})`);

    // 点空白提交，展示态高度与编辑态一致（不跳动）
    await b.clickAt(300, 700);
    await waitFor(async () => (await readJson(canvasFile)).elements?.some(e => e.text === '第一行文本'), '文本已落盘');
    const saved = (await readJson(canvasFile)).elements[0];
    await waitFor(async () => Boolean((await readJson(layoutFile)).nodes?.[saved.id]), '布局已落盘');
    const node = (await readJson(layoutFile)).nodes[saved.id];
    assert.ok(Math.abs(node.h - 32) <= 1, `落盘高度为单行 (${node.h})`);
    await b.wait(`[data-element="${saved.id}"]`);

    // 字号入口：选中文本后出现工具条（图片不出现见 free-elements），调大字号 → 高度重算并落盘，刷新后保持
    // 提交后文本保持选中（工具条随之出现），不再额外点击以免把选中点掉
    await b.wait(`[data-element="${saved.id}"][data-element-selected="true"]`);
    await b.wait('[data-testid="free-text-toolbar"]');
    // 工具条随元素定位，等其位置稳定后再点击
    let lastBox = '';
    await waitFor(async () => {
      const box = await b.evaluate(() => JSON.stringify(document.querySelector('[data-testid="free-text-toolbar"]').getBoundingClientRect()));
      const stable = box === lastBox;
      lastBox = box;
      return stable;
    }, '工具条位置稳定');
    await b.click('[data-testid="free-text-size-up"]');
    await waitFor(async () => (await readJson(canvasFile)).elements[0].fontSize === 17, '字号 +1 已落盘');
    await waitFor(async () => (await readJson(layoutFile)).nodes[saved.id].h === 33, '高度按新字号重算（17×1.45 取整+8）');
    await b.focus('[data-testid="free-text-size-input"] input');
    await b.evaluate(() => document.querySelector('[data-testid="free-text-size-input"] input').select());
    await b.call('Input.insertText', { text: '48' });
    await b.key('Enter');
    await waitFor(async () => (await readJson(canvasFile)).elements[0].fontSize === 48, '输入 48 已落盘');
    await waitFor(async () => (await readJson(layoutFile)).nodes[saved.id].h === Math.ceil(48 * 1.45) + 8, '字号 48 高度重算');
    // 夹取：输入 999 → 256
    await b.focus('[data-testid="free-text-size-input"] input');
    await b.evaluate(() => document.querySelector('[data-testid="free-text-size-input"] input').select());
    await b.call('Input.insertText', { text: '999' });
    await b.key('Enter');
    await waitFor(async () => (await readJson(canvasFile)).elements[0].fontSize === 256, '字号夹取到 256');
    await waitFor(async () => (await readJson(layoutFile)).nodes[saved.id].h >= Math.ceil(256 * 1.45) + 8, '字号 256 高度已重算落盘（超过 800 宽自然折行，高度不小于单行）');
    await sleep(500);
    // 撤销回到 48
    await b.focus('.canvas-plane');
    await b.call('Input.dispatchKeyEvent', { type: 'keyDown', key: 'z', code: 'KeyZ', windowsVirtualKeyCode: 90, modifiers: process.platform === 'darwin' ? 4 : 2 });
    await b.call('Input.dispatchKeyEvent', { type: 'keyUp', key: 'z', code: 'KeyZ', windowsVirtualKeyCode: 90, modifiers: process.platform === 'darwin' ? 4 : 2 });
    await waitFor(async () => (await readJson(canvasFile)).elements[0].fontSize === 48, '撤销字号回到 48');
    await sleep(600);
    await b.call('Page.reload', { ignoreCache: true });
    await b.wait(`[data-element="${saved.id}"]`);
    const afterReload = await b.evaluate(id => getComputedStyle(document.querySelector(`[data-element="${id}"]`)).fontSize, saved.id);
    assert.equal(afterReload, '48px', '刷新后字号保持');
    assert.deepEqual(errors, []);
  });
} finally {
  app.server.closeAllConnections();
  await app.close();
  await removeTempDir(temporary);
}
