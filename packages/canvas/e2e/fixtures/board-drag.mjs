import assert from 'node:assert/strict';
import { readFile, rename, writeFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { waitFor } from '../cdp.mjs';

const plane = '.canvas-plane';
const id = 'board-1';
const heading = '[data-board="board-1"] .board-title';
const route = '[data-link-from="board-1"] > path.flow-link';
const moving = plane + '[data-board-moving]';
const original = { x: 24, y: 72 };
const secondRow = { x: 24, y: 636 };
const same = (a, b) => a?.x === b.x && a?.y === b.y;
const positionIn = layout => {
  const { x, y } = layout.nodes[id];
  return { x, y };
};

export async function verifyBoardDrag(b, { file, during, after, full = false, capture, theme = 'light', snapshot = false, motion }) {
  const layout = async () => JSON.parse(await readFile(file, 'utf8'));
  const position = () => b.evaluate(id => {
    const element = document.querySelector('.react-flow__node[data-id="' + id + '"]');
    if (!element) return null;
    const { e, f } = new DOMMatrix(element.style.transform);
    return { x: e, y: f };
  }, id);
  const painted = point => waitFor(async () => same(await position(), point), '画板显示在 ' + JSON.stringify(point));
  const saved = async expected => {
    await waitFor(async () => same(positionIn(await layout()), expected), '布局落盘 ' + JSON.stringify(expected));
    await painted(expected);
    await waitFor(async () => !await b.query(moving), '退出移动预览');
    await b.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  };
  const zoom = () => b.evaluate(plane => Number(document.querySelector(plane).style.getPropertyValue('--miyoo-camera-zoom')), plane);
  async function start(handle = heading) {
    const [x, y] = await b.point(handle);
    await b.mouse('mouseMoved', x, y, 'none');
    await waitFor(() => b.evaluate((x, y) => Boolean(document.elementFromPoint(x, y)?.closest('[data-board-move-handle]')), x, y),
      '移动手柄在光标下可操作');
    await b.mouse('mousePressed', x, y, 'left', 1);
    assert.ok(await b.query(plane + '[data-board-press]'), '标题带按下后已取得画板手势');
    return [x, y];
  }
  const withDelta = async ([x, y], from, to) => {
    const scale = await zoom();
    return [x + (to.x - from.x) * scale, y + (to.y - from.y) * scale];
  };
  async function move(from, to, handle = heading, modifiers = 0, midway) {
    const initial = await start(handle);
    async function dragTo(target) {
      const [x, y] = await withDelta(initial, from, target);
      await b.call('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'left', buttons: 1, modifiers });
      await b.wait(moving);
      return [x, y];
    }
    if (midway) await midway(dragTo);
    const [x, y] = await dragTo(to);
    return async () => b.call('Input.dispatchMouseEvent', {
      type: 'mouseReleased', x, y, button: 'left', clickCount: 1, modifiers,
    });
  }
  const undo = async expected => { await b.key('z', 4); await saved(expected); };
  const redo = async expected => { await b.key('z', 12); await saved(expected); };
  await painted(original);
  const shot = '[data-board="board-1"] img[data-content-state="snapshot"]';
  const snapshotRequests = () => b.networkRequests.filter(url =>
    new URL(url).pathname === '/api/board-snapshot' && new URL(url).searchParams.get('id') === id).length;
  let originalSnapshot, originalRequests;
  if (snapshot) {
    await b.wait(shot);
    originalSnapshot = await b.evaluate(selector => document.querySelector(selector).src, shot);
    originalRequests = snapshotRequests();
  }
  const pathBefore = await b.evaluate(route => document.querySelector(route)?.getAttribute('d'), route);
  assert.ok(pathBefore, '首条连线存在');
  const align = () => move(original, secondRow, heading, 0, capture && (async dragTo => {
    const intermediate = { x: 108, y: 352 };
    await dragTo(intermediate);
    await painted(intermediate);
    await capture('S15-dragging');
  }));
  const release = motion ? await motion("show", align) : await align();
  await painted(secondRow);
  await b.wait('[data-board-alignment]');
  await waitFor(() => b.evaluate((route, before) => {
    const path = document.querySelector(route);
    return path?.parentElement.dataset.linkRoute === 'preview' && path.getAttribute('d') !== before &&
      !document.querySelector('.flow-link-label-frame');
  }, route, pathBefore), '拖动时路径跟随，标签暂停');
  assert.deepEqual(positionIn(await layout()), original, '松手前不写盘');
  assert.ok(await b.evaluate(selector => {
    const path = document.querySelector(selector);
    const id = path.closest('.react-flow__edge').dataset.id;
    const ends = document.querySelector('[data-link-adornment="' + CSS.escape(id) + '"]');
    const stroke = node => {
      const { a, b } = node.getScreenCTM();
      return Number.parseFloat(getComputedStyle(node).strokeWidth) * Math.hypot(a, b);
    };
    const dot = ends?.querySelector('circle');
    const arrow = ends?.querySelector('path.flow-link');
    return dot && arrow && ends.querySelectorAll('circle, path.flow-link').length === 2 &&
      [path, dot, arrow].every(node => Math.abs(stroke(node) - 1.5) <= 0.25) &&
      Math.abs(dot.getBoundingClientRect().width / 2 - 4) <= 0.5;
  }, route), '轻量连线保留恒定线宽、起点圆点和终点箭头');
  await during?.(await layout());
  await capture?.('S15-alignment');
  if (motion) await motion('hide', release);
  else await release();
  await saved(secondRow);
  if (snapshot) {
    assert.equal(await b.evaluate(selector => document.querySelector(selector)?.src, shot), originalSnapshot,
      '移动后保留同一个快照地址');
    assert.equal(snapshotRequests(), originalRequests, '仅改变位置不会重新请求快照');
    console.log('实测 移动画板后快照地址和请求次数保持一致');
  }
  await waitFor(() => b.evaluate(route => {
    const path = document.querySelector(route);
    return path?.parentElement.dataset.linkRoute !== 'preview' && Boolean(path?.parentElement.querySelector('.flow-link-label-frame'));
  }, route), '松手后精确路径和标签恢复');
  await after?.(await layout());
  await capture?.('S15-dropped');
  if (full) {
    await b.call('Page.reload');
    await b.wait(heading);
    await painted(secondRow);
  }
  await undo(original);
  if (!full) return;
  await redo(secondRow);
  await undo(original);

  // 三种工具分别使用同一个真实标题带手势，验证没有误选或打开标注。
  for (const [key, mode] of [['v', 'edit'], ['c', 'comment']]) {
    await b.key(key);
    await b.wait(plane + '[data-mode="' + mode + '"]');
    const up = await move(original, secondRow);
    await painted(secondRow);
    if (mode === 'edit') assert.equal(await b.evaluate(() => getComputedStyle(document.querySelector('#canvas-inspector')).visibility), 'hidden');
    await up();
    await saved(secondRow);
    if (mode === 'edit') {
      await waitFor(() => b.evaluate(() => {
        const panel = document.querySelector('#canvas-inspector[data-floating-side]:not([inert])');
        const board = document.querySelector('[data-board="board-1"] [data-board-surface]');
        if (!panel || !board) return false;
        const p = panel.getBoundingClientRect(), rect = board.getBoundingClientRect();
        return (Math.abs(p.left - rect.right - 16) <= 1 || Math.abs(rect.left - p.right - 16) <= 1) &&
          p.top < rect.bottom && p.bottom > rect.top;
      }), '移动画板后属性面板贴在新位置的侧边');
    }
    assert.equal(await b.query('.canvas-annotation-overlay textarea'), false);
    await undo(original);
    await redo(secondRow);
    await undo(original);
  }
  await b.key('z');

  const overlapping = { x: 536, y: 72 }, settled = { x: 164, y: 72 };
  const media = value => b.call('Emulation.setEmulatedMedia', { features: [
    { name: 'prefers-color-scheme', value: theme }, { name: 'prefers-reduced-motion', value },
  ] });
  await b.evaluate(() => {
    const animate = Element.prototype.animate;
    Element.prototype.animate = function (keyframes, options) {
      const animation = animate.call(this, keyframes, options);
      if (this.matches('.react-flow__node') && Array.isArray(keyframes) && keyframes[0]?.transform) {
        window.miyooRebounds ??= [];
        window.miyooRebounds.push(animation.effect.getTiming().duration);
      }
      return animation;
    };
  });
  await media('no-preference');
  const overlap = await move(original, overlapping);
  await painted(overlapping);
  await capture?.('S15-overlap-before');
  if (motion) await motion('rebound', overlap);
  else await overlap();
  await saved(settled);
  const rebounds = () => b.evaluate(() => window.miyooRebounds ?? []);
  assert.deepEqual(await rebounds(), [280], '重叠松手播放 280ms 位移动画');
  await capture?.('S15-overlap-after');
  await undo(original);
  await media('reduce');
  const reduced = await move(original, overlapping);
  await reduced();
  await saved(settled);
  assert.deepEqual(await rebounds(), [280], '减少动态效果时不播放回弹动画');
  await undo(original);

  // 选中边框、Alt 与多步历史。
  const unsnapped = { x: 51, y: 647 };
  const border = '[data-board="board-1"] [data-board-move-handle="bottom"]';
  await b.wait(border);
  const alt = await move(original, unsnapped, border, 1);
  await painted(unsnapped);
  assert.equal(await b.query('[data-board-alignment]:not([inert] *)'), false);
  await alt();
  await saved(unsnapped);
  const up = await move(unsnapped, secondRow);
  await up();
  await saved(secondRow);
  await undo(unsnapped);
  await undo(original);
  await redo(unsnapped);
  await redo(secondRow);
  await undo(unsnapped);
  await undo(original);

  // 模拟真实触摸设备事件，不通过 JS 合成 PointerEvent。
  await b.call('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 1 });
  const [x, y] = await b.point(heading);
  const [tx, ty] = await withDelta([x, y], original, secondRow);
  await b.call('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
  await delay(150);
  assert.equal(await b.query(moving), false, '短按尚未激活');
  await b.wait(moving);
  await b.call('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: tx, y: ty }] });
  await painted(secondRow);
  await b.call('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await saved(secondRow);
  await b.call('Emulation.setTouchEmulationEnabled', { enabled: false });
  await undo(original);

  // 属性修改与移动交错，快捷键按实际操作顺序分发。
  await b.key('v');
  const input = '.inspector-fields input[aria-label="标题"]';
  await b.wait(input);
  await waitFor(() => b.evaluate(selector => {
    const field = document.querySelector(selector);
    return field && !field.readOnly && field.value ===
      document.querySelector('[data-board="board-1"] .board-title-label').textContent;
  }, input), '画板属性表单已同步到当前画板');
  const previousTitle = await b.evaluate(input => document.querySelector(input).value, input);
  const nextTitle = '移动历史验证';
  const fieldPoint = await waitFor(async () => {
    const point = await b.point(input);
    await b.mouse('mouseMoved', ...point, 'none');
    if (await b.evaluate((selector, [x, y]) => document.elementFromPoint(x, y) === document.querySelector(selector), input, point)) {
      return point;
    }
  }, '标题输入框可点击');
  await b.mouse('mousePressed', ...fieldPoint, 'left', 1);
  await b.mouse('mouseReleased', ...fieldPoint);
  assert.ok(await b.query(plane + '[data-board-move-enabled]'), '进入标题输入时仍在所属场景');
  await b.fill(input, nextTitle);
  await waitFor(() => b.evaluate((selector, value) => {
    const field = document.querySelector(selector);
    const submit = field?.form?.querySelector('button[type="submit"]');
    return field === document.activeElement && field.value === value && submit && !submit.disabled;
  }, input, nextTitle), '标题草稿与保存操作已就绪').catch(async error => {
    const form = await b.evaluate(selector => {
      const field = document.querySelector(selector);
      return { value: field?.value, active: document.activeElement?.getAttribute('aria-label'),
        dirty: field?.form?.hasAttribute('data-board-dirty'), status: field?.form?.querySelector('[role="status"]')?.textContent,
        buttons: [...(field?.form?.querySelectorAll('button') ?? [])].map(button => [button.type, button.disabled, button.textContent]) };
    }, input);
    throw new Error(error.message + ' ' + JSON.stringify(form), { cause: error });
  });
  await b.key('Enter');
  const title = value => waitFor(async () => (await b.text(heading + ' .board-title-label')) === value, value);
  await title(nextTitle);
  await waitFor(() => b.evaluate(selector => {
    const field = document.querySelector(selector);
    return field && !field.readOnly && !field.form.hasAttribute('data-board-dirty');
  }, input), '等待标题写入完成');
  await b.focus(plane);
  assert.ok(await b.query(plane + '[data-board-move-enabled]'), '标题写入后仍在所属场景');
  const latest = await move(original, secondRow);
  await latest();
  await saved(secondRow);
  await undo(original);
  assert.equal(await b.text(heading + ' .board-title-label'), nextTitle);
  await b.key('z', 4);
  await title(previousTitle);
  await b.key('z', 12);
  await title(nextTitle);
  await redo(secondRow);
  await undo(original);
  await b.key('z', 4);
  await title(previousTitle);
  await b.key('z');

  // 让真实 PATCH 在外部写入后发出，固定复现 If-Match 冲突与界面回滚。
  await b.evaluate(() => {
    const fetch = window.fetch;
    window.fetch = async (target, options) => {
      if (target !== '/api/layout' || options?.method !== 'PATCH') return fetch(target, options);
      await new Promise(resolve => { window.miyooResumeLayoutWrite = resolve; });
      window.fetch = fetch;
      const response = await fetch(target, options);
      window.miyooLayoutWriteStatus = response.status;
      return response;
    };
  });
  const conflict = await move(original, secondRow);
  await conflict();
  await waitFor(() => b.evaluate(() => Boolean(window.miyooResumeLayoutWrite)), '布局 PATCH 已发起');
  const external = { x: 24, y: 84 };
  const changed = await layout();
  Object.assign(changed.nodes[id], external);
  await writeFile(file + '.p16', JSON.stringify(changed));
  await rename(file + '.p16', file);
  await b.evaluate(() => window.miyooResumeLayoutWrite());
  await saved(external);
  await b.wait('.board-move-notice[role="alert"]');
  assert.equal(await b.evaluate(() => window.miyooLayoutWriteStatus), 409);
  assert.match(await b.text('.board-move-notice'), /未保存.*文件已变化/);
}

export async function measureDragFrames(b) {
  const [x, y] = await b.point(heading);
  assert.equal(await b.evaluate((x, y) => document.elementFromPoint(x, y)?.closest('[data-board-move-handle]')?.className ??
    document.elementFromPoint(x, y)?.outerHTML.slice(0, 220), x, y), 'board-heading', '帧测量从可命中的标题带开始');
  await b.mouse('mouseMoved', x, y, 'none');
  await b.mouse('mousePressed', x, y, 'left', 1);
  await b.mouse('mouseMoved', x + 16, y + 16, 'left', 1);
  await b.wait(moving);
  await b.evaluate(() => {
    window.miyooDragFrames = new Promise(resolve => {
      requestAnimationFrame(start => {
        let previous = start;
        const frames = [];
        function sample(now) {
          frames.push(now - previous);
          previous = now;
          if (now - start < 3000) requestAnimationFrame(sample);
          else resolve(frames);
        }
        requestAnimationFrame(sample);
      });
    });
  });
  const start = performance.now();
  while (performance.now() - start < 3050) {
    const elapsed = performance.now() - start;
    await b.mouse('mouseMoved', x + Math.sin(elapsed / 250) * 130, y + 80 + Math.cos(elapsed / 177) * 70, 'left', 1);
  }
  const frames = (await b.evaluate(() => window.miyooDragFrames)).sort((a, b) => a - b);
  await b.key('Escape');
  await b.mouse('mouseReleased', x, y);
  const p95Ms = frames[Math.ceil(0.95 * frames.length) - 1];
  assert.ok(p95Ms <= 33, '拖动帧间隔 P95 ≤ 33ms，实测 ' + p95Ms);
  return { frames: frames.length, p95Ms };
}

export async function verifyBoardRebounds(b, { file, inspect, capture }) {
  const near = (a, b) => a && b && Math.abs(a.x - b.x) < 0.01 && Math.abs(a.y - b.y) < 0.01;
  const cases = [
    ['left', 'board-1', 300, 100],
    ['right', 'board-2', 200, 100],
    ['top', 'board-3', 1044, 480],
    ['bottom', 'board-7', 1044, 420],
    ['review-7', 'board-7', 1300, 1000],
    ['review-3', 'board-3', 1300, 72],
  ];
  const read = async () => JSON.parse(await readFile(file, 'utf8'));
  const initial = await read();
  const measure = selector => b.evaluate(selector => {
    const node = document.querySelector(selector);
    const { e, f } = new DOMMatrix(node.style.transform);
    return { x: e, y: f };
  }, selector);
  for (const [name, movingId, x, y] of cases) {
    const selector = `.react-flow__node[data-id="${movingId}"]`;
    const before = (await read()).nodes[movingId];
    const start = await b.point(selector + ' .board-title');
    const scale = await b.evaluate(() => new DOMMatrix(document.querySelector('.react-flow__viewport').style.transform).a);
    const target = [start[0] + (x - before.x) * scale, start[1] + (y - before.y) * scale];
    await b.mouse('mouseMoved', ...start, 'none');
    await b.mouse('mousePressed', ...start, 'left', 1);
    // 右侧用 Alt 验证关闭吸附也保留净空。
    const modifiers = name === 'right' ? 1 : 0;
    await b.call('Input.dispatchMouseEvent', { type: 'mouseMoved', x: target[0], y: target[1], button: 'left', buttons: 1, modifiers });
    await b.wait(moving);
    await waitFor(async () => near(await measure(selector), { x, y }), name + ' 到达期望拖动位置');
    if (['left', 'right', 'top', 'bottom'].includes(name)) await capture?.(name + '-before');
    await b.call('Input.dispatchMouseEvent', { type: 'mouseReleased', x: target[0], y: target[1], button: 'left', clickCount: 1, modifiers });
    await waitFor(async () => !await b.query(moving) && !same((await read()).nodes[movingId], before), name + ' 回弹落盘');
    const layout = await read();
    await waitFor(async () => near(await measure(selector), layout.nodes[movingId]), name + ' 已绘制回弹位置');
    await waitFor(async () => near(await b.evaluate(selector => {
      const node = document.querySelector(selector);
      if (!node || node.getAnimations().some(animation => animation.playState === 'running')) return;
      const { e, f } = new DOMMatrix(getComputedStyle(node).transform);
      return { x: e, y: f };
    }, selector), layout.nodes[movingId]), name + ' 回弹动画已结束且渲染位置稳定');
    await inspect({ layout, reboundId: movingId, rebound: name });
    if (['left', 'right', 'top', 'bottom'].includes(name)) await capture?.(name + '-after');
    // 每个方向从同一份位置开始，撤销/重做由 verifyBoardDrag 单独覆盖。
    await writeFile(file + '.rebound', JSON.stringify(initial));
    await rename(file + '.rebound', file);
    await b.call('Page.reload');
    await b.wait(plane + '[data-board-move-enabled]');
    await waitFor(async () => same((await read()).nodes[movingId], before) && near(await measure(selector), before), name + ' 恢复原位置');
  }
}
