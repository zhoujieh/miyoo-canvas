import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { read, SCHEMA_VERSION, validateDocument } from '@miyoo/schema';
import { getGroupSessionId, readAgentSessions, upsertAgentSession } from '../src/domains/agents-host/agent-sessions.mjs';
import { createAskUserHub } from '../src/domains/collab/ask-user.mjs';
import { installReplayWriteGuard } from '../src/bridge/anchor-replay.js';
import { mutateChangeSheetDrafts, notifyChanges } from '../src/domains/changes/changes.mjs';
import { editDocument } from '../src/domains/changes/edits.mjs';
import { createOrcaDirectManager } from '../src/domains/agents-host/orca-direct.mjs';
import { projectIdFor } from '../src/domains/kernel/project-location.mjs';
import { sanitizePublicEditResponseBody } from '../src/domains/security-public/public-review-guard.mjs';
import { createReviewMedia } from '../src/domains/storage/review-media.mjs';
import { saveThreadTurn } from '../src/domains/storage/thread-store.mjs';
import { handleV14ProjectRoute } from '../src/domains/kernel/v14-routes.mjs';

const bridgeSource = await readFile(new URL('../dist/bridge.js', import.meta.url), 'utf8');

function jsonRequest(method, bodyObj, headers = {}) {
  const payload = JSON.stringify(bodyObj);
  return Object.assign(Readable.from([Buffer.from(payload, 'utf8')]), {
    method,
    headers: {
      'content-type': 'application/json',
      'content-length': String(Buffer.byteLength(payload)),
      ...headers,
    },
  });
}

test('[安全] P0-1：公网评审 PATCH /api/annotations 200 与 409 响应脱敏 sourceHint/堆栈/本机目录', async t => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'miyoo-p01-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const projectDir = path.join(root, 'proj');
  const descDir = path.join(projectDir, 'canvas');
  const profileDir = path.join(root, 'miyoo-home', 'projects', 'p1');
  await mkdir(descDir, { recursive: true });
  await mkdir(profileDir, { recursive: true });

  const fakeUserPrefix = ['', 'U' + 'sers', 'secret_dev'].join('/');
  await writeFile(path.join(descDir, 'canvas.json'), JSON.stringify({
    schema: SCHEMA_VERSION,
    scenes: [{ id: 'home', title: '首页', source: { kind: 'placeholder' } }],
  }));
  await writeFile(path.join(descDir, 'annotations.json'), JSON.stringify({
    schema: SCHEMA_VERSION,
    items: [{
      id: 'local_existing',
      scene: 'home',
      point: { x: 0.2, y: 0.3 },
      text: `本地备注 ${fakeUserPrefix}/internal/App.tsx`,
      status: 'open',
      'x-anchor': {
        version: 2,
        route: '/home',
        sourceHint: { framework: 'react', components: ['App'], file: 'src/App.tsx', line: 12, column: 2 },
        _debugStack: `Error at ${fakeUserPrefix}/internal/App.tsx:12`,
      },
    }],
  }));

  const origin = 'https://review.example.com';
  const media = createReviewMedia({ projectDir, descDir, homeDir: path.join(root, 'miyoo-home') });

  // 触发 409 ETAG_CONFLICT，验证返回的现有全量标注已脱敏
  const conflictRes = await editDocument(
    jsonRequest('PATCH', {
      op: 'add',
      item: { id: 'pub_new', scene: 'home', point: { x: 0.5, y: 0.5 }, text: '公网评论', status: 'open' },
    }, {
      origin,
      'if-match': '"0000000000000000000000000000000000000000000000000000000000000000"',
      'sec-fetch-site': 'same-origin',
      'x-miyoo-page-token': 'valid-token',
    }),
    {
      projectDir,
      profileDir,
      descDir,
      name: 'annotations',
      origin,
      media,
      verifyPageToken: tok => tok === 'valid-token',
      requirePageToken: true,
      publicActor: { viewerAuthorId: 'viewer_1' },
      skipChangesSync: true,
    },
  );
  assert.equal(conflictRes.status, 409);
  const leakedItem = conflictRes.body.data.items[0];
  assert.equal(leakedItem['x-anchor'].sourceHint, undefined, '409 返回的现有标注必须剥离 sourceHint');
  assert.equal(leakedItem['x-anchor']._debugStack, undefined, '409 返回的现有标注必须剥离 _debugStack');
  assert.equal(leakedItem.text.includes(fakeUserPrefix), false, '409 返回的标注文本必须脱敏宿主机目录');

  // 200 成功响应同样脱敏已有本地条目的 sourceHint 与 diagnostics 宿主机路径
  const okRes = await editDocument(
    jsonRequest('PATCH', {
      op: 'add',
      item: { id: 'pub_new', scene: 'home', point: { x: 0.5, y: 0.5 }, text: '公网新增', status: 'open' },
    }, {
      origin,
      'if-match': `"${conflictRes.body.etag}"`,
      'sec-fetch-site': 'same-origin',
      'x-miyoo-page-token': 'valid-token',
    }),
    {
      projectDir,
      profileDir,
      descDir,
      name: 'annotations',
      origin,
      media,
      verifyPageToken: tok => tok === 'valid-token',
      requirePageToken: true,
      publicActor: { viewerAuthorId: 'viewer_1' },
      skipChangesSync: true,
    },
  );
  assert.equal(okRes.status, 200);
  assert.equal(okRes.body.data.items[0]['x-anchor'].sourceHint, undefined);

  const diagClean = sanitizePublicEditResponseBody({
    diagnostics: [{ level: 'warning', message: `fail at ${projectDir}/canvas/annotations.json Authorization: Bearer secret123` }],
  }, { knownDirs: [projectDir] });
  assert.equal(diagClean.diagnostics[0].message.includes(projectDir), false);
  assert.doesNotMatch(diagClean.diagnostics[0].message, /secret123/);
});

test('[安全] P0-2② + P1-4② + P1-5：FOCUS_ANCHOR 收敛禁点与写护栏、表单 submit 拦截、异步裁剪小图回传与嵌套长超时', async () => {
  const winListeners = new Map();
  const docListeners = new Map();
  const signals = [];
  const timeoutDelays = [];
  const origin = 'https://canvas.example';
  const parent = { postMessage: msg => signals.push(msg) };
  const addL = (m, k, fn) => { const a = m.get(k) ?? []; a.push(fn); m.set(k, a); };
  const remL = (m, k, fn) => { const a = m.get(k); if (a) m.set(k, a.filter(f => f !== fn)); };

  let openerClicks = 0;
  let nativeSubmitCalled = 0;
  let formSubmitBlocked = false;

  class FakeHTMLFormElement {
    submit() { nativeSubmitCalled += 1; }
    requestSubmit() { nativeSubmitCalled += 1; }
  }
  const fakeForm = new FakeHTMLFormElement();
  fakeForm.action = '/api/charge';

  const opener = {
    tagName: 'BUTTON',
    localName: 'button',
    type: 'button',
    classList: ['open-btn'],
    textContent: '打开面板',
    _selectors: ['button.open-btn'],
    getBoundingClientRect: () => ({ left: 10, top: 10, right: 80, bottom: 40, width: 70, height: 30 }),
    click() {
      openerClicks += 1;
      try { fakeForm.submit(); } catch { formSubmitBlocked = true; }
    },
  };
  const target = {
    tagName: 'DIV',
    localName: 'div',
    classList: ['detail-box'],
    textContent: '订单详情',
    _selectors: ['div.detail-box'],
    getBoundingClientRect: () => ({ left: 20, top: 60, right: 200, bottom: 120, width: 180, height: 60 }),
  };
  const submitBtnOutsideForm = {
    tagName: 'BUTTON',
    localName: 'button',
    type: 'submit',
    classList: ['ext-submit'],
    textContent: '外置触发',
    hasAttribute: name => name === 'form',
    getAttribute: name => (name === 'form' ? 'pay-form' : null),
    _selectors: ['button.ext-submit'],
    getBoundingClientRect: () => ({ left: 10, top: 130, right: 90, bottom: 160, width: 80, height: 30 }),
    click() { openerClicks += 1; },
  };

  const elements = [opener, target, submitBtnOutsideForm];
  const body = { tagName: 'BODY', localName: 'body', parentElement: null, children: elements, classList: [], isConnected: true, append() {}, getAttribute: () => null, hasAttribute: () => false, closest: () => null, getBoundingClientRect: () => ({ left: 0, top: 0, right: 390, bottom: 844, width: 390, height: 844 }) };
  for (const el of elements) {
    el.parentElement ??= body; el.isConnected ??= true; el.classList ??= []; el.closest ??= () => null;
    el.getAttribute ??= () => null; el.hasAttribute ??= () => false; el.getClientRects ??= () => [1];
    el.scrollIntoView ??= () => {}; el.scrollTo ??= () => {}; el.matches ??= () => false; el.contains ??= o => o === el;
    el.cloneNode ??= () => ({ tagName: el.tagName, textContent: el.textContent, style: { setProperty() {} }, setAttribute() {}, children: [] });
  }

  let drawnSvgSrc = '';
  const fakeCanvas = {
    width: 0,
    height: 0,
    getContext: () => ({ clearRect() {}, drawImage(img) { drawnSvgSrc = String(img?.src ?? ''); } }),
    toDataURL: () => 'data:image/webp;base64,' + Buffer.from('RIFF1234WEBPVP8 0123456789').toString('base64'),
  };
  class FakeXMLSerializer {
    serializeToString(node) { return `<div class="cloned">${node?.textContent ?? ''}</div>`; }
  }
  class FakeImage {
    set src(val) {
      this._src = val;
      if (typeof this.onload === 'function') this.onload();
    }
    get src() { return this._src; }
  }

  const documentObj = {
    documentElement: { hasAttribute: () => false, setAttribute() {}, removeAttribute() {}, append() {}, style: { length: 0, item: () => '', getPropertyValue: () => '' }, scrollWidth: 390, scrollHeight: 844 },
    body,
    head: { append() {} },
    title: '测试页',
    currentScript: { dataset: { miyooCanvasOrigin: origin, miyooBoard: 'order_board' } },
    querySelector: sel => elements.find(e => e._selectors.includes(sel)) ?? null,
    querySelectorAll: sel => elements.filter(e => e._selectors.includes(sel)),
    getElementsByTagName: tag => elements.filter(e => e.tagName === String(tag).toUpperCase()),
    elementsFromPoint: (x, y) => elements.filter(e => { const r = e.getBoundingClientRect(); return x >= r.left && x <= r.right && y >= r.top && y <= r.bottom; }),
    elementFromPoint: (x, y) => elements.find(e => { const r = e.getBoundingClientRect(); return x >= r.left && x <= r.right && y >= r.top && y <= r.bottom; }) ?? null,
    addEventListener: (k, fn) => addL(docListeners, k, fn),
    removeEventListener: (k, fn) => remL(docListeners, k, fn),
    createElement: tag => (tag === 'canvas' ? fakeCanvas : { attachShadow: () => ({ append() {} }), setAttribute() {}, style: {} }),
    styleSheets: [],
  };

  const location = { origin, href: origin + '/orders', pathname: '/orders', search: '', hash: '', assign() {} };
  const windowObj = {
    parent, origin, innerWidth: 390, innerHeight: 844, scrollX: 0, scrollY: 0, devicePixelRatio: 1,
    location, history: { state: null, replaceState() {}, pushState() {} }, document: documentObj,
    HTMLFormElement: FakeHTMLFormElement, fetch: async () => ({ ok: true }), open: () => ({}),
    scrollTo() {}, addEventListener: (k, fn) => addL(winListeners, k, fn), removeEventListener: (k, fn) => remL(winListeners, k, fn),
  };

  const sandbox = {
    window: windowObj, document: documentObj, location, history: windowObj.history,
    HTMLFormElement: FakeHTMLFormElement, Image: FakeImage, XMLSerializer: FakeXMLSerializer,
    innerWidth: 390, innerHeight: 844, scrollX: 0, scrollY: 0, devicePixelRatio: 1,
    MutationObserver: class { observe() {} disconnect() {} }, ResizeObserver: class { observe() {} disconnect() {} },
    requestAnimationFrame: () => 1, cancelAnimationFrame() {},
    setTimeout: (fn, ms) => { timeoutDelays.push(ms); return setTimeout(fn, Math.min(ms, 20)); },
    clearTimeout, URL, CSS: { escape: s => String(s).replace(/([^\w-])/g, '\\$1'), supports: () => true },
    getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1', overflowX: 'visible', overflowY: 'visible', position: 'static', backgroundColor: '#ffffff', color: '#111', getPropertyValue: () => '' }),
  };
  runInNewContext(bridgeSource, sandbox);

  const sendMsg = async data => {
    for (const fn of winListeners.get('message') ?? []) {
      await fn({ source: parent, origin, data: { channel: 'miyoo-bridge/1', frameId: 'f1', token: 'tok', ...data } });
    }
  };
  const req = async (cmd, payload = {}) => {
    const id = `r-${signals.length + 1}`;
    await sendMsg({ type: 'request', id, cmd, payload });
    return signals.find(m => m.type === 'response' && m.id === id);
  };
  await sendMsg({ type: 'init' });

  // 1) P1-4②: captureAnchor 触发异步裁剪小图并经 ANCHOR_CROP 消息回传
  const capRes = await req('captureAnchor', { x: 40, y: 80 });
  assert.equal(capRes.ok, true);
  await new Promise(r => setTimeout(r, 35));
  const cropMsg = signals.find(m => m.type === 'anchor-crop');
  assert.ok(cropMsg, 'captureAnchor 应异步回传 anchor-crop 消息');
  assert.equal(cropMsg.anchorId, capRes.result.anchorId);
  assert.equal(cropMsg.crop.mime, 'image/webp');
  assert.match(cropMsg.crop.dataUrl, /^data:image\/webp;base64,/);
  assert.match(decodeURIComponent(drawnSvgSrc), /<foreignObject\b/, '裁剪小图应走真实 SVG foreignObject 光栅化');

  // 2) P0-2②: 旧命令 focusAnchor 遇到 public 标注绝不执行 trail .click()
  const pubFocus = await req('focusAnchor', {
    request: 101,
    note: {
      id: 'n-pub',
      'x-trust-domain': 'public',
      anchor: {
        route: '/orders',
        target: { css: 'div.detail-box', tag: 'DIV', text: '订单详情' },
        trail: [{ kind: 'disclosure', route: '/orders', target: { css: 'button.open-btn', tag: 'BUTTON', text: '打开面板' }, replayable: true }],
      },
    },
  });
  assert.equal(pubFocus.ok, true);
  assert.equal(openerClicks, 0, '公网标注经 FOCUS_ANCHOR 绝不可自动 click trail');

  // 3) P0-2② + P1-5①: local focusAnchor 拦截原生 form.submit 且跳过带 form 属性/submit 类型的按钮
  const localFocus = await req('focusAnchor', {
    request: 102,
    note: {
      id: 'n-loc',
      anchor: {
        route: '/orders',
        target: { css: 'div.detail-box', tag: 'DIV', text: '订单详情' },
        trail: [
          { kind: 'disclosure', route: '/orders', target: { css: 'button.ext-submit', tag: 'BUTTON', text: '外置触发' }, replayable: true },
          { kind: 'disclosure', route: '/orders', target: { css: 'button.open-btn', tag: 'BUTTON', text: '打开面板' }, replayable: true },
        ],
      },
    },
  });
  assert.equal(localFocus.ok, true);
  assert.equal(openerClicks, 1, '带 form 属性/type=submit 的按钮应被 unsafe 跳过，仅安全按钮执行');
  assert.equal(formSubmitBlocked, true, '回放期原生 HTMLFormElement.prototype.submit 必须被拦截');
  assert.equal(nativeSubmitCalled, 0);

  // 回放结束后原生 submit 恢复正常
  fakeForm.submit();
  assert.equal(nativeSubmitCalled, 1);

  // 4) installReplayWriteGuard 直接单测：拦截 capture submit 事件与 requestSubmit 并正确释放
  let prevented = false;
  let stopped = false;
  const gListeners = [];
  const fakeWin = {
    location: { href: 'http://localhost/' },
    HTMLFormElement: FakeHTMLFormElement,
    addEventListener: (_t, fn) => gListeners.push(fn),
    removeEventListener: (_t, fn) => { const idx = gListeners.indexOf(fn); if (idx >= 0) gListeners.splice(idx, 1); },
  };
  const guard = installReplayWriteGuard(fakeWin);
  for (const fn of gListeners) fn({ target: { tagName: 'FORM' }, preventDefault() { prevented = true; }, stopImmediatePropagation() { stopped = true; } });
  assert.equal(prevented, true);
  assert.equal(stopped, true);
  assert.throws(() => new FakeHTMLFormElement().requestSubmit(), /回放禁写护栏/);
  guard.release();
  assert.equal(gListeners.length, 0);
});

test('[业务] P1-1 + P1-4①② + P2-1：首笔直发离线静默续跑、SSE 流式观察、cropRef 唤醒注入与 section 目标类型', async t => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'miyoo-p11-')));
  const directManager = createOrcaDirectManager();
  t.after(async () => {
    directManager.close();
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });
  const projectDir = path.join(root, 'proj');
  const descDir = path.join(projectDir, 'canvas');
  const homeDir = path.join(root, 'miyoo-home');
  const profileDir = path.join(homeDir, 'projects', 'p1');
  await mkdir(descDir, { recursive: true });
  await mkdir(profileDir, { recursive: true });
  const projectId = projectIdFor(projectDir);

  await writeFile(path.join(descDir, 'canvas.json'), JSON.stringify({
    schema: SCHEMA_VERSION,
    groups: [
      { id: 'orders', title: '订单场景', nav: true },
      { id: 'orders_sec', title: '列表分组', kind: 'section', parent: 'orders' },
    ],
    scenes: [{ id: 'order_list', title: '订单列表', parent: 'orders_sec', source: { kind: 'url', url: '/orders' } }],
  }));
  await writeFile(path.join(descDir, 'annotations.json'), JSON.stringify({ schema: SCHEMA_VERSION, items: [] }));
  await writeFile(path.join(profileDir, 'profile.json'), JSON.stringify({ schema: SCHEMA_VERSION, projectId, name: '测试台' }));

  // 上传合法 <= 16 KiB WebP 落点小图到 review-media
  const media = createReviewMedia({ projectDir, descDir, homeDir });
  const cropId = '22222222-3333-4444-8555-666666666666';
  const webpBuf = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBP'), Buffer.from('VP8 '), Buffer.alloc(24)]);
  const upReq = Object.assign(Readable.from([webpBuf]), {
    method: 'POST',
    url: `/api/annotations/media?id=${cropId}`,
    headers: { origin: 'http://localhost:47631', 'content-type': 'image/webp', 'content-length': String(webpBuf.length) },
  });
  await media.handle(upReq, { writeHead() {}, setHeader() {}, end() {} }, 'http://localhost:47631');

  // P2-1: upsertPrompt 支持 targetType: 'section' 且通过 changes schema 校验
  const draft = await mutateChangeSheetDrafts({
    projectDir,
    profileDir,
    expectedEtag: null,
    body: {
      op: 'upsertPrompt',
      id: 'sec_prompt_1',
      projectId,
      sceneId: 'order_list',
      targetType: 'section',
      text: '统一调整订单分组间距',
      anchor: {
        version: 2,
        route: '/orders',
        element: { selector: '.order-list', tag: 'DIV', text: '订单列表' },
        cropRef: { id: cropId, mime: 'image/webp', width: 120, height: 60, bytes: webpBuf.length },
      },
    },
  });
  assert.equal(draft.data.items[0].targetType, 'section');
  const schemaDiags = validateDocument('changes', draft.data);
  assert.equal(schemaDiags.filter(d => d.level === 'error').length, 0);

  // #130I: 空白画布世界坐标 prompt（space: 'world'，支持负坐标与超 [0,1] 坐标）通过 changes schema 校验并持久化
  const freeCanvasDraft = await mutateChangeSheetDrafts({
    projectDir,
    profileDir,
    expectedEtag: draft.etag,
    body: {
      op: 'upsertPrompt',
      id: 'free_canvas_prompt_1',
      projectId,
      sceneId: 'orders',
      sceneTitle: '订单中心',
      targetType: 'scene',
      point: { x: -710, y: 592, space: 'world' },
      text: '在空白画布新建订单统计页',
    },
  });
  const savedFreePrompt = freeCanvasDraft.data.items.find(item => item.id === 'free_canvas_prompt_1');
  assert.ok(savedFreePrompt);
  assert.deepEqual(savedFreePrompt.point, { x: -710, y: 592, space: 'world' });
  const freeSchemaDiags = validateDocument('changes', freeCanvasDraft.data);
  assert.equal(freeSchemaDiags.filter(d => d.level === 'error').length, 0);

  // P1-1: 首笔直发遇到 inspectTarget offline 时后台静默续跑（不传 --focus），并验证唤醒信封含 cropRef 脱敏路径与流式观察事件
  const deadSid = 'orca_session_id:aaaa1111-1111-4111-8111-111111111111';
  const newSid = 'orca_session_id:bbbb2222-2222-4222-8222-222222222222';
  await upsertAgentSession({
    projectDir,
    profileDir,
    projectId,
    session: { sessionId: deadSid, agentId: 'orca-dead', origin: 'canvas', provider: 'claude', model: 'sonnet', effort: 'high', label: '订单热会话' },
    bindGroupId: 'orders',
  });

  let capturedLaunch = null;
  const streamEvents = [];
  const adapter = {
    name: 'orca',
    defaultHost: 'orca',
    canSend: true,
    canInspectTarget: true,
    canWaitForRequest: true,
    canReadSession: true,
    hasTargetAddress: r => Boolean(r?.sessionId),
    getTargetCacheKey: r => r?.sessionId ?? null,
    buildReceiptTarget: r => ({ host: 'orca', sessionId: r.sessionId, targetAddress: r.sessionId }),
    matchesDeliveryReceipt: () => true,
    resolveConnectedTarget: a => ({ ok: true, ...a, host: 'orca', targetAddress: a.sessionId }),
    extractOwnerAgentIds: () => [],
    async inspectTarget() {
      return { ok: false, definiteNotSent: true, reason: 'session_not_found', message: '会话已关闭' };
    },
    async launchSession(opts) {
      capturedLaunch = opts;
      return { ok: true, sessionId: newSid, agentId: 'orca-resumed' };
    },
    async sendToTarget(routing, payload) {
      if (routing.sessionId === deadSid) {
        throw new Error('不应向离线旧会话继续发 sendToTarget');
      }
      assert.equal(routing.sessionId, newSid, '静默续跑后应向新 sessionId 发 sendToTarget');
      capturedLaunch = { ...capturedLaunch, sentPrompt: payload?.text ?? '' };
      return { ok: true, requestId: 'req-resumed-primary', accepted: true };
    },
    async waitForRequest({ requestId }) {
      assert.equal(requestId, 'req-resumed-primary');
      await new Promise(r => setTimeout(r, 20));
      return { ok: true, state: 'done', outcome: 'success' };
    },
    async readSession() {
      return { ok: true, raw: { entries: [{ id: 'm1', role: 'assistant', kind: 'message', text: '已完成订单分组间距调整' }] } };
    },
  };

  const notifyRes = await notifyChanges({
    projectDir,
    profileDir,
    body: { projectId, itemIds: ['sec_prompt_1'] },
    hostAdapter: adapter,
    connectedAgents: [{ agentId: 'orca-dead', sessionId: deadSid, name: '订单热会话', connectionMode: 'orca-direct', hasMiyooMcp: false }],
    directManager,
    media,
    hasActiveSseClients: () => true,
    onObserverUpdate: ev => streamEvents.push(ev),
  });
  assert.equal(notifyRes.ok, true);
  assert.ok(capturedLaunch, '首笔直发离线应触发 silentResumeOrcaSession');
  assert.equal(capturedLaunch.focus, false);
  assert.equal(capturedLaunch.prompt, undefined, '两步式静默续跑 launchSession 仅建空会话不传 prompt');
  assert.match(capturedLaunch.sentPrompt, /落点小图:~\/\.miyoo\/review-media\//, '唤醒信封应注入脱敏落点小图路径');

  await directManager.waitForIdle();
  const sessDoc = await readAgentSessions({ projectDir, profileDir, projectId });
  assert.equal(getGroupSessionId(sessDoc, 'orders'), newSid);
  assert.ok(streamEvents.some(e => e.status === 'done' && e.agentId === 'orca-resumed' && e.itemId === 'sec_prompt_1' && /订单分组间距/.test(e.text)));
});

test('[安全] P1-2 + P2-2①②④：/api/threads 鉴权与 agentId 过滤、ask-user 异源拒绝、interrupted 编辑放行与 PC 切机型卸旧桥', async t => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'miyoo-p12-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const projectDir = path.join(root, 'proj');
  const descDir = path.join(projectDir, 'canvas');
  const profileDir = path.join(root, 'miyoo-home', 'projects', 'p1');
  await mkdir(descDir, { recursive: true });
  await mkdir(profileDir, { recursive: true });

  const sidA = 'orca_session_id:11111111-aaaa-4aaa-8aaa-111111111111';
  const sidB = 'orca_session_id:22222222-bbbb-4bbb-8bbb-222222222222';
  await saveThreadTurn({ projectDir, profileDir, projectId: 'p1', turn: { turnId: 'turn_a1', sessionId: sidA, agentId: 'agent-a', replyExcerpt: 'A 回复' } });
  await saveThreadTurn({ projectDir, profileDir, projectId: 'p1', turn: { turnId: 'turn_b1', sessionId: sidB, agentId: 'agent-b', replyExcerpt: 'B 回复' } });

  const origin = 'http://miyoo.localhost:47631';
  const rt = {
    verifyPageToken: tok => tok === 'ok-token',
    events: {
      askUser: createAskUserHub(),
      sessionsBridge: { getSessionDoc: () => ({ sessions: { [sidA]: { agentId: 'agent-a' }, [sidB]: { agentId: 'agent-b' } } }) },
      agents: { getRoutingCandidate: () => null },
    },
  };
  t.after(() => rt.events.askUser.close());

  // 缺 PageToken / 异源 Origin 拒绝 403
  const noTok = await handleV14ProjectRoute({ method: 'GET', url: '/api/threads', headers: { 'sec-fetch-site': 'same-origin' } }, '/api/threads', { origin, meta: { projectDir }, rt, profileDir, isPublicReview: false });
  assert.equal(noTok.status, 403);
  assert.equal(noTok.body.code, 'PAGE_TOKEN_INVALID');

  const badOrigin = await handleV14ProjectRoute({ method: 'GET', url: '/api/threads', headers: { origin: 'https://evil.example', 'x-miyoo-page-token': 'ok-token' } }, '/api/threads', { origin, meta: { projectDir }, rt, profileDir, isPublicReview: false });
  assert.equal(badOrigin.status, 403);
  assert.equal(badOrigin.body.code, 'ORIGIN_FORBIDDEN');

  // 按 agentId 精准过滤，不串出其他场景/会话轮次
  const filtered = await handleV14ProjectRoute({ method: 'GET', url: '/api/threads?agentId=agent-a', headers: { 'sec-fetch-site': 'same-origin', 'x-miyoo-page-token': 'ok-token' } }, '/api/threads', { origin, meta: { projectDir }, rt, profileDir, isPublicReview: false });
  assert.equal(filtered.status, 200);
  assert.deepEqual(filtered.body.turns.map(x => x.turnId), ['turn_a1']);

  // P2-2①: POST /api/ask-user 拒绝异源 Origin
  const badAskOrigin = await rt.events.askUser.handleRoute(
    { method: 'POST', headers: { origin: 'https://evil.example' } },
    '/api/ask-user',
    origin,
    { isPublicReview: false, readJsonBody: async () => ({ question: 'q', options: [{ label: 'a' }] }) },
  );
  assert.equal(badAskOrigin.status, 403);
  assert.equal(badAskOrigin.body.code, 'ORIGIN_FORBIDDEN');

  // P2-2②: edits.mjs 允许 x-agent-status: 'interrupted'
  const canvasPath = path.join(descDir, 'canvas.json');
  await writeFile(canvasPath, JSON.stringify({
    schema: SCHEMA_VERSION,
    scenes: [{ id: 'b1', title: '板1', source: { kind: 'placeholder' }, 'x-agent-status': 'building' }],
  }));
  const { etag: canvasEtag } = await read(canvasPath);
  const editRes = await editDocument(
    jsonRequest('PATCH', { scene: 'b1', changes: { 'x-agent-status': 'interrupted' } }, { origin, 'if-match': `"${canvasEtag}"` }),
    { projectDir, profileDir, descDir, name: 'canvas', origin, media: null, skipChangesSync: true },
  );
  assert.equal(editRes.status, 200);
  assert.equal(editRes.body.data.scenes[0]['x-agent-status'], 'interrupted');

  // P2-2④: container.js 运行态从 iOS 切到 PC 桌面机型时清除 clientType 并卸载旧原生桥
  const winListeners = new Map();
  const containerConfig = {
    kind: 'app',
    vars: { clientType: 'ios', version: '1.0' },
    bridge: { global: 'MyAppBridge', legacy: { webkitHandler: 'iosBridge', calls: {} } },
  };
  const winObj = {
    parent: { postMessage() {} },
    origin: 'https://canvas.example',
    location: { origin: 'https://canvas.example', href: 'https://canvas.example/', pathname: '/', search: '', hash: '' },
    history: { state: null, replaceState() {}, pushState() {} },
    addEventListener: (k, fn) => { const a = winListeners.get(k) ?? []; a.push(fn); winListeners.set(k, a); },
  };
  const docObj = {
    documentElement: { hasAttribute: () => false, setAttribute() {}, removeAttribute() {}, style: { setProperty() {}, removeProperty() {}, getPropertyValue: () => '' }, append() {}, scrollWidth: 390, scrollHeight: 844 },
    body: { append() {} },
    head: { append() {} },
    currentScript: { dataset: { miyooCanvasOrigin: 'https://canvas.example', miyooContainer: JSON.stringify(containerConfig), miyooSafeArea: '{"top":44,"right":0,"bottom":34,"left":0}' } },
    querySelector: () => null, querySelectorAll: () => [], addEventListener() {}, createElement: () => ({ attachShadow: () => ({ append() {} }), setAttribute() {}, style: {} }), styleSheets: [],
  };
  runInNewContext(bridgeSource, {
    window: winObj, document: docObj, location: winObj.location, history: winObj.history,
    MutationObserver: class { observe() {} disconnect() {} }, requestAnimationFrame() {}, devicePixelRatio: 1,
    getComputedStyle: () => ({ getPropertyValue: () => '' }), CSS: { supports: () => true },
  });
  assert.ok(winObj.webkit?.messageHandlers?.iosBridge, '初始 iOS App 容器应挂载旧 webkitHandler');
  const sendInit = data => { for (const fn of winListeners.get('message') ?? []) fn({ source: winObj.parent, origin: 'https://canvas.example', data: { channel: 'miyoo-bridge/1', frameId: 'f1', token: 't1', ...data } }); };
  sendInit({ type: 'init' });
  sendInit({ type: 'safeAreaUpdate', isPc: true, safeArea: { top: 0, right: 0, bottom: 0, left: 0 } });
  assert.equal(winObj.webkit?.messageHandlers?.iosBridge, undefined, '切到 PC 桌面机型后应清除 clientType 并卸载旧 iOS 原生桥');
});

test('[业务] P1-5②：嵌套 iframe 执行 RESTORE_ANCHOR_V2 使用 14000ms 长超时', async () => {
  const winListeners = new Map();
  const capturedTimeouts = [];
  const postedToChild = [];
  const origin = 'https://canvas.example';
  const childWin = {
    origin,
    postMessage: msg => postedToChild.push(msg),
  };
  const childDoc = {
    URL: origin + '/child',
    head: { append() {} },
    documentElement: { hasAttribute: name => name === 'data-miyoo-bridge' },
    querySelector: () => null,
  };
  const iframeEl = {
    tagName: 'IFRAME',
    localName: 'iframe',
    id: 'nested-frame',
    classList: [],
    isConnected: true,
    contentWindow: childWin,
    contentDocument: childDoc,
    offsetWidth: 300,
    offsetHeight: 400,
    clientLeft: 0,
    clientTop: 0,
    hasAttribute: () => false,
    getAttribute: () => null,
    closest: () => null,
    addEventListener() {},
    removeEventListener() {},
    scrollIntoView() {},
    getBoundingClientRect: () => ({ left: 0, top: 0, right: 300, bottom: 400, width: 300, height: 400 }),
  };
  const docObj = {
    documentElement: { hasAttribute: () => false, setAttribute() {}, removeAttribute() {}, style: { length: 0, item: () => '', getPropertyValue: () => '' }, append() {}, scrollWidth: 390, scrollHeight: 844 },
    body: { append() {}, children: [iframeEl] },
    head: { append() {} },
    title: '父页',
    currentScript: { dataset: { miyooCanvasOrigin: origin } },
    querySelector: sel => (sel === '#nested-frame' ? iframeEl : null),
    querySelectorAll: sel => (sel === 'iframe' || sel === '#nested-frame' ? [iframeEl] : []),
    addEventListener() {},
    removeEventListener() {},
    createElement: () => ({ attachShadow: () => ({ append() {} }), setAttribute() {}, style: {} }),
    styleSheets: [],
  };
  const winObj = {
    parent: { postMessage() {} },
    origin,
    innerWidth: 390,
    innerHeight: 844,
    scrollX: 0,
    scrollY: 0,
    devicePixelRatio: 1,
    location: { origin, href: origin + '/orders', pathname: '/orders', search: '', hash: '' },
    history: { state: null, replaceState() {}, pushState() {} },
    document: docObj,
    addEventListener: (k, fn) => { const a = winListeners.get(k) ?? []; a.push(fn); winListeners.set(k, a); },
    removeEventListener() {},
  };
  runInNewContext(bridgeSource, {
    window: winObj, document: docObj, location: winObj.location, history: winObj.history,
    crypto: globalThis.crypto, innerWidth: 390, innerHeight: 844, scrollX: 0, scrollY: 0, devicePixelRatio: 1,
    MutationObserver: class { observe() {} disconnect() {} }, ResizeObserver: class { observe() {} disconnect() {} },
    requestAnimationFrame() {}, cancelAnimationFrame() {},
    setTimeout: (fn, ms) => { capturedTimeouts.push(ms); const t = setTimeout(fn, ms); t.unref?.(); return t; },
    clearTimeout, URL, CSS: { escape: s => String(s), supports: () => true },
    getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1', getPropertyValue: () => '' }),
  });

  const emitMsg = async (source, data) => {
    for (const fn of winListeners.get('message') ?? []) {
      await fn({ source, origin, data });
    }
  };
  await emitMsg(winObj.parent, { channel: 'miyoo-bridge/1', type: 'init', frameId: 'p1', token: 'ptok' });
  const initToChild = postedToChild.find(m => m.type === 'init');
  assert.ok(initToChild, '父桥应向同源子帧发送 init');

  // 发起跨 iframe RESTORE_ANCHOR_V2，并在子帧立即回包
  const restorePromise = emitMsg(winObj.parent, {
    channel: 'miyoo-bridge/1',
    type: 'request',
    frameId: 'p1',
    token: 'ptok',
    id: 'req-nested-v2',
    cmd: 'restoreAnchorV2',
    payload: {
      anchor: {
        version: 2,
        topology: { route: '/orders', frames: [{ selector: '#nested-frame', route: '/child' }] },
        element: { selector: '.inner-btn', tag: 'BUTTON', text: '提交' },
      },
    },
  });
  await new Promise(r => setImmediate(r));
  const nestedReq = postedToChild.find(m => m.type === 'request' && m.cmd === 'restoreAnchorV2');
  assert.ok(nestedReq, '应转发 restoreAnchorV2 到嵌套子帧');
  assert.ok(capturedTimeouts.includes(14000), '嵌套子帧 RESTORE_ANCHOR_V2 必须使用 14000ms 长超时');

  await emitMsg(childWin, {
    channel: 'miyoo-bridge/1',
    type: 'response',
    frameId: initToChild.frameId,
    token: initToChild.token,
    id: nestedReq.id,
    ok: true,
    result: { located: true },
  });
  await restorePromise;
});

test('[业务] P1-3② & P1-4②：upsertStyle 持久化 ElementAnchorV2 + point 且 attachAnchorCrop 写回 cropRef', async () => {
  const { applyPromptDraftOperation, extractStyleAnchorFields } = await import('../src/domains/changes/changes-prompt.mjs');
  const styleFields = extractStyleAnchorFields({
    anchor: {
      version: 2,
      topology: { boardId: 'b-home', route: '/home' },
      element: { selector: '#cta', tag: 'button', text: '立即下单', point: { x: 0.42, y: 0.68 } },
    },
  }, { boardId: 'b-home', route: '/home', selector: '#cta', tag: 'button' });

  assert.equal(styleFields.targetType, 'element');
  assert.ok(styleFields.anchorId);
  assert.deepEqual(styleFields.point, { x: 0.42, y: 0.68 });
  assert.equal(styleFields.anchor.version, 2);

  const doc = {
    items: [{
      id: 'prompt:1',
      kind: 'prompt',
      sceneId: 'b-home',
      route: '/home',
      selector: '#cta',
      anchorId: styleFields.anchorId,
      anchor: styleFields.anchor,
      status: 'pending',
    }],
  };
  const updated = applyPromptDraftOperation(doc, {
    op: 'attachAnchorCrop',
    anchorId: styleFields.anchorId,
    cropRef: {
      id: '22222222-2222-4222-8222-222222222222',
      mime: 'image/webp',
      width: 120,
      height: 44,
      bytes: 1024,
      url: '/demo/api/annotations/media?id=22222222-2222-4222-8222-222222222222',
    },
  }, {
    projectId: 'p1',
    canvas: { scenes: [] },
    now: '2026-12-23T12:00:00.000Z',
    reject: (status, code, msg) => { throw Object.assign(new Error(msg), { status, code }); },
    CHANGE_STATUS: { PENDING: 'pending', NOTIFIED: 'notified', ACKED: 'acked' },
    sceneIdPattern: /^[a-zA-Z0-9_-]+$/,
  });
  assert.equal(updated.items[0].anchor.cropRef.id, '22222222-2222-4222-8222-222222222222');
  assert.equal(updated.items[0].anchor.cropRef.url, '/demo/api/annotations/media?id=22222222-2222-4222-8222-222222222222');
});


