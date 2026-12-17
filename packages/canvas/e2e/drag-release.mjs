import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { start } from '../../server/src/server.mjs';
import { removeTempDir, waitFor, withBrowser } from './cdp.mjs';

// 回归 #109：抓住元素「立刻一拽、立刻松手」（浏览器未给出足够的 pointermove）不得回到原位。
// 画板 / 文本 / 图片 / 多选画板分别验证：按下→无 move→远处抬起；按下→仅 2px move→远处抬起；<4px 仍是点击。
const temporary = await mkdtemp(path.join(tmpdir(), 'miyoo-drag-release-'));
const project = path.join(temporary, 'project');
const canvasDir = path.join(project, 'canvas');
await mkdir(path.join(canvasDir, 'assets'), { recursive: true });
await writeFile(path.join(canvasDir, 'assets', 's.svg'), '<svg xmlns="http://www.w3.org/2000/svg" width="390" height="844"><rect width="390" height="844" fill="#e2e8f0"/></svg>');
const mk = (id, parent) => ({ id, parent, title: id, status: 'ready', source: { kind: 'image', src: 'assets/s.svg' }, device: 'phone' });
await writeFile(path.join(canvasDir, 'canvas.json'), JSON.stringify({
  schema: 'miyoo/0', title: 'release', groups: [{ id: 'grp', title: 'G', kind: 'flow' }], pages: [],
  scenes: [mk('bd1', 'grp'), mk('bd2', 'grp')],
  elements: [
    { id: 'txt-d1', kind: 'text', scene: 'grp', text: '快速抬起文本' },
    { id: 'img-d1', kind: 'image', scene: 'grp', src: 'assets/s.svg', naturalWidth: 390, naturalHeight: 844 },
  ],
  links: [],
}));
await writeFile(path.join(canvasDir, 'layout.json'), JSON.stringify({
  schema: 'miyoo/0',
  nodes: { grp: { x: 0, y: 0 }, bd1: { x: 0, y: 0 }, bd2: { x: 1200, y: 0 }, 'txt-d1': { x: 100, y: 600, w: 400, h: 40 }, 'img-d1': { x: 900, y: 760, w: 160, h: 240 } },
  view: { x: 0, y: 0, zoom: 0.6, focus: 'bd1' },
}));
const layoutFile = path.join(canvasDir, 'layout.json');
const readLayout = async () => JSON.parse(await readFile(layoutFile, 'utf8')).nodes;
const app = await start({ project, port: 0 });
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

try {
  await withBrowser(path.join(temporary, 'chrome'), async b => {
    const errors = [];
    b.on('Runtime.exceptionThrown', params => errors.push(params.exceptionDetails.exception?.description || 'exception'));
    await b.call('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await b.call('Page.navigate', { url: app.origin + '/' + app.slug + '/' });
    await b.wait('[data-element="txt-d1"]');
    await b.wait('[data-board="bd2"]');
    await sleep(800);

    const rectOf = sel => b.evaluate(s => {
      const r = document.querySelector(s).getBoundingClientRect();
      return [r.left, r.top];
    }, sel);
    const pointOf = (sel, fx = 0.5) => b.evaluate((s, f) => {
      const r = document.querySelector(s).getBoundingClientRect();
      return { x: r.left + r.width * f, y: r.top + r.height / 2 };
    }, sel, fx);

    // 返回抬起后元素左上角相对起点的位移
    async function gesture({ sel, grab, dx, dy, move, board }) {
      const before = await rectOf(sel);
      const p = await pointOf(grab.sel, grab.fx);
      await b.mouse('mouseMoved', p.x, p.y, 'none');
      await b.mouse('mousePressed', p.x, p.y, 'left', 1);
      if (board) await b.wait('.canvas-plane[data-board-press]');
      if (move) await b.mouse('mouseMoved', p.x + move.x, p.y + move.y, 'left', 1);
      await b.mouse('mouseReleased', p.x + dx, p.y + dy, 'left');
      await sleep(900);
      const after = await rectOf(sel);
      return { shiftX: after[0] - before[0], shiftY: after[1] - before[1] };
    }
    const near = (value, expected, tolerance = 10) => Math.abs(value - expected) <= tolerance;

    // 画板：无 move / 仅 2px move，远处抬起
    const bd1Grab = { sel: '[data-board="bd1"] .board-title', fx: 0.15 };
    let r = await gesture({ sel: '[data-board="bd1"]', grab: bd1Grab, dx: 90, dy: 0, board: true });
    assert.ok(near(r.shiftX, 90), `画板 无 move 抬起应落到抬起点 (${r.shiftX})`);
    r = await gesture({ sel: '[data-board="bd1"]', grab: bd1Grab, dx: 90, dy: 0, move: { x: 2, y: 0 }, board: true });
    assert.ok(near(r.shiftX, 90), `画板 仅 2px move 抬起应落到抬起点 (${r.shiftX})`);
    // 小于 4px 仍是点击，不移动、不写盘
    const bd1Disk = (await readLayout()).bd1;
    r = await gesture({ sel: '[data-board="bd1"]', grab: bd1Grab, dx: 2, dy: 1, board: true });
    assert.ok(Math.abs(r.shiftX) < 1.5, `画板 <4px 视为点击 (${r.shiftX})`);
    assert.deepEqual((await readLayout()).bd1, bd1Disk, '点击不写盘');
    await waitFor(async () => (await readLayout()).bd1.x > 100, '画板位移已落盘');

    // 文本 / 图片
    for (const [id, label] of [['txt-d1', '文本'], ['img-d1', '图片']]) {
      const sel = `[data-element="${id}"]`;
      const diskBefore = (await readLayout())[id];
      r = await gesture({ sel, grab: { sel }, dx: 80, dy: 40 });
      assert.ok(near(r.shiftX, 80) && near(r.shiftY, 40), `${label} 无 move 抬起应落到抬起点 (${r.shiftX},${r.shiftY})`);
      r = await gesture({ sel, grab: { sel }, dx: -80, dy: -40, move: { x: -2, y: 0 } });
      assert.ok(near(r.shiftX, -80) && near(r.shiftY, -40), `${label} 仅 2px move 抬起应落到抬起点 (${r.shiftX},${r.shiftY})`);
      const diskAfter = (await readLayout())[id];
      assert.ok(Math.abs(diskAfter.x - diskBefore.x) <= 8, `${label} 往返后落盘回到附近`);
      const flat = await gesture({ sel, grab: { sel }, dx: 2, dy: 1 });
      assert.ok(Math.abs(flat.shiftX) < 1.5, `${label} <4px 视为点击`);
    }

    // 多选画板：无 move 抬起，两个画板同步移动
    const shiftClick = async selector => {
      const xy = await pointOf(selector, 0.1);
      await b.call('Input.dispatchMouseEvent', { type: 'mouseMoved', x: xy.x, y: xy.y, button: 'none' });
      await b.call('Input.dispatchMouseEvent', { type: 'mousePressed', x: xy.x, y: xy.y, button: 'left', buttons: 1, clickCount: 1, modifiers: 8 });
      await b.call('Input.dispatchMouseEvent', { type: 'mouseReleased', x: xy.x, y: xy.y, button: 'left', buttons: 0, clickCount: 1, modifiers: 8 });
    };
    await b.click('[data-board="bd1"] .board-title');
    await shiftClick('[data-board="bd2"] .board-title');
    await waitFor(() => b.evaluate(() => ['bd1', 'bd2'].every(id => document.querySelector(`[data-board="${id}"] .board-title`)?.getAttribute('aria-pressed') === 'true')), '两个画板均已选中');
    const bd2Before = await rectOf('[data-board="bd2"]');
    r = await gesture({ sel: '[data-board="bd1"]', grab: bd1Grab, dx: -60, dy: 0, board: true });
    const bd2After = await rectOf('[data-board="bd2"]');
    assert.ok(near(r.shiftX, -60), `多选 无 move 抬起 bd1 位移 (${r.shiftX})`);
    assert.ok(near(bd2After[0] - bd2Before[0], r.shiftX, 1.5), '多选 bd2 同步移动');
    assert.deepEqual(errors, []);
  });
} finally {
  app.server.closeAllConnections();
  await app.close();
  await removeTempDir(temporary);
}
