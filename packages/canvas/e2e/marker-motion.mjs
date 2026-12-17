import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { waitFor } from './cdp.mjs';
import { frameSummary } from './fixtures/frame-intervals.mjs';

// 通过 unified-change-sheet-b2.mjs --markers 复用隔离的购物车和真实跨源页面。
export async function exerciseMarkers({ b, narrow, theme, stable, maybeShot, frameDom, shotDir, serverState }) {
  const reduced = process.argv.includes('--reduce');
  const movie = process.argv.includes('--record');
  const name = [theme, narrow ? '390' : '1280', reduced ? 'reduce' : 'normal'].join('-');
  const input = '.canvas-inline-composer textarea';
  const panel = '.canvas-inline-card';
  const reply = panel + ' .canvas-inline-reply-bar textarea';
  const frame = '[data-board="cart"] iframe';
  const pin = '[data-testid="inline-draft-pin"]';
  const surface = '[data-motion-surface]';
  const marker = '[data-testid="comment-pointer-avatar"]';
  const focus = 'button[aria-label="聚焦当前页面"]';
  const frames = [];
  let recording;
  const shot = async label => {
    if (!movie) await maybeShot(name + '-' + label + '.png');
  };
  const save = (file, content) => shotDir && writeFile(path.join(shotDir, name + '-' + file), JSON.stringify(content));
  const pointer = (x, y) => b.mouse('mouseMoved', x, y, 'none');
  const point = (px, py) => b.evaluate((frame, px, py) => {
    const r = document.querySelector(frame).getBoundingClientRect();
    const x = r.x + px * r.width, y = r.y + py * r.height;
    const hit = document.elementFromPoint(x, y);
    if (window.markTrace) {
      window.markTrace.previous = document.querySelector('.canvas-inline-composer textarea');
      window.markTrace.record('aim', { px, py, x, y, top: r.top, left: r.left, hit: hit?.tagName });
    }
    return [x, y, hit?.matches(frame), r.width];
  }, frame, px, py);
  const focused = selector => waitFor(() => b.evaluate(sel => document.activeElement.matches(sel), selector), '实焦点 ' + selector);
  const gone = selector => waitFor(async () => !await b.query(selector), '收起 ' + selector);
  const close = async () => { await b.key('Escape'); await gone(surface); };
  const ticks = count => b.evaluate(n => new Promise(resolve => {
    function next() { if (--n <= 0) resolve(); else requestAnimationFrame(next); }
    requestAnimationFrame(next);
  }), count);
  const stage = key => b.evaluate(key => {
    window.stage = key;
    window.lastFrame = 0;
  }, key);
  const settle = async () => { await stable(); await ticks(reduced ? 7 : 2); await stage(null); };
  const type = async text => {
    for (const char of text) {
      await b.insert(char);
      await ticks(2);
    }
  };
  const align = selector => b.evaluate(sel => {
    const field = document.querySelector(sel);
    const button = field.closest('form').querySelector('button[type="submit"]');
    const box = field.closest('form').getBoundingClientRect();
    const css = getComputedStyle(field);
    const bounds = field.getBoundingClientRect();
    const send = button.getBoundingClientRect();
    const line = parseFloat(css.lineHeight);
    const start = bounds.y - box.y + parseFloat(css.paddingTop) + line / 2;
    return { x: bounds.left - box.left + parseFloat(css.paddingLeft), start, line, font: css.fontSize,
      height: box.height, send: send.y + send.height / 2 - box.y, inset: box.right - send.right };
  }, selector);

  if (narrow) await b.call('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
  await b.call('Emulation.setEmulatedMedia', { features: [
    { name: 'prefers-color-scheme', value: theme }, { name: 'prefers-reduced-motion', value: reduced ? 'reduce' : 'no-preference' },
  ] });
  await b.focus('.canvas-plane');
  await b.key('c');
  await b.wait('[data-testid="comment-author-chip"]');
  await b.click(focus);
  await stable();
  const loads = serverState.cartLoads;
  assert.equal(await b.evaluate(() => document.documentElement.dataset.theme), theme);
  if (movie) {
    recording = b.on('Page.screencastFrame', ({ data, sessionId, metadata }) => {
      frames.push({ data, t: metadata.timestamp });
      void b.call('Page.screencastFrameAck', { sessionId });
    });
    await b.call('Page.startScreencast', { format: 'jpeg', quality: 88, everyNthFrame: 1 });
  }
  await b.evaluate((frame, input) => {
    // 在快速点击原有 CDP 调用中留证，不插入等待或重发点击。
    const events = [];
    const drafts = new WeakMap();
    let number = 0;
    function record(type, detail) {
      const field = document.querySelector(input);
      if (field && !drafts.has(field)) drafts.set(field, ++number);
      events.push({ time: performance.now(), type, detail, draft: drafts.get(field),
        focus: document.activeElement.tagName, focused: !!field && document.activeElement === field,
        camera: document.querySelector('.react-flow__viewport').style.transform });
    }
    const observer = new AbortController();
    const options = { capture: true, signal: observer.signal };
    for (const type of ['pointerdown', 'click', 'focusin', 'focusout']) {
      window.addEventListener(type, e => record(type, [e.target.tagName, e.clientX, e.clientY]), options);
    }
    window.addEventListener('message', e => {
      if (e.source !== document.querySelector(frame)?.contentWindow) return;
      if (e.data?.type === 'annotation-add' || (e.data?.type === 'comment-pointer' && e.data.released === true)) {
        const { x, y, width, height } = e.data.point;
        record(e.data.released ? 'release' : 'annotation-add', { x, y, width, height });
      }
    }, options);
    window.markTrace = { events, record, observer };
    window.framesMeasured = [];
    window.blocks = [];
    if (PerformanceObserver.supportedEntryTypes.includes('long-animation-frame')) {
      window.blockObserver = new PerformanceObserver(list => {
        for (const frame of list.getEntries()) window.blocks.push({
          time: frame.startTime, duration: frame.duration, render: frame.renderStart,
          scripts: frame.scripts.map(s => [s.sourceFunctionName, s.duration, s.forcedStyleAndLayoutDuration]),
        });
      });
      window.blockObserver.observe({ type: 'long-animation-frame' });
    }
    window.running = true;
    const identities = new WeakMap();
    let sequence = 0;
    const sample = time => {
      if (!window.running) return;
      if (window.stage) {
        const node = document.querySelector('[data-motion-surface]');
        if (node && !identities.has(node)) identities.set(node, ++sequence);
        const rect = node?.getBoundingClientRect();
        const pin = document.querySelector('[data-testid="inline-draft-pin"],[aria-pressed=true][data-annotation-pin-id]')?.getBoundingClientRect();
        window.framesMeasured.push({
          stage: window.stage, time, dt: window.lastFrame ? time - window.lastFrame : null,
          id: identities.get(node), width: rect?.width, height: rect?.height,
          pin: pin && [pin.left, pin.top], camera: document.querySelector('.react-flow__viewport').style.transform,
          focus: document.activeElement.tagName,
          motion: node?.getAnimations().map(a => [a.effect.getKeyframes().map(f => Object.keys(f)), a.effect.getTiming().duration]),
        });
        window.lastFrame = time;
      }
      requestAnimationFrame(sample);
    };
    requestAnimationFrame(sample);
  }, frame, input);
  let complete = false;
  try {
    // 反向时不等待离场完成，落点改变后只有最后一次操作接收输入。
    const camera = () => b.evaluate(() => document.querySelector('.react-flow__viewport').style.transform);
    const aim = async (x, y) => {
      const [cx, cy, hit] = await point(x, y);
      assert.ok(hit, JSON.stringify({ x, y, cx, cy }));
      await b.clickAt(cx, cy);
      await waitFor(() => b.evaluate(sel => {
        const current = document.querySelector(sel);
        return current && document.activeElement === current && current !== window.markTrace.previous;
      }, input), '最后一次落点的输入框获得实焦点');
    };
    await aim(.3, .5);
    await ticks(3);
    await b.evaluate(sel => { window.reversing = document.querySelector(sel); }, surface);
    await b.key('Escape');
    await aim(.61, .45);
    if (!reduced) assert.ok(await b.evaluate(sel => window.reversing === document.querySelector(sel), surface));
    await b.insert('取消后重开');
    await focused(input);
    await b.fill(input, '');
    await close();
    await b.click(focus);
    await stable();
    await aim(.46, .85);
    if (!narrow && !reduced) {
      await b.wait('.canvas-plane[data-camera-moving]');
      await b.mouse('mousePressed', 1050, 240);
      await b.mouse('mouseMoved', 1015, 261, 'left', 1);
      await b.mouse('mouseReleased', 1015, 261);
      await ticks(2);
      const manual = await camera();
      await ticks(18);
      assert.equal(await camera(), manual, '手动平移打断自动镜头，不再回拉');
      assert.ok(await b.query(input));
    }
    await b.focus(input);
    await close();
    await b.click(focus);
    await stable();
    if (!narrow) {
      await aim(.45, .12);
      await aim(.15, .54);
      await b.insert('最后一次落点');
      await stable();
      assert.equal(await b.evaluate(sel => document.activeElement === document.querySelector(sel)
        && document.activeElement.value === '最后一次落点', input), true);
      const parked = '[data-testid="inline-parked-pin"]';
      await aim(.15, .41);
      await stable();
      assert.deepEqual(await b.evaluate((input, parked) => [
        document.querySelectorAll(input).length, document.activeElement.matches(input),
        document.activeElement.value, document.querySelectorAll(parked).length,
      ], input, parked), [1, true, '', 1], '新落点只创建一个输入框，前一条草稿仍可取回');
      await close();
      await b.click(parked);
      await focused(input);
      assert.equal(await b.evaluate(() => document.activeElement.value), '最后一次落点');
      await gone(parked);
      await b.fill(input, '');
      await close();
      await b.click(focus);
      await stable();
    }
    await b.evaluate(() => {
      window.markTrace.observer.abort();
      window.markTrace.record('rapid-complete');
      window.rapidEvents = window.markTrace.events;
      delete window.markTrace;
    });
    const points = [[.5,.5], [.09,.11], [.91,.89], [.91,.11], [.09,.89]];
    for (const [i, [px, py]] of points.entries()) {
      if (i) {
        await b.click(focus);
        await stable();
      }
      const [x, y, hit, width] = await point(px, py);
      assert.ok(hit, JSON.stringify({ x, y, width, px, py }));
      await pointer(x, y);
      await waitFor(() => b.evaluate((selector, x, y) => {
        const r = document.querySelector(selector)?.getBoundingClientRect();
        return r && Math.hypot(r.left - x, r.bottom - y) < 2;
      }, marker, x, y), '尖角与真实落点一致');
      assert.equal(await frameDom('cart', () => getComputedStyle(document.body).cursor), 'none');
      if (!i) await shot('01-aim');
      await stage('落点');
      await b.clickAt(x, y);
      await focused(input);
      await b.evaluate(sel => { window.shell = document.querySelector(sel); }, surface);
      const empty = await align(input);
      if (!i) {
        await settle();
        await shot('01-empty');
      }
      await b.insert('第' + (i + 1) + '条');
      await settle();
      assert.equal(await b.query(marker), false, '落定时不残留指针头像');
      assert.ok(await b.evaluate(sel => {
        const css = getComputedStyle(document.querySelector(sel));
        return css.borderBottomLeftRadius === '50%' && css.borderTopRightRadius === '50%';
      }, pin), '头像尖角收回为正圆');
      const [nx, ny, , nw] = await point(px, py);
      assert.ok(Math.abs(nw - width) < .1);
      const target = await b.point(pin);
      assert.ok(Math.hypot(nx - target[0], ny - target[1]) < 2, JSON.stringify({ nx, ny, target }));
      const viewport = await b.evaluate(() => {
        const plane = document.querySelector('.canvas-plane').getBoundingClientRect();
        const bounds = { left: plane.x, top: plane.y, right: plane.right, bottom: plane.bottom };
        for (const el of document.querySelectorAll('[data-viewport-edge]')) {
          if (el.closest('[inert], [hidden]') || getComputedStyle(el).visibility !== 'visible') continue;
          const edge = el.dataset.viewportEdge;
          const r = el.getBoundingClientRect();
          if (!r.width || !r.height) continue;
          if (edge === 'left') bounds.left = Math.max(bounds.left, r.right);
          if (edge === 'top') bounds.top = Math.max(bounds.top, r.bottom);
          if (edge === 'right') bounds.right = Math.min(bounds.right, r.left);
          if (edge === 'bottom') bounds.bottom = Math.min(bounds.bottom, r.top);
        }
        const r = window.shell.getBoundingClientRect();
        return { ...bounds, box: [r.left, r.top, r.right, r.bottom] };
      });
      const { left, top, right, bottom, box } = viewport;
      assert.ok(box[0] >= nx + 13 && box[2] <= right && box[1] >= top && box[3] <= bottom, JSON.stringify({ nx, ny, viewport }));
      if (Math.abs(y - (top + bottom) / 2) > (bottom - top) * .15) assert.ok(Math.abs(ny - (top + bottom) / 2) < 2);
      else assert.ok(Math.abs(ny - y) < 2);
      if (Math.abs(x - (left + right) / 2) <= .3 * (right - left) && x + 352 <= right) assert.ok(Math.abs(x - nx) < 2);
      console.log('落点', i, { x, y, nx, ny, width, viewport });
      assert.deepEqual(await align(input), empty);
      assert.ok(Math.abs(empty.start - empty.height / 2) <= 1 && Math.abs(empty.send - empty.start) <= 1, JSON.stringify(empty));
      await stage('输入');
      await type('显示件数');
      await b.key('Enter', 8);
      await type('选中时显示');
      await settle();
      const multiline = await align(input);
      assert.equal(empty.start, multiline.start);
      assert.equal(empty.x, multiline.x);
      assert.equal(multiline.send, empty.send + empty.line);
      if (!i) await shot('02-lines');
      if (i === 0 && !movie) {
        const draft = await b.evaluate(() => document.activeElement.value);
        const off = b.on('Fetch.requestPaused', ({ requestId }) => {
          void b.call('Fetch.fulfillRequest', { requestId, responseCode: 503,
            body: Buffer.from(JSON.stringify({ message: '测试保存失败' })).toString('base64') });
        });
        await b.call('Fetch.enable', { patterns: [{ urlPattern: '*/api/annotations' }] });
        await b.key('Enter');
        await b.wait('.canvas-inline-composer [role="status"]');
        off();
        await b.call('Fetch.disable');
        await focused(input);
        assert.equal(await b.evaluate(() => document.activeElement.value), draft, '保存失败后保留草稿和焦点');
        await shot('02-failed');
      }
      await stage('提交');
      await b.key('Enter');
      await b.wait(panel);
      await settle();
      assert.equal(await b.query(reply), false);
      assert.equal(await b.query('#unified-change-sheet-popover'), false);
      const content = await b.text(panel);
      assert.match(content, /显示件数/);
      if (!i) await shot('03-read');
      const id = await b.evaluate(() => document.querySelector('[data-annotation-pin-id][aria-pressed=true]').dataset.annotationPinId);
      const avatar = '[data-annotation-pin-id="' + id + '"]';
      if (!i) {
        await pointer(8, 80);
        await ticks(14);
        assert.ok(await b.query(panel));
      }
      await stage('展开回复');
      await b.click(panel + ' .canvas-annotation-message');
      await focused(reply);
      await settle();
      const answer = await align(reply);
      assert.equal(answer.x, empty.x);
      assert.equal(answer.line, empty.line);
      assert.equal(answer.font, empty.font);
      assert.equal(answer.inset, empty.inset);
      assert.equal(answer.start, empty.start);
      if (!i) await shot('04-reply');
      for (const text of ['先检查圆角', '再检查件数']) {
        await type(text);
        await stage('追加');
        await b.key('Enter');
        await waitFor(async () => (await b.text(panel))?.includes(text), '回复已追加');
        await focused(reply);
        await settle();
        assert.equal(await b.evaluate(sel => document.querySelector(sel).value, reply), '');
      }
      assert.ok(await b.evaluate(sel => document.querySelector(sel) === window.shell, surface), '同一外框');
      assert.equal(await b.text('[data-testid="change-sheet-trigger"] .change-sheet-trigger-count'), String(i + 1));
      const readContent = () => b.evaluate(sel => [...document.querySelectorAll(sel + ' .canvas-annotation-message, ' +
        sel + ' .canvas-inline-card-meta, ' + sel + ' .annotation-attachment')].map(el => el.textContent), panel);
      const full = await readContent();
      assert.ok(full.includes('先检查圆角') && full.includes('再检查件数'));
      if (!i) await shot('05-replies');
      await stage('收起');
      await close();
      await settle();
      await b.focus('.canvas-plane');
      const [ax, ay] = await b.point(avatar);
      await stage('悬停');
      await pointer(ax, ay);
      await b.wait(panel);
      await settle();
      assert.deepEqual(await readContent(), full);
      assert.equal(await b.query(reply), false);
      assert.ok(await b.evaluate(() => document.activeElement.matches('.canvas-plane')));
      const [tx, ty] = await b.point(panel + ' .canvas-annotation-message');
      const steps = !i ? 26 : 8;
      for (let j = 1; j <= steps; j++) {
        await pointer(ax + (tx - ax) * j / steps, ay + (ty - ay) * j / steps);
        await ticks(!i ? 2 : 1);
        assert.equal(await b.query(panel), true);
      }
      assert.equal(await b.query(reply), false);
      if (!i) {
        await shot('06-hover');
        // 从面板返回头像，再次穿过间隙。离开不足 150ms 应取消退出。
        for (let j = 1; j <= steps; j++) {
          await pointer(tx + (ax - tx) * j / steps, ty + (ay - ty) * j / steps);
          await ticks(1);
          assert.ok(await b.query(panel));
        }
        await pointer(4, 105);
        await ticks(3);
        await pointer(ax, ay);
        await ticks(12);
        assert.ok(await b.query(panel));
        await b.click(panel + ' .canvas-annotation-message');
        await focused(reply);
        await b.insert('稍后继续');
        await close();
        await b.click(avatar);
        await focused(reply);
        assert.equal(await b.evaluate(() => document.activeElement.value), '稍后继续');
        await b.fill(reply, '');
        await close();
        await pointer(4, 105);
        await pointer(ax, ay);
        await b.wait(panel);
      }
      await pointer(4, 105);
      await gone(panel);
      await stable();
    }
    assert.equal(serverState.cartLoads, loads, '平移和评论不能重载当前画板');
    complete = true;
    console.log('实测 五次连续落点、正文、跨间隙悬停、回复、收起通过');
  } finally {
    const rapid = await b.evaluate(() => {
      window.markTrace?.observer.abort();
      window.markTrace?.record('rapid-failed');
      return window.rapidEvents ?? window.markTrace?.events;
    });
    await save('rapid.json', rapid);
    console.log('快速改点', JSON.stringify(rapid));
    const data = await b.evaluate(() => {
      window.running = false;
      return window.framesMeasured;
    });
    await save('samples.json', data);
    await save('blocks.json', await b.evaluate(() => {
      window.blockObserver?.disconnect();
      return window.blocks;
    }));
    if (movie) {
      await b.call('Page.stopScreencast');
      recording();
      await save('movie.json', frames);
    }
    await maybeShot(name + '-last.png');
    const summaries = [];
    for (const key of new Set(data.map(f => f.stage))) {
      const items = data.filter(f => f.stage === key);
      const summary = frameSummary(items.map(f => f.dt).filter(Boolean));
      console.log(key, JSON.stringify(summary));
      summaries.push({ key, ...summary });
    }
    if (complete) {
      const animated = data.filter(f => f.motion?.length);
      if (reduced) assert.equal(animated.length, 0, '减少动态效果不动画尺寸');
      else {
        assert.ok(animated.some(f => f.width > 1 && f.width < 220 && f.stage === '落点'), '横向展开中间帧');
        assert.ok(animated.some(f => f.width > 1 && f.width < 220 && f.stage === '收起'), '反向收起中间帧');
        assert.ok(animated.some(f => f.stage === '追加' && f.motion.some(([keys]) => keys.some(k => k.includes('height')))));
      }
      if (!movie) {
        assert.equal(summaries.length, 7);
        assert.deepEqual(summaries.filter(s => !s.enough || s.overBudget), [], '各阶段至少 30 个间隔、P95 ≤34 ms、最长 ≤50 ms');
      }
    }
  }
}
