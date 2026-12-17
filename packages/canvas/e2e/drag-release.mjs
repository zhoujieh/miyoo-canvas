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
  nodes: { grp: { x: 0, y: 0 }, bd1: { x: 0, y: 0 }, bd2: { x: 1200, y: 0 }, 'txt-d1': { x: 300, y: 600, w: 400, h: 40 }, 'img-d1': { x: 900, y: 760, w: 160, h: 240 } },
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

    // 真实输入管线矩阵（CDP Input.dispatchMouseEvent / dispatchTouchEvent）：鼠标按下后停顿 0/300ms、触摸停顿 0/400ms，
    // 三种移动序列（单次远跳 / 先 2px 再远跳 / 分步快速移动），对象为文本、图片、画板；结果必须与「停顿后再拖」一致落在抬起点。
    const tp = (x, y) => [{ x, y, id: 1 }];
    let direction = 1;
    async function realGesture({ sel, grab, input, hold, seq, board }) {
      const dx = 90 * direction, dy = board ? 0 : 40 * direction;
      direction = -direction;
      const before = await rectOf(sel);
      const p = await pointOf(grab.sel, grab.fx);
      const steps = seq === 'jump' ? [[0, dx, dy]]
        : seq === 'small-then-jump' ? [[0, 2 * Math.sign(dx), 0], [0, dx, dy]]
          : [[8, dx / 4, dy / 4], [8, dx / 2, dy / 2], [8, dx, dy]];
      if (input === 'touch') await b.call('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: tp(p.x, p.y) });
      else {
        await b.mouse('mouseMoved', p.x, p.y, 'none');
        await b.mouse('mousePressed', p.x, p.y, 'left', 1);
      }
      if (hold) await sleep(hold);
      for (const [gap, mx, my] of steps) {
        if (gap) await sleep(gap);
        if (input === 'touch') await b.call('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: tp(p.x + mx, p.y + my) });
        else await b.mouse('mouseMoved', p.x + mx, p.y + my, 'left', 1);
      }
      if (input === 'touch') await b.call('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      else await b.mouse('mouseReleased', p.x + dx, p.y + dy, 'left');
      await sleep(700);
      const after = await rectOf(sel);
      return { shiftX: after[0] - before[0], shiftY: after[1] - before[1], dx, dy };
    }
    const bd1Hold = { sel: '[data-board="bd1"] .board-title', fx: 0.15 };
    for (const [kind, sel, grab, board] of [
      ['文本', '[data-element="txt-d1"]', { sel: '[data-element="txt-d1"]' }, false],
      ['图片', '[data-element="img-d1"]', { sel: '[data-element="img-d1"]' }, false],
      ['画板', '[data-board="bd1"]', bd1Hold, true],
    ]) {
      for (const [input, hold] of [['mouse', 0], ['mouse', 300], ['touch', 0], ['touch', 400]]) {
        for (const seq of ['jump', 'small-then-jump', 'steps']) {
          const result = await realGesture({ sel, grab, input, hold, seq, board });
          const label = `${kind} ${input} 停顿${hold}ms ${seq}`;
          assert.ok(near(result.shiftX, result.dx, 12), `${label}：应落在抬起点 (${result.shiftX} vs ${result.dx})`);
          if (!board) assert.ok(near(result.shiftY, result.dy, 12), `${label}：纵向应落在抬起点 (${result.shiftY} vs ${result.dy})`);
        }
      }
    }

    // 阿杰真机日志：拖动中途（鼠标仍按着）窗口触发 blur（live iframe 抢焦点等）或画布捕获被提前释放，
    // 之后 pointerup 落到未捕获元素上，画板回到原位。CPU 4x 节流下复现中途 blur / 强制释放捕获，松手仍须落在抬起点。
    await b.call('Emulation.setCPUThrottlingRate', { rate: 4 });
    for (const [kind, sel, grab, board] of [
      ['画板', '[data-board="bd1"]', bd1Hold, true],
      ['文本', '[data-element="txt-d1"]', { sel: '[data-element="txt-d1"]' }, false],
      ['图片', '[data-element="img-d1"]', { sel: '[data-element="img-d1"]' }, false],
    ]) {
      for (const interference of ['blur', 'release-capture', 'lost-before-up']) {
        const dx = 100 * direction, dy = board ? 0 : 30 * direction;
        direction = -direction;
        const before = await rectOf(sel);
        const p = await pointOf(grab.sel, grab.fx);
        await b.mouse('mouseMoved', p.x, p.y, 'none');
        await b.mouse('mousePressed', p.x, p.y, 'left', 1);
        if (board) await b.wait('.canvas-plane[data-board-press]');
        await b.mouse('mouseMoved', p.x + dx / 4, p.y + dy / 4, 'left', 1);
        await b.mouse('mouseMoved', p.x + dx / 2, p.y + dy / 2, 'left', 1);
        if (interference !== 'lost-before-up') {
          await b.evaluate(mode => {
            if (mode === 'blur') window.dispatchEvent(new Event('blur'));
            else { try { document.querySelector('.canvas-plane').releasePointerCapture(1); } catch { /* 无捕获 */ } }
          }, interference);
        }
        await b.mouse('mouseMoved', p.x + dx * 0.9, p.y + dy * 0.9, 'left', 1);
        if (interference === 'lost-before-up') {
          // 阿杰日志：松手时 lostpointercapture（buttons=0）先于 pointerup 到达，不能因此丢掉手势
          await b.evaluate((x, y) => document.querySelector('.canvas-plane').dispatchEvent(
            new PointerEvent('lostpointercapture', { pointerId: 1, buttons: 0, bubbles: true, clientX: x, clientY: y })), p.x + dx, p.y + dy);
        }
        await b.mouse('mouseReleased', p.x + dx, p.y + dy, 'left');
        await sleep(900);
        const after = await rectOf(sel);
        assert.ok(near(after[0] - before[0], dx, 12), `${kind} 拖动中途 ${interference}：应落在抬起点 (${after[0] - before[0]} vs ${dx})`);
        if (!board) assert.ok(near(after[1] - before[1], dy, 12), `${kind} 拖动中途 ${interference}：纵向 (${after[1] - before[1]} vs ${dy})`);
      }
    }
    await b.call('Emulation.setCPUThrottlingRate', { rate: 1 });
    assert.deepEqual(errors, []);
  });
} finally {
  app.server.closeAllConnections();
  await app.close();
  await removeTempDir(temporary);
}
