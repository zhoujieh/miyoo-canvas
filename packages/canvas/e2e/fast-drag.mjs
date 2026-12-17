import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { start } from '../../server/src/server.mjs';
import { removeTempDir, waitFor, withBrowser } from './cdp.mjs';

// 回归 #109：（文本节点只有 x/y、无 w/h，覆盖基线取真实落盘字段）保存延迟 500ms 下，文本/图片/画板连续快速拖动与缩放不弹回、不吞手势，最终落盘等于最后一次操作。
const temporary = await mkdtemp(path.join(tmpdir(), 'miyoo-fast-drag-'));
const project = path.join(temporary, 'project');
const canvasDir = path.join(project, 'canvas');
await mkdir(path.join(canvasDir, 'assets'), { recursive: true });
await writeFile(path.join(canvasDir, 'assets', 's.svg'), '<svg xmlns="http://www.w3.org/2000/svg" width="390" height="844"><rect width="390" height="844" fill="#e2e8f0"/></svg>');
const mk = (id, parent) => ({ id, parent, title: id, status: 'ready', source: { kind: 'image', src: 'assets/s.svg' }, device: 'phone' });
await writeFile(path.join(canvasDir, 'canvas.json'), JSON.stringify({
  schema: 'miyoo/0', title: 'fast', groups: [{ id: 'grp', title: 'G', kind: 'flow' }], pages: [],
  scenes: [mk('bd1', 'grp'), mk('bd2', 'grp')],
  elements: [
    { id: 'txt-f1', kind: 'text', scene: 'grp', text: '快速拖动文本' },
    { id: 'img-f1', kind: 'image', scene: 'grp', src: 'assets/s.svg', naturalWidth: 390, naturalHeight: 844 },
  ],
  links: [],
}));
await writeFile(path.join(canvasDir, 'layout.json'), JSON.stringify({
  schema: 'miyoo/0',
  nodes: { grp: { x: 0, y: 0 }, bd1: { x: 0, y: 0 }, bd2: { x: 1200, y: 0 }, 'txt-f1': { x: 100, y: 600, w: 120 }, 'img-f1': { x: 900, y: 760, w: 160, h: 240 } },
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
    await b.wait('[data-element="txt-f1"]');
    await b.wait('[data-board="bd2"]');
    await sleep(800);
    await b.evaluate(() => {
      const nativeFetch = window.fetch.bind(window);
      window.fetch = async (input, init) => {
        if (String(init?.method).toUpperCase() === 'PATCH' && String(input).includes('/api/layout')) {
          await new Promise(resolve => setTimeout(resolve, 500));
        }
        return nativeFetch(input, init);
      };
    });

    const rectOf = sel => b.evaluate(s => {
      const r = document.querySelector(s)?.getBoundingClientRect();
      return r ? [r.left, r.top, r.width, r.height] : null;
    }, sel);
    const near = (a, c) => a.every((v, i) => Math.abs(v - c[i]) <= 1.5);

    // 连续 3 次「按下→拖动→松手」，每次松手后 120ms 即再次开始（早于 500ms 保存完成）
    async function series(label, sel, { grab, delta, expect, board = false }) {
      await b.evaluate(s => {
        window.__log = [];
        const run = window.__run = (window.__run ?? 0) + 1;
        window.__on = true;
        const tick = () => {
          if (window.__run !== run) return;
          const r = document.querySelector(s)?.getBoundingClientRect();
          if (r) window.__log.push([performance.now(), r.left, r.top, r.width, r.height]);
          if (window.__on) requestAnimationFrame(tick);
        };
        requestAnimationFrame(tick);
        window.__marks = [];
      }, sel);
      const afters = [];
      for (let k = 0; k < 3; k++) {
        const p = await b.evaluate(g => {
          if (!document.querySelector(g.sel)) throw new Error('缺少元素 ' + g.sel + ' selected=' + document.querySelector('[data-element-selected]')?.dataset.element);
          const r = document.querySelector(g.sel).getBoundingClientRect();
          return { x: r.left + r.width * g.fx + g.ox, y: r.top + r.height * g.fy + g.oy };
        }, { sel: grab.sel, fx: grab.fx ?? 0.5, fy: grab.fy ?? 0.5, ox: grab.ox ?? 0, oy: grab.oy ?? 0 });
        await b.mouse('mouseMoved', p.x, p.y, 'none');
        await b.mouse('mousePressed', p.x, p.y, 'left', 1);
        if (board) await b.wait('.canvas-plane[data-board-press]');
        await b.evaluate(() => window.__marks.push(['press', performance.now()]));
        for (let i = 1; i <= 5; i++) {
          await b.mouse('mouseMoved', p.x + delta.x * i / 5, p.y + delta.y * i / 5, 'left', 1);
          await sleep(12);
        }
        await b.mouse('mouseReleased', p.x + delta.x, p.y + delta.y, 'left');
        await b.evaluate(() => window.__marks.push(['release', performance.now()]));
        await sleep(120);
        afters.push(await rectOf(sel));
      }
      await sleep(500 * 3 + 800);
      const { log, marks } = await b.evaluate(() => { window.__on = false; return { log: window.__log, marks: window.__marks }; });
      // 1) 手势不被吞：每次松手后的矩形相对上一次按预期方向变化
      let previous = null;
      afters.forEach((rect, i) => {
        if (i > 0) assert.ok(expect(previous, rect), `${label} 第 ${i + 1} 次操作应生效 (${previous} -> ${rect})`);
        previous = rect;
      });
      // 2) 不弹回：每次松手 40ms 后到下次按下前，渲染矩形保持不变
      const releases = marks.filter(m => m[0] === 'release');
      const presses = marks.filter(m => m[0] === 'press');
      releases.forEach((rel, i) => {
        const until = presses[i + 1]?.[1] ?? rel[1] + 120;
        const seg = log.filter(f => f[0] > rel[1] + 40 && f[0] < until - 20);
        if (!seg.length) return;
        const ref = seg[0].slice(1);
        const stray = seg.filter(f => !near(f.slice(1), ref));
        assert.deepEqual(stray, [], `${label} 第 ${i + 1} 次松手后到下次开始前不得弹回`);
      });
      // 3) 全部保存完成后，渲染位置仍等于最后一次松手位置（无最终回退）
      const finalRect = await rectOf(sel);
      assert.ok(near(finalRect, afters.at(-1)), `${label} 最终位置应等于最后一次操作 (${finalRect} vs ${afters.at(-1)})`);
      return finalRect;
    }

    const bigger = (a, c) => c[2] > a[2] + 1;
    const smaller = (a, c) => c[2] < a[2] - 1;
    const right = (a, c) => c[0] > a[0] + 1;

    await b.click('[data-element="txt-f1"]');
    await series('文本拖动', '[data-element="txt-f1"]', { grab: { sel: '[data-element="txt-f1"]', fx: 0.1, fy: 0.5 }, delta: { x: 40, y: 20 }, expect: right });
    let nodes = await readLayout();
    const textRect = await rectOf('[data-element="txt-f1"]');
    await b.click('[data-element="txt-f1"]');
    await b.wait('[data-element="txt-f1"][data-element-selected="true"] [data-element-resize-handle="e"]');
    // 文本最大宽度 120 大于内容宽度（约 104）时，收窄最大宽度才会看得见；每次手柄位移约 20 世界单位，可逐次看见渲染宽度变窄（超出下限 48 后不再变窄）。
    await series('文本缩放', '[data-element="txt-f1"]', { grab: { sel: '[data-element="txt-f1"] [data-element-resize-handle="e"]' }, delta: { x: -12, y: 0 }, expect: smaller });
    nodes = await readLayout();
    assert.ok(nodes['txt-f1'].w < 200 && nodes['txt-f1'].x > 100, '文本最终落盘包含移动与缩放结果');

    await b.click('[data-element="img-f1"]');
    await series('图片拖动', '[data-element="img-f1"]', { grab: { sel: '[data-element="img-f1"]' }, delta: { x: -40, y: 5 }, expect: (a, c) => c[0] < a[0] - 1 });
    await b.click('[data-element="img-f1"]');
    await b.wait('[data-element="img-f1"][data-element-selected="true"] [data-element-resize-handle="se"]');
    await series('图片缩放', '[data-element="img-f1"]', { grab: { sel: '[data-element="img-f1"] [data-element-resize-handle="se"]' }, delta: { x: 20, y: 30 }, expect: bigger });
    nodes = await readLayout();
    assert.ok(Math.abs(nodes['img-f1'].w / nodes['img-f1'].h - 160 / 240) < 0.03, '图片保持比例');

    const boardX = (await readLayout()).bd2.x;
    await series('画板拖动', '[data-board="bd2"]', { grab: { sel: '[data-board="bd2"] .board-title', fx: 0.15 }, delta: { x: 60, y: 0 }, expect: right, board: true });
    assert.ok((await readLayout()).bd2.x > boardX, '画板最终落盘包含全部三次移动');

    // 批量（多选）拖动：shift 加选两个画板后连拖 3 次；保存期间立即生效、不弹回、落盘等于最后一次
    const shiftClick = async selector => {
      const xy = await b.evaluate(sel => {
        const r = document.querySelector(sel).getBoundingClientRect();
        return { x: r.left + 8, y: r.top + r.height / 2 };
      }, selector);
      await b.call('Input.dispatchMouseEvent', { type: 'mouseMoved', x: xy.x, y: xy.y, button: 'none' });
      await b.call('Input.dispatchMouseEvent', { type: 'mousePressed', x: xy.x, y: xy.y, button: 'left', buttons: 1, clickCount: 1, modifiers: 8 });
      await b.call('Input.dispatchMouseEvent', { type: 'mouseReleased', x: xy.x, y: xy.y, button: 'left', buttons: 0, clickCount: 1, modifiers: 8 });
    };
    await b.click('[data-board="bd1"] .board-title');
    await shiftClick('[data-board="bd2"] .board-title');
    await waitFor(() => b.evaluate(() => ['bd1', 'bd2'].every(id => document.querySelector(`[data-board="${id}"] .board-title`)?.getAttribute('aria-pressed') === 'true')), '两个画板均已选中');
    const bd1Before = await rectOf('[data-board="bd1"]');
    const bd2Before = await rectOf('[data-board="bd2"]');
    const layoutBefore = await readLayout();
    await series('多选画板拖动', '[data-board="bd1"]', { grab: { sel: '[data-board="bd1"] .board-title', fx: 0.15 }, delta: { x: -50, y: 0 }, expect: (a, c) => c[0] < a[0] - 1, board: true });
    const bd1After = await rectOf('[data-board="bd1"]');
    const bd2After = await rectOf('[data-board="bd2"]');
    const shift1 = bd1After[0] - bd1Before[0];
    const shift2 = bd2After[0] - bd2Before[0];
    assert.ok(shift2 < -30, `多选画板应被拖动 (${shift2})`);
    assert.ok(Math.abs(shift1 - shift2) <= 1.5, `两个画板同步移动 (${shift1} vs ${shift2})`);
    const layoutAfter = await readLayout();
    assert.equal(layoutAfter.bd1.x - layoutBefore.bd1.x, layoutAfter.bd2.x - layoutBefore.bd2.x, '批量落盘位移一致');
    assert.ok(layoutAfter.bd1.x < layoutBefore.bd1.x, '批量落盘包含全部三次移动');

    // 画板 + 自由元素混选：拖动画板，已选画板整体移动（元素位置保持原有行为不变），同样不弹回
    // 框选范围按元素实际位置计算：起点取包围盒左上外侧的空白（避开左侧场景面板），终点到包围盒右下外侧
    const box = await b.evaluate(() => {
      const rects = ['[data-board="bd1"]', '[data-board="bd2"]', '[data-element="txt-f1"]', '[data-element="img-f1"]']
        .map(sel => document.querySelector(sel).getBoundingClientRect());
      return {
        left: Math.min(...rects.map(r => r.left)), top: Math.min(...rects.map(r => r.top)),
        right: Math.max(...rects.map(r => r.right)), bottom: Math.max(...rects.map(r => r.bottom)),
      };
    });
    const marqueeFrom = { x: Math.max(270, box.left - 12), y: Math.max(100, box.top - 40) };
    const marqueeTo = { x: Math.min(1380, box.right + 12), y: Math.min(890, box.bottom + 12) };
    await b.mouse('mouseMoved', marqueeFrom.x, marqueeFrom.y, 'none');
    await b.mouse('mousePressed', marqueeFrom.x, marqueeFrom.y, 'left', 1);
    await b.mouse('mouseMoved', (marqueeFrom.x + marqueeTo.x) / 2, (marqueeFrom.y + marqueeTo.y) / 2, 'left', 1);
    await b.mouse('mouseMoved', marqueeTo.x, marqueeTo.y, 'left', 1);
    await b.mouse('mouseReleased', marqueeTo.x, marqueeTo.y, 'left');
    await sleep(300);
    const selectedCount = await b.evaluate(() => document.querySelectorAll('[data-element-selected="true"]').length);
    assert.ok(selectedCount >= 1, `框选应包含自由元素 (${selectedCount})`);
    const mixElementBefore = await rectOf('[data-element="txt-f1"]');
    const mixBoardBefore = await rectOf('[data-board="bd1"]');
    await series('混选画板拖动', '[data-board="bd1"]', { grab: { sel: '[data-board="bd1"] .board-title', fx: 0.15 }, delta: { x: 50, y: 0 }, expect: right, board: true });
    const mixBoardAfter = await rectOf('[data-board="bd1"]');
    assert.ok(mixBoardAfter[0] > mixBoardBefore[0] + 30, '混选下画板被拖动');
    assert.ok(near(await rectOf('[data-element="txt-f1"]'), mixElementBefore), '混选拖画板时元素保持原位（既有行为）');

    // 最终落盘位置等于渲染位置：刷新后一致
    const beforeReload = await Promise.all(['[data-element="txt-f1"]', '[data-element="img-f1"]', '[data-board="bd2"]'].map(rectOf));
    await b.call('Page.reload', { ignoreCache: true });
    await b.wait('[data-element="txt-f1"]');
    await b.wait('[data-board="bd2"]');
    await sleep(800);
    const afterReload = await Promise.all(['[data-element="txt-f1"]', '[data-element="img-f1"]', '[data-board="bd2"]'].map(rectOf));
    beforeReload.forEach((rect, i) => assert.ok(near(rect, afterReload[i]), `刷新后位置与操作结果一致 #${i}`));
    assert.equal(await b.evaluate(() => document.querySelector('.board-move-notice')?.textContent ?? ''), '', '不应出现布局冲突/回退提示');
    assert.deepEqual(errors, []);
  });
} finally {
  app.server.closeAllConnections();
  await app.close();
  await removeTempDir(temporary);
}
