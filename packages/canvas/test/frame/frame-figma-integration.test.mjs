import assert from 'node:assert/strict';
import test from 'node:test';
import { BUILTIN_FRAMES_SERVICE_ID } from '@miyoo/schema/board-subdomain';
import { liveSource } from '../../src/board/live-budget.mjs';
import { getSurfaceDriver } from '../../src/board/surface-drivers.mjs';
import { isVisitorLoginBoard } from '../../src/workspace/service-login-model.mjs';
import {
  dispatchReviewKeydown,
  resolvePlatformShortcutGroups,
} from '../../src/review/review-shortcuts.mjs';
import {
  VIEWER_CAPABILITIES,
  createCapabilityGate,
  filterShortcutGroups,
} from '../../src/workspace/capabilities.mjs';
import { extractClipboardPayload } from '../../src/canvas/free-elements-model.mjs';
import { handleFreeElementPasteEvent } from '../../src/canvas/free-element-dom.mjs';
import {
  applyLocalFrameTextEdit,
  buildFrameEditStyleMap,
  buildFrameUndoStylePatch,
  createFrameStylePersistence,
  extractFrameNodeId,
  isLeafTextFrameElement,
  isLocalFrameBoard,
} from '../../src/frame/frame-style-persistence.mjs';
import {
  applyFrameSseEvent,
  clearFrameEtags,
  getFrameEtag,
  patchFrameHtml,
  setFrameEtag,
  shouldReloadForFrameSse,
  syncFrameEtags,
} from '../../src/frame/frame-api-client.mjs';
import { forwardFrameSseEvent, sseTopicHub } from '../../src/canvas/sse-topic-hub.mjs';
import { resolveBoardInteractive } from '../../src/canvas/board-selection.mjs';

function makeKeyEvent(overrides = {}) {
  let prevented = false;
  return {
    key: 'a',
    metaKey: false,
    ctrlKey: false,
    altKey: false,
    shiftKey: false,
    repeat: false,
    isComposing: false,
    defaultPrevented: false,
    target: { closest: () => null },
    preventDefault() { prevented = true; },
    get prevented() { return prevented; },
    ...overrides,
  };
}

function makeClipboard({ html = '', text = '', imageFile = null } = {}) {
  const items = imageFile ? [{ kind: 'file', type: imageFile.type || 'image/png', getAsFile: () => imageFile }] : [];
  const files = imageFile ? [imageFile] : [];
  return {
    items,
    files,
    getData(mime) {
      if (mime === 'text/html') return html;
      if (mime === 'text/plain') return text;
      return '';
    },
  };
}

test('[业务] 快捷键 A 切换新建 Frame 模式：零冲突 Cmd+A 全选、输入框打字与只读能力门控', () => {
  const modes = [];
  const baseActions = {
    active: true,
    mode: 'preview',
    canEditCanvas: true,
    changeMode: next => modes.push(next),
    togglePanels: () => {},
    toggleOverlays: () => {},
    openHelp: () => {},
    dismissExpanded: () => false,
    dismissInspector: () => false,
    restore: () => false,
  };

  // 单键 A 进入 frame 模式
  const enterEvent = makeKeyEvent({ key: 'a' });
  assert.equal(dispatchReviewKeydown(enterEvent, baseActions, () => false, () => false), true);
  assert.equal(enterEvent.prevented, true);
  assert.deepEqual(modes, ['frame']);

  // 已在 frame 模式再按 A 退回 preview
  const exitEvent = makeKeyEvent({ key: 'A' });
  assert.equal(dispatchReviewKeydown(exitEvent, { ...baseActions, mode: 'frame' }, () => false, () => false), true);
  assert.deepEqual(modes, ['frame', 'preview']);

  // Cmd+A / Ctrl+A 全选不拦截
  const cmdA = makeKeyEvent({ key: 'a', metaKey: true });
  const ctrlA = makeKeyEvent({ key: 'a', ctrlKey: true });
  assert.equal(dispatchReviewKeydown(cmdA, baseActions, () => false, () => false), false);
  assert.equal(dispatchReviewKeydown(ctrlA, baseActions, () => false, () => false), false);
  assert.equal(cmdA.prevented, false);

  // Alt+A / Shift+A 不触发
  assert.equal(dispatchReviewKeydown(makeKeyEvent({ key: 'a', altKey: true }), baseActions, () => false, () => false), false);
  assert.equal(dispatchReviewKeydown(makeKeyEvent({ key: 'a', shiftKey: true }), baseActions, () => false, () => false), false);

  // 输入框/可编辑区域内打字不触发
  const inputEvent = makeKeyEvent({
    key: 'a',
    target: { closest: selector => (selector.includes('input') ? {} : null) },
  });
  assert.equal(dispatchReviewKeydown(inputEvent, baseActions, () => false, () => false), false);

  // 只读权限下禁用 A 快捷键且过滤快捷键指南中的「新建 Frame」
  assert.equal(dispatchReviewKeydown(makeKeyEvent({ key: 'a' }), { ...baseActions, canEditCanvas: false }, () => false, () => false), false);
  const localGate = createCapabilityGate({});
  const viewerGate = createCapabilityGate({ serverMode: 'public-review', capabilities: VIEWER_CAPABILITIES });
  assert.equal(localGate.canChangeMode('frame'), true);
  assert.equal(viewerGate.canChangeMode('frame'), false);

  const allLabels = resolvePlatformShortcutGroups(true).flatMap(([, list]) => list.map(item => item.label));
  assert.ok(allLabels.includes('新建画板'));
  const viewerLabels = filterShortcutGroups(resolvePlatformShortcutGroups(true), viewerGate).flatMap(([, list]) => list.map(item => item.label));
  assert.equal(viewerLabels.includes('新建画板'), false);
});

test('[业务] 剪贴板粘贴分流：figmeta HTML、Figma URL、普通文本与 PNG 图片精准路由', async () => {
  const figmetaHtml = '<span data-metadata="<!--(figmeta)eyJmaWxlS2V5IjoiZGVtbyJ9(/figmeta)-->"></span>';
  const pngFile = { type: 'image/png', name: 'shot.png' };

  // Figma 剪贴板即使同时附带 PNG 缩略图也优先识别为 figma-clipboard
  assert.deepEqual(extractClipboardPayload(makeClipboard({ html: figmetaHtml, imageFile: pngFile })), {
    kind: 'figma-clipboard',
    clipboardHtml: figmetaHtml,
  });

  // Figma 设计稿链接走 figma-url
  const figmaUrl = 'https://www.figma.com/design/AbC123xyz/Home?node-id=12-34';
  assert.deepEqual(extractClipboardPayload(makeClipboard({ text: figmaUrl })), {
    kind: 'figma-url',
    url: figmaUrl,
    fileKey: 'AbC123xyz',
    nodeId: '12:34',
    fileKind: 'design',
  });

  // 普通 PNG 截图走 image
  assert.deepEqual(extractClipboardPayload(makeClipboard({ imageFile: pngFile })), {
    kind: 'image',
    file: pngFile,
  });

  // 普通文本走 text
  const plainText = extractClipboardPayload(makeClipboard({ text: '普通自由文本' }));
  assert.equal(plainText?.kind, 'text');
  assert.equal(plainText?.text, '普通自由文本');

  // handleFreeElementPasteEvent 将 Figma 粘贴交给 onFigmaPaste 且不误建自由元素
  const received = [];
  let addElementCalls = 0;
  let prevented = false;
  await handleFreeElementPasteEvent(
    {
      defaultPrevented: false,
      clipboardData: makeClipboard({ text: figmaUrl }),
      target: { closest: () => null },
      preventDefault() { prevented = true; },
    },
    {
      active: true,
      canEditCanvas: true,
      area: { current: { getBoundingClientRect: () => ({ left: 100, top: 50, right: 900, bottom: 650, width: 800, height: 600 }) } },
      adapter: { getCamera: () => ({ x: 10, y: 20, s: 2 }) },
      lastPointer: { current: { x: 300, y: 250 } },
      scene: { id: 'scene-home' },
      history: { pending: false, addElement: () => { addElementCalls += 1; } },
      onFigmaPaste: payload => received.push(payload),
    },
    () => {},
  );
  assert.equal(prevented, true);
  assert.equal(addElementCalls, 0);
  assert.deepEqual(received, [{
    kind: 'figma-url',
    url: figmaUrl,
    clipboardHtml: '',
    pastePoint: { x: 110, y: 120 },
    targetSceneId: 'scene-home',
  }]);
});

test('[业务] frame-style-persistence：nodeId 提取、180ms 防抖合并、撤销传 null 与叶子文本更新', async () => {
  // 1) nodeId 提取优先级与叶子文本判定
  assert.equal(isLocalFrameBoard({ source: { kind: 'frame', frameId: 'frame-1', path: 'frames/frame-1.html' } }), true);
  assert.equal(isLocalFrameBoard({ source: { kind: 'url', service: 'web', path: '/' } }), false);
  assert.equal(extractFrameNodeId({ miyooNodeId: 'n-12', selector: '[data-miyoo-node="n-99"]' }), 'n-12');
  assert.equal(extractFrameNodeId({ selector: '[data-miyoo-node="root"] > [data-miyoo-node="n-hero_1"]' }), 'n-hero_1');
  assert.equal(extractFrameNodeId({ selector: 'div.plain-card' }), null);

  assert.equal(isLeafTextFrameElement({ miyooNodeId: 'n-title', tag: 'p', hasDirectText: true, text: '标题' }), true);
  assert.equal(isLeafTextFrameElement({ miyooNodeId: 'n-box', tag: 'div', hasDirectText: true, childElementCount: 2, text: '容器' }), false);
  assert.equal(isLeafTextFrameElement({ miyooNodeId: 'n-icon', tag: 'svg', isSvg: true, hasDirectText: true }), false);

  // 2) 防抖合并多次快速样式编辑为单次 PATCH /api/frames/:frameId
  const patchCalls = [];
  const savedEvents = [];
  const persistence = createFrameStylePersistence({
    debounceMs: 30,
    patchFn: async (frameId, ops) => {
      patchCalls.push({ frameId, ops });
      return { ok: true };
    },
    onSaved: info => savedEvents.push(info),
  });

  const p1 = persistence.queueStylePatch('frame-home', 'n-1', { backgroundColor: '#111111', fontSize: '14px' }, { boardId: 'board-1' });
  const p2 = persistence.queueStylePatch('frame-home', 'n-1', { fontSize: '18px' }, { boardId: 'board-1' });
  const p3 = persistence.queueStylePatch('frame-home', 'n-2', { color: '#ffffff' }, { boardId: 'board-1' });
  await Promise.all([p1, p2, p3]);

  assert.equal(patchCalls.length, 1, '同一防抖窗口内多次编辑应合并为单次 PATCH');
  assert.equal(patchCalls[0].frameId, 'frame-home');
  assert.deepEqual(patchCalls[0].ops, [
    { nodeId: 'n-1', styles: { 'background-color': '#111111', 'font-size': '18px' } },
    { nodeId: 'n-2', styles: { color: '#ffffff' } },
  ]);
  assert.equal(savedEvents.length, 1);
  assert.equal(savedEvents[0].boardId, 'board-1');

  // 3) 撤销回滚显式传 null 删除覆写属性
  const undoPatch = buildFrameUndoStylePatch(
    { changes: [{ prop: 'backgroundColor', value: '#ff0000' }, { prop: 'fontSize', value: '20px' }] },
    { changes: [{ prop: 'fontSize', value: '16px' }] },
  );
  assert.deepEqual(undoPatch, {
    'background-color': null,
    'font-size': '16px',
  });
  assert.deepEqual(
    buildFrameEditStyleMap({ changes: [{ prop: 'paddingTop', value: '12px' }] }, {}, true),
    { 'padding-top': null },
  );

  // 4) 叶子文本直存落盘 + 可逆撤销命令
  const pushedCommands = [];
  let reloaded = 0;
  let selectionState = {
    boardId: 'board-1',
    element: { selector: '[data-miyoo-node="n-title"]', miyooNodeId: 'n-title', text: '旧标题', hasDirectText: true, tag: 'h1' },
  };
  const res = await applyLocalFrameTextEdit({
    persistence,
    board: { id: 'board-1', source: { kind: 'frame', frameId: 'frame-home', path: 'frames/frame-home.html' } },
    element: selectionState.element,
    bridgeFrame: { reload: () => { reloaded += 1; } },
    nextText: '新标题',
    setSelection: updater => { selectionState = updater(selectionState); },
    historyEngine: { push: cmd => pushedCommands.push(cmd) },
    sceneScopeId: 'scene-1',
  });
  assert.equal(res.ok, true);
  assert.equal(selectionState.element.text, '新标题');
  assert.equal(reloaded, 1);
  assert.equal(patchCalls.length, 2);
  assert.deepEqual(patchCalls[1].ops, [{ nodeId: 'n-title', text: '新标题' }]);
  assert.equal(pushedCommands.length, 1);

  await pushedCommands[0].undo();
  assert.equal(selectionState.element.text, '旧标题');
  assert.deepEqual(patchCalls[2].ops, [{ nodeId: 'n-title', text: '旧标题' }]);
  persistence.dispose();
});

test('[业务] source.kind === "frame" 在画板表面驱动、代理源与登录动作上正确识别', () => {
  const frameBoard = {
    id: 'board-frame-1',
    title: 'Frame 1',
    source: {
      kind: 'frame',
      frameId: 'frame-home',
      path: 'frames/frame-home.html',
      origin: 'manual',
    },
  };

  // 表面驱动归入 web（走 iframe 渲染，不退化为 placeholder）
  const driver = getSurfaceDriver(frameBoard.source.kind);
  assert.equal(driver.kind, 'web');
  assert.equal(driver.usesIframe, true);
  assert.equal(driver.renderMode, 'live');

  // liveSource 路由到内置 miyoo-frames 代理子域并开启 bridgeOrigin
  const services = new Map([
    [BUILTIN_FRAMES_SERVICE_ID, {
      id: BUILTIN_FRAMES_SERVICE_ID,
      proxy: true,
      proxyOrigin: 'http://miyoo-frames.demo.miyoo.localhost:47631',
      origin: 'http://miyoo-frames.demo.miyoo.localhost:47631',
    }],
  ]);
  const resolved = liveSource(frameBoard, services);
  assert.deepEqual(resolved, {
    url: 'http://miyoo-frames.demo.miyoo.localhost:47631/frames/frame-home.html',
    bridgeOrigin: 'http://miyoo-frames.demo.miyoo.localhost:47631',
  });

  // 不触发外部业务服务登录按钮
  assert.equal(isVisitorLoginBoard(frameBoard, undefined), false);

  // frame 模式下禁用画板内容交互（保证画布自由拖拽拉框）
  assert.equal(resolveBoardInteractive({ active: true, liveSurface: true, singlePressed: true, mode: 'frame' }), false);
  assert.equal(resolveBoardInteractive({ active: true, liveSurface: true, singlePressed: true, mode: 'preview' }), true);
});

test('[并发] Frame ETag 缓存、If-Match 校验、409 冲突刷新与 frame SSE 广播订阅闭环', async () => {
  clearFrameEtags();
  syncFrameEtags({ 'frame-cas': 'W/"1-aaa"' });
  assert.equal(getFrameEtag('frame-cas'), 'W/"1-aaa"');

  // 1) patchFrameHtml 自动携带 If-Match 并在 200 后刷新缓存 ETag
  const capturedHeaders = [];
  const resOk = await patchFrameHtml('frame-cas', [{ nodeId: 'root', styles: { color: '#111' } }], {
    fetchImpl: async (_url, init) => {
      capturedHeaders.push(init.headers);
      return new Response(JSON.stringify({ ok: true, frameId: 'frame-cas', etag: 'W/"2-bbb"' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    },
  });
  assert.equal(resOk.etag, 'W/"2-bbb"');
  assert.equal(capturedHeaders[0]['If-Match'], 'W/"1-aaa"');
  assert.equal(getFrameEtag('frame-cas'), 'W/"2-bbb"');

  // 2) 本端刚保存的 frame_patch SSE 回声不触发冗余 reload；远端新 etag 触发 reload 并更新缓存
  const receivedSse = [];
  const reloadFlags = [];
  const unsub = sseTopicHub.subscribe('frame', ev => {
    receivedSse.push(ev);
    reloadFlags.push(shouldReloadForFrameSse(ev));
  });
  try {
    forwardFrameSseEvent({ data: JSON.stringify({ frameId: 'frame-cas', etag: 'W/"2-bbb"', op: 'frame_patch', action: 'updated' }) });
    forwardFrameSseEvent({ data: JSON.stringify({ frameId: 'frame-cas', etag: 'W/"3-ccc"', op: 'frame_patch', action: 'updated' }) });
  } finally {
    unsub();
  }
  assert.equal(receivedSse.length, 2);
  assert.deepEqual(reloadFlags, [false, true]);
  assert.equal(getFrameEtag('frame-cas'), 'W/"3-ccc"');

  // 3) 409 冲突不静默吞错：刷新缓存为服务端最新 ETag、触发 onConflict 与文本编辑重载
  setFrameEtag('frame-cas', 'W/"old-stale"');
  const conflicts = [];
  const persistence = createFrameStylePersistence({
    debounceMs: 0,
    patchFn: async (_id, _ops, opts) => {
      assert.equal(opts?.expectedEtag, 'W/"old-stale"');
      const err = Object.assign(new Error('Frame HTML 已被外部修改'), {
        status: 409,
        code: 'FRAME_ETAG_CONFLICT',
        payload: { etag: 'W/"4-latest"' },
      });
      throw err;
    },
    onConflict: (err, info) => conflicts.push({ err, info }),
  });

  let reloaded = 0;
  let notice = '';
  const textOutcome = await applyLocalFrameTextEdit({
    persistence,
    board: { id: 'b-cas', source: { kind: 'frame', frameId: 'frame-cas', path: 'frames/frame-cas.html' } },
    element: { selector: '[data-miyoo-node="n-1"]', miyooNodeId: 'n-1', text: '旧文案', hasDirectText: true, tag: 'p' },
    bridgeFrame: { reload: () => { reloaded += 1; } },
    nextText: '新文案',
    setNotice: msg => { notice = msg; },
  });
  assert.equal(textOutcome.ok, false);
  assert.equal(textOutcome.conflict, true);
  assert.equal(conflicts.length, 1);
  assert.equal(conflicts[0].info.currentEtag, 'W/"4-latest"');
  assert.equal(getFrameEtag('frame-cas'), 'W/"4-latest"');
  assert.equal(reloaded, 1);
  assert.match(notice, /外部修改/);

  // 4) deleted SSE 清理缓存
  const delMeta = applyFrameSseEvent({ frameId: 'frame-cas', deleted: true, action: 'deleted' });
  assert.equal(delMeta?.shouldReload, true);
  assert.equal(getFrameEtag('frame-cas'), null);
  persistence.dispose();
  clearFrameEtags();
});
