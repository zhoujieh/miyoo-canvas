import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { start } from '../../server/src/server.mjs';
import { removeTempDir, waitFor, withBrowser } from './cdp.mjs';

// 回归 #109：布局保存冲突（409）时乐观位置回退并提示；保存进行中立刻撤销不被吞。
const meta = 4;
const ctrl = 2;
const mod = process.platform === 'darwin' ? meta : ctrl;
const temporary = await mkdtemp(path.join(tmpdir(), 'miyoo-save-recovery-'));
const project = path.join(temporary, 'project');
const canvasDir = path.join(project, 'canvas');
await mkdir(path.join(canvasDir, 'assets'), { recursive: true });
await writeFile(path.join(canvasDir, 'assets', 's.svg'), '<svg xmlns="http://www.w3.org/2000/svg" width="390" height="844"><rect width="390" height="844" fill="#e2e8f0"/></svg>');
await writeFile(path.join(canvasDir, 'canvas.json'), JSON.stringify({
  schema: 'miyoo/0', title: 'rec', groups: [{ id: 'grp', title: 'G', kind: 'flow' }], pages: [],
  scenes: [{ id: 'bd1', parent: 'grp', title: 'bd1', status: 'ready', source: { kind: 'image', src: 'assets/s.svg' }, device: 'phone' }],
  elements: [{ id: 'txt-r1', kind: 'text', scene: 'grp', text: '恢复测试文本' }],
  links: [],
}));
await writeFile(path.join(canvasDir, 'layout.json'), JSON.stringify({
  schema: 'miyoo/0', nodes: { grp: { x: 0, y: 0 }, bd1: { x: 0, y: 0 }, 'txt-r1': { x: 100, y: 600, w: 400, h: 40 } },
  view: { x: 0, y: 0, zoom: 0.6, focus: 'bd1' },
}));
const layoutFile = path.join(canvasDir, 'layout.json');
const readNode = async () => JSON.parse(await readFile(layoutFile, 'utf8')).nodes['txt-r1'];
const app = await start({ project, port: 0 });
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

try {
  await withBrowser(path.join(temporary, 'chrome'), async b => {
    const errors = [];
    b.on('Runtime.exceptionThrown', params => errors.push(params.exceptionDetails.exception?.description || 'exception'));
    await b.call('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await b.call('Page.navigate', { url: app.origin + '/' + app.slug + '/' });
    await b.wait('[data-element="txt-r1"]');
    await sleep(800);
    const rectOf = () => b.evaluate(() => {
      const r = document.querySelector('[data-element="txt-r1"]').getBoundingClientRect();
      return [r.left, r.top];
    });
    const drag = async (dx, dy) => {
      const p = await b.evaluate(() => {
        const r = document.querySelector('[data-element="txt-r1"]').getBoundingClientRect();
        return { x: r.left + 20, y: r.top + r.height / 2 };
      });
      await b.mouse('mouseMoved', p.x, p.y, 'none');
      await b.mouse('mousePressed', p.x, p.y, 'left', 1);
      for (let i = 1; i <= 5; i++) {
        await b.mouse('mouseMoved', p.x + dx * i / 5, p.y + dy * i / 5, 'left', 1);
        await sleep(12);
      }
      await b.mouse('mouseReleased', p.x + dx, p.y + dy, 'left');
    };
    const original = await readNode();
    const originalRect = await rectOf();

    // 1) 第 1 次布局 PATCH 返回 409：乐观位置回退到服务端真值，并提示「已恢复原位」
    await b.evaluate(() => {
      const nativeFetch = window.fetch.bind(window);
      let fired = false;
      window.fetch = async (input, init) => {
        if (!fired && String(init?.method).toUpperCase() === 'PATCH' && String(input).includes('/api/layout')) {
          fired = true;
          await new Promise(resolve => setTimeout(resolve, 300));
          return new Response(JSON.stringify({ message: 'conflict' }), { status: 409, headers: { 'Content-Type': 'application/json' } });
        }
        return nativeFetch(input, init);
      };
    });
    await drag(60, 30);
    await waitFor(async () => (await rectOf())[0] > originalRect[0] + 20, '乐观位置已生效');
    await waitFor(async () => (await b.evaluate(() => document.querySelector('.board-move-notice')?.textContent ?? '')).includes('已恢复原位'), '出现「已恢复原位」提示', 5000);
    await waitFor(async () => {
      const r = await rectOf();
      return Math.abs(r[0] - originalRect[0]) < 1.5 && Math.abs(r[1] - originalRect[1]) < 1.5;
    }, '乐观位置回退到服务端真值', 5000);
    assert.deepEqual(await readNode(), original, '409 后落盘位置未变');
    // 失败提示不会被紧接着的下一次保存开头清掉：此时再拖一次（保存会成功），提示在保存成功前仍在
    await b.evaluate(() => {
      const nativeFetch = window.fetch.bind(window);
      window.fetch = async (input, init) => {
        if (String(init?.method).toUpperCase() === 'PATCH' && String(input).includes('/api/layout')) {
          await new Promise(resolve => setTimeout(resolve, 400));
        }
        return nativeFetch(input, init);
      };
    });
    await drag(30, 0);
    await sleep(150);
    assert.ok((await b.evaluate(() => document.querySelector('.board-move-notice')?.textContent ?? '')).includes('已恢复原位'), '失败提示在下一次保存成功前保留');
    await waitFor(async () => (await readNode()).x !== original.x, '下一次成功保存落盘', 5000);
    await waitFor(async () => !(await b.evaluate(() => document.querySelector('.board-move-notice')?.textContent ?? '')), '成功保存后提示清除', 5000);
    // 还原，进入撤销排队场景
    await b.focus('.canvas-plane');
    await b.call('Input.dispatchKeyEvent', { type: 'keyDown', key: 'z', code: 'KeyZ', windowsVirtualKeyCode: 90, modifiers: mod });
    await b.call('Input.dispatchKeyEvent', { type: 'keyUp', key: 'z', code: 'KeyZ', windowsVirtualKeyCode: 90, modifiers: mod });
    await waitFor(async () => (await readNode()).x === original.x, '还原到原位', 5000);
    await sleep(600);

    // 2) 保存进行中立刻撤销不被吞：PATCH 延迟 500ms，拖动后 100ms 内 Cmd+Z，最终回到原位
    await b.evaluate(() => {
      const nativeFetch = window.fetch.bind(window);
      window.fetch = async (input, init) => {
        if (String(init?.method).toUpperCase() === 'PATCH' && String(input).includes('/api/layout')) {
          await new Promise(resolve => setTimeout(resolve, 500));
        }
        return nativeFetch(input, init);
      };
    });
    await drag(60, 30);
    await sleep(100);
    await b.focus('.canvas-plane');
    await b.call('Input.dispatchKeyEvent', { type: 'keyDown', key: 'z', code: 'KeyZ', windowsVirtualKeyCode: 90, modifiers: mod });
    await b.call('Input.dispatchKeyEvent', { type: 'keyUp', key: 'z', code: 'KeyZ', windowsVirtualKeyCode: 90, modifiers: mod });
    await waitFor(async () => (await readNode()).x !== original.x, '被撤销的移动曾落盘', 6000);
    await waitFor(async () => {
      const node = await readNode();
      return node.x === original.x && node.y === original.y;
    }, '保存中立刻撤销最终回到原位', 6000);
    await sleep(900);
    const finalNode = await readNode();
    assert.equal(finalNode.x, original.x);
    const finalRect = await rectOf();
    assert.ok(Math.abs(finalRect[0] - originalRect[0]) < 1.5, '渲染位置与落盘一致');
    assert.deepEqual(errors, []);
  });
} finally {
  app.server.closeAllConnections();
  await app.close();
  await removeTempDir(temporary);
}
