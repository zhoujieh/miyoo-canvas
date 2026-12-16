import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { start } from '../../server/src/server.mjs';
import { loadDemoAppContainer } from '../../../examples/safe-area-matrix/project.mjs';
import { removeTempDir, waitFor, withBrowser } from './cdp.mjs';

// 真实宿主内的同源文档树。中间页本身是普通业务页，各层均由浏览器原生解析。
const nonce = 'bWl5b28tdGVzdA==';
const script = `(() => {
  const host = location.ancestorOrigins[location.ancestorOrigins.length - 1];
  const report = (phase, values = {}) => top.postMessage({
    test: 'nested-load', phase, page: location.pathname, start: performance.timeOrigin,
    elapsed: performance.now(), ...values,
  }, host);
  const sample = () => ({
    app: typeof window.WebViewJavascriptBridge?.callHandler,
    board: !!document.querySelector('script[data-miyoo-board]'),
    top: getComputedStyle(document.documentElement).getPropertyValue('--miyoo-safe-top').trim(),
    cache: JSON.parse(localStorage.getItem('statusBarCache') || 'null')?.statusBarHeight ?? null,
    client: new URLSearchParams(location.search).get('client_type'),
  });
  report('script', { ...sample(),
    loaderless: parent !== top && parent.location.href === 'about:srcdoc' &&
      !parent.document.documentElement.hasAttribute('data-miyoo-loader'),
  });
  requestAnimationFrame(() => report('frame', sample()));
  addEventListener('load', () => report('load'));
  addEventListener('message', event => {
    if (event.source !== parent) return;
    if (event.data?.channel === 'miyoo-bridge/1' && event.data.type === 'init') report('init');
    if (parent === top && event.origin === host && event.data?.test === 'insert') {
      let doc = document;
      for (let i = 0; i < event.data.wrappers; i++) doc = doc.getElementById('f0').contentDocument;
      event.data.paths.forEach((path, i) => {
        const frame = doc.createElement('iframe');
        frame.id = 'f' + i;
        frame.src = path;
        doc.body.append(frame);
      });
    }
  });
})();`;

const root = await mkdtemp(path.join(tmpdir(), 'miyoo-nesting-'));
const project = path.join(root, 'project');
const profile = path.join(root, 'profile');
let app, current;
const children = (level, { depth, count }) => level + 1 < depth
  ? ['/level-' + (level + 1)] : Array.from({ length: count }, (_, i) => '/leaf-' + i);
// 中间文档只包含业务标记，不经过代理，也没有加载脚本。动态组待页面就绪后再创建叶子。
function wrapSrcdoc(tags, depth) {
  for (let i = 0; i < depth; i++) {
    const raw = '<!doctype html><style>body{margin:0}iframe{display:block;width:280px;height:' +
      (i === 0 ? 40 : 400) + 'px;border:none}</style><body>' + tags;
    tags = '<iframe id="f0" srcdoc="' + raw.replaceAll('&', '&amp;').replaceAll('"', '&quot;') + '"></iframe>';
  }
  return tags;
}

const server = http.createServer((req, res) => {
  const pathname = new URL(req.url, 'http://fixture').pathname;
  if (pathname === '/hold') {
    current.resume = () => { if (!res.writableEnded) res.writeHead(204).end(); };
    return;
  }
  if (pathname === '/foreign') {
    const proxy = app.origin.replace('://', '://web--nested.');
    return res.writeHead(200, { 'Content-Type': 'text/html' }).end(
      `<!doctype html><iframe src="${proxy}/boundary?mode=foreign"></iframe>`);
  }
  if (pathname === '/boundary') {
    // 叶子与画板同源，但中间隔着异源文档或不透明沙箱。试探消息只使用无效的放行字符串。
    const mode = new URL(req.url, 'http://fixture').searchParams.get('mode');
    return res.writeHead(200, { 'Content-Type': 'text/html', 'Content-Security-Policy': `script-src 'nonce-${nonce}'` })
      .end(`<!doctype html><script nonce="${nonce}">
        parent.parent.postMessage({ channel: 'miyoo-bridge/1', type: 'nested-release', nonce: 'a'.repeat(36) },
          ${JSON.stringify(app.origin.replace('://', '://web--nested.'))});
        top.postMessage({ test: 'boundary', mode: ${JSON.stringify(mode)}, opaque: window.origin === 'null',
          board: !!document.querySelector('script[data-miyoo-board]'), app: !!window.WebViewJavascriptBridge,
          client: new URLSearchParams(location.search).has('client_type') }, ${JSON.stringify(app.origin)});
      </script>`);
  }
  if (pathname === '/business.js') return res.writeHead(200, { 'Content-Type': 'text/javascript' }).end(script);
  const leaf = pathname.startsWith('/leaf-');
  if (!leaf && !pathname.startsWith('/level-')) return res.writeHead(404).end();
  const scene = current;
  scene.requests.push(pathname);
  const level = Number(pathname.split('-')[1]);
  const external = scene.external && (leaf || scene.externalParent);
  // 在独立来源挂住中间层的 load，不占业务代理的连接。直到所有子页绘制才允许编辑器 init。
  const hold = scene.hold && !leaf && level === scene.depth - 1
    ? `<img width="1" height="1" src="http://127.0.0.1:${server.address().port}/hold">` : '';
  const paths = leaf || (level === 0 && scene.dynamic) ? [] : children(scene.wrappers ? scene.depth - 1 : level, scene);
  let tags = paths.map((url, i) => `<iframe id="f${i}" src="${url}"></iframe>`).join('');
  if (!leaf && scene.wrappers) tags = wrapSrcdoc(tags, scene.wrappers);
  const scripts = external ? '<script src="/business.js"></script>' : `<script nonce="${nonce}">${script}</script>`;
  const policy = external ? "script-src 'self'; require-trusted-types-for 'script'; trusted-types 'none'"
    : `script-src 'nonce-${nonce}' 'strict-dynamic'`;
  const send = () => res.writeHead(200, {
    'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': policy + "; connect-src 'none'; base-uri 'none'",
  }).end(`<!doctype html><html><head>${scripts}<style>
    body{margin:0;padding-top:${level === 0 && !leaf ? 80 : 0}px} iframe{display:block;width:280px;height:${level + 1 < scene.depth ? 400 : 40}px;border:none}
    </style></head><body>${hold}${leaf ? '<button id="action">编辑样本</button>' : tags}</body></html>`);
  if (!leaf || scene.released) return send();
  // 同时收到一组请求后统一回包。8 帧组须至少打满浏览器的 6 个 HTTP/1.1 连接。
  if (!scene.pending.length) scene.timer = setTimeout(scene.release, 1000);
  scene.pending.push(send);
  if (scene.pending.length === Math.min(6, scene.count)) scene.release();
});

function fixture(depth, count, external, dynamic, { hold = false, externalParent = false, wrappers = 0 } = {}) {
  const scene = {
    depth, count, external, dynamic, hold, externalParent, wrappers, requests: [], pending: [],
    label: [dynamic ? '动态' : '冷启动', external ? 'self' : 'nonce', wrappers ? 'srcdoc' : hold ? '延后初始化' : '正常', depth + '层', count + '帧'].join(' '),
    release() {
      if (scene.released) return;
      scene.released = true;
      clearTimeout(scene.timer);
      scene.peak = scene.pending.length;
      for (const send of scene.pending.splice(0)) send();
    },
  };
  return scene;
}

const selector = '[data-board="outer"] iframe.board-live-frame';
async function verifyTools(b, depth) {
  const { targetInfos } = await b.call('Target.getTargets');
  const target = targetInfos.find(t => t.type === 'iframe' && new URL(t.url).pathname === '/level-0');
  assert.ok(target);
  const { sessionId } = await b.call('Target.attachToTarget', { targetId: target.targetId, flatten: true });
  const leaf = async () => {
    const result = await b.call('Runtime.evaluate', { expression: `(() => {
      let doc = document, x = 0, y = 0;
      for (let i = 0; i < ${depth}; i++) {
        const child = doc.getElementById('f0');
        const rect = child.getBoundingClientRect();
        x += rect.x; y += rect.y;
        doc = child.contentDocument;
      }
      const el = doc.getElementById('action'), rect = el.getBoundingClientRect();
      return { x: x + rect.x + rect.width / 2, y: y + rect.y + rect.height / 2,
        tool: doc.documentElement.dataset.miyooCanvasTool, opacity: el.style.opacity };
    })()`, returnByValue: true }, sessionId);
    return result.result.value;
  };
  async function click(key, tool, type) {
    await b.focus('.canvas-plane');
    await b.key(key);
    await waitFor(async () => (await leaf()).tool === tool, '设计工具传递至最深子页 ' + tool);
    await b.wait('.canvas-plane:not([data-camera-moving])');
    await b.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(() => done(true)))));
    const point = await b.evaluate((sel, { x, y }) => {
      const el = document.querySelector(sel), rect = el.getBoundingClientRect();
      return [rect.x + x * rect.width / el.clientWidth, rect.y + y * rect.height / el.clientHeight];
    }, selector, await leaf());
    await b.clickAt(...point);
    return waitFor(() => b.evaluate(type => window.toolMessages.findLast(e => e.type === type), type), type);
  }
  try {
    const picked = await click('v', 'edit', 'inspect-select');
    assert.equal(picked.element.tag, 'button');
    const id = randomUUID();
    await b.evaluate((sel, id, target) => {
      const state = window.toolMessages.findLast(e => e.type === 'state');
      document.querySelector(sel).contentWindow.postMessage({
        channel: state.channel, type: 'request', id, frameId: state.frameId, token: state.token,
        cmd: 'applyStyles', payload: { selector: target, patch: { opacity: '0.6' } },
      }, state.origin);
    }, selector, id, picked.element.selector);
    const reply = await waitFor(() => b.evaluate(id => window.toolMessages.find(e => e.id === id), id), '跨层回写样式');
    assert.equal(reply.ok, true);
    assert.equal((await leaf()).opacity, '0.6');
    const note = await click('c', 'comment', 'annotation-add');
    assert.equal(note.anchor.target.css, '#action');
    assert.equal(note.anchor.frames.length, depth);
    console.log('实测 最深层选取、编辑和标注成功');
  } finally {
    await b.call('Target.detachFromTarget', { sessionId });
  }
}

async function run(b, scene) {
  current = scene;
  const { depth, count, label } = scene;
  await b.call('Page.navigate', { url: 'about:blank' });
  await b.call('Page.navigate', { url: app.origin + '/' + app.slug + '/' });
  await b.wait(selector);
  let resumeTools;
  if (scene.dynamic) {
    await b.wait(selector + '[data-miyoo-bridge="ready"]');
    if (scene.hold) {
      // 只暂停设计代码。不要拦截承载环境确认的脚本或任何业务资源。
      const { targetInfos } = await b.call('Target.getTargets');
      const target = targetInfos.find(t => t.type === 'iframe' && new URL(t.url).pathname === '/level-0');
      const { sessionId } = await b.call('Target.attachToTarget', { targetId: target.targetId, flatten: true });
      const pending = [];
      const off = b.on('Fetch.requestPaused', event => pending.push(event.requestId));
      const urlPattern = '*/__miyoo/bridge.js' + (scene.external ? '*tools' : '');
      await b.call('Fetch.enable', { patterns: [{ resourceType: 'Script', urlPattern }] }, sessionId);
      resumeTools = async () => {
        await waitFor(() => pending.length, label + ' 确认设计脚本仍在等待');
        console.log('实测 首帧已展示，设计脚本仍暂停', pending.length);
        await Promise.all(pending.map(requestId => b.call('Fetch.continueRequest', { requestId }, sessionId)));
        await b.call('Fetch.disable', {}, sessionId);
        off();
        await b.call('Target.detachFromTarget', { sessionId });
      };
    }
    await b.evaluate((sel, paths, wrappers) => {
      const frame = document.querySelector(sel);
      frame.contentWindow.postMessage({ test: 'insert', paths, wrappers }, new URL(frame.src).origin);
    }, selector, children(scene.wrappers, scene), scene.wrappers);
  }
  const expected = [...Array.from({ length: depth - scene.wrappers }, (_, i) => '/level-' + i),
    ...Array.from({ length: count }, (_, i) => '/leaf-' + i)];
  const displayed = await waitFor(() => b.evaluate((n, sel) => {
    const log = window.log;
    const el = document.querySelector(sel);
    return log?.filter(e => e.phase === 'frame').length >= n && el?.checkVisibility({ visibilityProperty: true }) && log;
  }, expected.length, selector), label + ' 逐帧展示', 8000);
  if (scene.hold) {
    assert.ok(scene.resume, '中间层资源尚未返回');
    const blocked = displayed.filter(e => e.page === '/level-' + (depth - 1));
    assert.ok(!blocked.some(e => e.phase === 'load' || e.phase === 'init'), '子页在上层 load 和 init 之前可见');
    assert.ok(!displayed.some(e => e.page.startsWith('/leaf-') && e.phase === 'init'));
    await resumeTools?.();
    scene.resume();
  }
  const events = await waitFor(() => b.evaluate(n => {
    const log = window.log;
    return log?.filter(e => e.phase === 'init').length >= n && log;
  }, expected.length), label + ' 接续各层设计桥', 6000);
  assert.deepEqual(events.filter(e => e.phase === 'init').map(e => e.page).sort(), [...expected].sort());
  const leaves = phase => events.filter(e => e.phase === phase && e.page.startsWith('/leaf-'));
  const range = (phase, field = 'elapsed') => {
    const values = leaves(phase).map(e => e[field]);
    return [Math.min(...values), Math.max(...values)].map(value => Math.round(value * 10) / 10);
  };
  const [first, last] = range('script', 'start');
  if (scene.wrappers) assert.ok(leaves('script').every(e => e.loaderless), '直属父页必须是无加载器 srcdoc');
  const upper = events.filter(e => e.page === '/level-' + (depth - 1 - scene.wrappers));
  console.log('实测', label, JSON.stringify({
    peak: scene.peak, startSpread: Math.round(last - first), first: range('script'), frame: range('frame'),
    parent: upper.map(e => [e.phase, Math.round(e.elapsed)]),
    requests: scene.requests.length, executions: events.filter(e => e.phase === 'script').length,
  }));
  assert.equal(scene.peak, Math.min(6, count), label + ' 上游并发数');
  assert.ok(last - first < 300, label + ' 并发启动');
  assert.deepEqual(scene.requests.sort(), expected.sort(), label + ' 每个文档只取一次');
  for (const phase of ['script', 'frame']) {
    const rows = events.filter(e => e.phase === phase);
    assert.deepEqual(rows.map(e => e.page).sort(), expected, label + ' 每个文档各执行一次 ' + phase);
    for (const e of rows) {
      const data = [e.board, e.app, e.top, e.cache, e.client];
      assert.deepEqual(data, e.page === '/level-0'
        ? [true, 'function', '62px', 62, 'ios'] : [false, 'undefined', '0px', null, null], label + ' ' + e.page + ' ' + phase);
    }
  }
  if (scene.hold || (scene.wrappers && count === 1)) await verifyTools(b, depth);
  return { label, ok: range('script')[1] < 1000 && range('frame')[1] < 1200 };
}

async function checkBoundaries(b) {
  const scene = current = fixture(2, 1, false, true, { wrappers: 1 });
  await b.call('Page.navigate', { url: 'about:blank' });
  await b.call('Page.navigate', { url: app.origin + '/' + app.slug + '/' });
  await b.wait(selector + '[data-miyoo-bridge="ready"]');
  const { targetInfos } = await b.call('Target.getTargets');
  const target = targetInfos.find(t => t.type === 'iframe' && new URL(t.url).pathname === '/level-0');
  assert.ok(target);
  const { sessionId } = await b.call('Target.attachToTarget', { targetId: target.targetId, flatten: true });
  const inBoard = async expression => {
    const result = await b.call('Runtime.evaluate', { expression, returnByValue: true }, sessionId);
    assert.equal(result.exceptionDetails, undefined, result.exceptionDetails?.exception?.description);
  };
  try {
    // 由真实宿主先扣下一次放行。取消整棵子树后立即新建，旧凭据必须失效。
    await b.evaluate(() => { window.holdRelease = true; });
    await inBoard(`document.getElementById('f0').contentDocument.body.append(
      Object.assign(document.createElement('iframe'), { src: '/leaf-cancel' }))`);
    await waitFor(() => b.evaluate(() => !!window.cancelled), '捕获子页放行请求');
    await inBoard(`document.getElementById('f0').remove();
      document.body.append(Object.assign(document.createElement('iframe'), {
        srcdoc: '<iframe src="/leaf-replacement"></iframe>'
      }))`);
    await waitFor(() => b.evaluate(() => window.log.some(e => e.page === '/leaf-replacement' && e.phase === 'frame')),
      '替换后的子页可见');
    const status = await b.evaluate(async () => (await fetch('/api/frame-context', {
      method: 'POST', headers: {
        'X-Miyoo-Frame': window.cancelled.nonce, 'X-Miyoo-Origin': window.cancelled.origin, 'X-Miyoo-Board': '',
      },
    })).status);
    assert.equal(status, 404, '取消的文档凭据不可重用');
    assert.deepEqual(scene.requests, ['/level-0', '/leaf-cancel', '/leaf-replacement']);
    const log = await b.evaluate(() => window.log.filter(e => e.phase === 'script').map(e => e.page));
    assert.deepEqual(log, ['/level-0', '/leaf-replacement'], '取消页不执行，替换页只执行一次');

    const before = await b.evaluate(() => window.toolMessages.filter(e => e.type === 'nested-release').length);
    await inBoard(`const foreign = document.createElement('iframe');
      foreign.src = 'http://127.0.0.1:${server.address().port}/foreign';
      const isolated = document.createElement('iframe');
      isolated.setAttribute('sandbox', 'allow-scripts');
      isolated.srcdoc = '<iframe src="/boundary?mode=sandbox"></iframe>';
      document.body.append(foreign, isolated)`);
    const reports = await waitFor(() => b.evaluate(() => window.boundaries.length === 2 && window.boundaries),
      '异源和沙箱边界加载完成', 6000);
    assert.deepEqual(reports.map(e => e.mode).sort(), ['foreign', 'sandbox']);
    for (const e of reports) {
      assert.equal(e.opaque, e.mode === 'sandbox');
      assert.deepEqual([e.board, e.app, e.client], [false, false, false]);
    }
    assert.equal(await b.evaluate(() => window.toolMessages.filter(e => e.type === 'nested-release').length), before,
      '不可跨越异源或沙箱祖先中继消息');
    console.log('实测 取消替换、迟到放行、异源中间页、沙箱中间页均保持隔离');
  } finally {
    await b.call('Target.detachFromTarget', { sessionId });
  }
}

try {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const folder = path.join(project, 'canvas');
  await Promise.all([mkdir(folder, { recursive: true }), mkdir(profile)]);
  const service = { id: 'web', origin: 'http://127.0.0.1:' + server.address().port, container: await loadDemoAppContainer() };
  const scene = { id: 'outer', title: '多层内嵌', device: 'iphone-16-pro', status: 'ready',
    source: { kind: 'url', service: 'web', path: '/level-0' } };
  await Promise.all([
    writeFile(path.join(profile, 'profile.json'), JSON.stringify({ schema: 'miyoo/0', id: 'nested', services: [service] })),
    writeFile(path.join(folder, 'canvas.json'), JSON.stringify({ schema: 'miyoo/0', title: '嵌套页加载', scenes: [scene] })),
    writeFile(path.join(folder, 'layout.json'), JSON.stringify({ schema: 'miyoo/0', nodes: { outer: { x: 0, y: 0 } } })),
  ]);
  app = await start({ project, profile, port: 0 });
  await withBrowser(path.join(root, 'chrome'), async b => {
    await b.call('Page.addScriptToEvaluateOnNewDocument', { source: `if (self === top) {
      window.log = [];
      window.toolMessages = [];
      window.boundaries = [];
      addEventListener('message', e => {
        if (e.data?.test === 'nested-load') window.log.push(e.data);
        if (e.data?.test === 'boundary') window.boundaries.push(e.data);
        if (window.holdRelease && e.data?.type === 'nested-release' &&
            e.source === document.querySelector('.board-live-frame')?.contentWindow) {
          e.stopImmediatePropagation();
          window.cancelled = { origin: e.origin, nonce: e.data.nonce };
          window.holdRelease = false;
        }
        if (e.source === document.querySelector('.board-live-frame')?.contentWindow && e.data?.channel === 'miyoo-bridge/1')
          window.toolMessages.push({ origin: e.origin, ...e.data });
      });
    }` });
    const results = [];
    for (const dynamic of [false, true]) {
      for (const external of [true, false]) {
        for (const [wrappers, count] of [[1, 1], [1, 6], [1, 8], [3, 8]]) {
          results.push(await run(b, fixture(wrappers + 1, count, external, dynamic, { wrappers })));
        }
        for (const [depth, count] of [[2, 8], [1, 1], [1, 6], [1, 8], [2, 1], [2, 6], [4, 8]]) {
          results.push(await run(b, fixture(depth, count, external, dynamic)));
        }
        results.push(await run(b, fixture(3, 6, external, dynamic, { hold: true, externalParent: external })));
      }
    }
    await checkBoundaries(b);
    assert.deepEqual(results.filter(r => !r.ok), [], '各层不得等待身份超时');
    console.log('实测', results.length, '组多层业务加载与设计工具接续全部通过');
  });
} finally {
  current?.release();
  current?.resume?.();
  await app?.close();
  server.closeAllConnections();
  server.close();
  await removeTempDir(root);
}
