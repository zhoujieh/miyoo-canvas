import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  AUTHOR_PROFILE_KEY,
  LEGACY_AUTHOR_KEY,
  REVIEWER_DEFAULT_NICKNAMES,
  confirmReviewerEntry,
  derivePublicReviewerDefaults,
  hasConfirmedReviewerEntry,
  loadAuthorProfile,
  shouldShowReviewerEntry,
} from '../../src/review/review-author.mjs';
import { isPresetPortraitId } from '../../src/review/review-portraits.mjs';
import { loadBundledModule } from '../helpers/esbuild-test-helper.mjs';

function makeMemoryStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    getItem: key => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => { map.set(key, String(value)); },
    removeItem: key => { map.delete(key); },
  };
}

test('[鉴权] 公网昵称词库包含 24–32 个无数字编号的设计感中文昵称且不含默认「我」', () => {
  assert.ok(REVIEWER_DEFAULT_NICKNAMES.length >= 24 && REVIEWER_DEFAULT_NICKNAMES.length <= 32);
  assert.equal(new Set(REVIEWER_DEFAULT_NICKNAMES).size, REVIEWER_DEFAULT_NICKNAMES.length);
  for (const name of REVIEWER_DEFAULT_NICKNAMES) {
    assert.ok(name.length >= 2 && !/\d/.test(name), `昵称不应含数字编号：${name}`);
    assert.notEqual(name, '我');
  }
});

test('[鉴权] derivePublicReviewerDefaults 按 viewerAuthorId 确定性分配昵称与预设头像', () => {
  const firstA = derivePublicReviewerDefaults('rev-alpha');
  const secondA = derivePublicReviewerDefaults('rev-alpha');
  assert.deepEqual(firstA, secondA);
  assert.ok(REVIEWER_DEFAULT_NICKNAMES.includes(firstA.name));
  assert.equal(firstA.avatar.kind, 'preset');
  assert.equal(isPresetPortraitId(firstA.avatar.id), true);

  const distinctNames = new Set();
  const distinctAvatars = new Set();
  for (let i = 0; i < 40; i += 1) {
    const picked = derivePublicReviewerDefaults(`visitor-seed-${i}`);
    distinctNames.add(picked.name);
    distinctAvatars.add(picked.avatar.id);
  }
  assert.ok(distinctNames.size >= 10, '不同 viewerAuthorId 应分散命中多个昵称');
  assert.ok(distinctAvatars.size >= 4, '不同 viewerAuthorId 应分散命中多款预设头像');

  const fallback = derivePublicReviewerDefaults('');
  assert.ok(REVIEWER_DEFAULT_NICKNAMES.includes(fallback.name));
  assert.equal(isPresetPortraitId(fallback.avatar.id), true);
});

test('[鉴权] loadAuthorProfile 在公网评论态启用默认昵称与头像且不影响本机模式「我」', () => {
  const empty = makeMemoryStorage();
  const localProfile = loadAuthorProfile(empty);
  assert.equal(localProfile.name, '我');

  const defaults = derivePublicReviewerDefaults('rev-1001');
  const publicProfile = loadAuthorProfile(empty, { defaultName: defaults.name, defaultAvatar: defaults.avatar });
  assert.equal(publicProfile.name, defaults.name);
  assert.notEqual(publicProfile.name, '我');
  assert.deepEqual(publicProfile.avatar, defaults.avatar);

  // 旧存储里若只有默认「我」，公网模式应自动切到分配的产品化昵称
  const legacyMe = makeMemoryStorage({
    [LEGACY_AUTHOR_KEY]: '我',
    [AUTHOR_PROFILE_KEY]: JSON.stringify({ version: 1, name: '我', avatar: { kind: 'preset', id: 'miyoo-1' } }),
  });
  const upgraded = loadAuthorProfile(legacyMe, { defaultName: defaults.name, defaultAvatar: defaults.avatar });
  assert.equal(upgraded.name, defaults.name);

  // 用户自定义过的昵称必须保留
  const custom = makeMemoryStorage({
    [AUTHOR_PROFILE_KEY]: JSON.stringify({ version: 1, name: '阿杰', avatar: { kind: 'preset', id: 'miyoo-3' } }),
  });
  const kept = loadAuthorProfile(custom, { defaultName: defaults.name, defaultAvatar: defaults.avatar });
  assert.equal(kept.name, '阿杰');
  assert.deepEqual(kept.avatar, { kind: 'preset', id: 'miyoo-3' });
});

test('[鉴权] confirmReviewerEntry 按项目 scope 独立记录且 shouldShowReviewerEntry 规则精确', async () => {
  const storage = makeMemoryStorage();

  assert.equal(hasConfirmedReviewerEntry(storage, 'scope-a'), false);
  confirmReviewerEntry(storage, 'scope-a');
  assert.equal(hasConfirmedReviewerEntry(storage, 'scope-a'), true);
  assert.equal(hasConfirmedReviewerEntry(storage, 'scope-b'), false);

  // 本机模式永不弹入场卡
  assert.equal(shouldShowReviewerEntry({ serverMode: 'local', canWriteAnnotation: true, confirmed: false }), false);
  // 纯只读公网链接不弹入场卡
  assert.equal(shouldShowReviewerEntry({ serverMode: 'public-review', canWriteAnnotation: false, confirmed: false }), false);
  // 可评论公网链接首次弹，确认后不再弹
  assert.equal(shouldShowReviewerEntry({ serverMode: 'public-review', canWriteAnnotation: true, confirmed: false }), true);
  assert.equal(shouldShowReviewerEntry({ serverMode: 'public-review', canWriteAnnotation: true, confirmed: true }), false);
});

test('[鉴权] PublicAuthGate 复用组件库原语渲染密码口令表单与错误提示', async () => {
  const { PublicAuthGate } = await loadBundledModule('src/workspace/public-review-gates.jsx');
  const html = renderToStaticMarkup(React.createElement(PublicAuthGate, {
    onSubmit: () => {},
    error: '口令无效，请重试',
    pending: false,
  }));
  assert.match(html, /data-testid="public-auth-gate"/);
  assert.match(html, /type="password"/);
  assert.match(html, /进入评审/);
  assert.match(html, /口令无效，请重试/);
});

test('[鉴权] PublicReviewerEntryDialog 预填产品化昵称与头像且提供「进入画布」按钮', async () => {
  const { PublicReviewerEntryDialog } = await loadBundledModule('src/workspace/public-review-gates.jsx');
  const defaults = derivePublicReviewerDefaults('rev-design-lead');
  const html = renderToStaticMarkup(React.createElement(PublicReviewerEntryDialog, {
    isOpen: true,
    profile: { version: 1, name: defaults.name, avatar: defaults.avatar },
    defaultName: defaults.name,
    onChangeName: () => {},
    onSelectPreset: () => {},
    onEnter: () => {},
  }));
  assert.match(html, /欢迎参与评审/);
  assert.match(html, new RegExp(defaults.name));
  assert.match(html, /data-testid="public-reviewer-enter"/);
  assert.match(html, /进入画布/);
  assert.match(html, /data-testid="review-author-popover"/);
  assert.doesNotMatch(html, /placeholder="我"/);
});

test('[鉴权] submitPublicAuthGate 仅在口令验证成功时触发 onAuthenticated 刷新回调', async () => {
  const { submitPublicAuthGate, defaultReloadPage } = await loadBundledModule('src/workspace/public-review-gates.jsx');

  let reloaded = 0;
  const failResult = await submitPublicAuthGate({
    token: 'wrong-token',
    onSubmit: async () => ({ ok: false, message: '口令无效' }),
    onAuthenticated: () => { reloaded += 1; },
  });
  assert.deepEqual(failResult, { ok: false, message: '口令无效' });
  assert.equal(reloaded, 0, '验证失败时不得触发整页刷新');

  const okResult = await submitPublicAuthGate({
    token: 'valid-token',
    onSubmit: async () => ({ ok: true }),
    onAuthenticated: () => { reloaded += 1; },
  });
  assert.deepEqual(okResult, { ok: true });
  assert.equal(reloaded, 1, '验证成功后必须触发整页刷新以获取 miyoo-page-token 与完整 frame-src CSP');

  // defaultReloadPage 在存在 window.location.reload 时调用之
  const prevWindow = globalThis.window;
  let winReloads = 0;
  globalThis.window = { location: { reload: () => { winReloads += 1; } } };
  try {
    defaultReloadPage();
    assert.equal(winReloads, 1);
  } finally {
    if (prevWindow === undefined) delete globalThis.window;
    else globalThis.window = prevWindow;
  }
});

test('[鉴权] submitAttachments 上传 MP4 携带 X-Miyoo-Page-Token，prepareAttachment 同步校验可配置单文件上限', async t => {
  const { prepareAttachment, submitAttachments, DEFAULT_MAX_VIDEO_BYTES } = await loadBundledModule('src/review/review-attachments.jsx');
  const { useCanvasData } = await loadBundledModule('src/canvas/canvas-data.jsx', { shimReactDom: true, jsx: 'automatic' });
  const { mountHook } = await import('../helpers/react-hook-harness.mjs');

  // 1) canvas-data.jsx sendPatch 经 requestJsonResponse(..., { withPageToken: true }) 注入 X-Miyoo-Page-Token
  const savedDoc = globalThis.document;
  const savedLoc = globalThis.location;
  const savedFetch = globalThis.fetch;
  const patchRequests = [];
  const fakeDoc = {
    querySelector: sel => (sel === 'meta[name="miyoo-page-token"]'
      ? { getAttribute: attr => (attr === 'content' ? 'pub-page-token-xyz' : null) }
      : null),
  };
  globalThis.document = fakeDoc;
  globalThis.location = { pathname: '/demo/', origin: 'http://127.0.0.1:0', href: 'http://127.0.0.1:0/demo/' };
  globalThis.fetch = async (url, init) => {
    const target = String(url);
    if (init?.method === 'PATCH') {
      patchRequests.push({ url: target, init });
      return { ok: true, status: 200, json: async () => ({ etag: 'e2', data: {} }) };
    }
    return {
      ok: true,
      status: 200,
      json: async () => ({ runtime: { mode: 'local' }, etags: { annotations: 'e1' }, annotations: {} }),
    };
  };
  t.after(() => {
    globalThis.document = savedDoc;
    globalThis.location = savedLoc;
    globalThis.fetch = savedFetch;
  });

  const canvasHook = mountHook(useCanvasData);
  await canvasHook.result.refresh();
  await canvasHook.result.patchDocument('annotations', { note: 'ok' }, 'e1');
  canvasHook.unmount();
  assert.equal(patchRequests.length, 1);
  assert.equal(patchRequests[0].init.headers['X-Miyoo-Page-Token'], 'pub-page-token-xyz');

  // 2) submitAttachments 从 meta[name="miyoo-page-token"] 读取并随 POST /api/annotations/media 携带请求头
  const calls = [];
  const fakeFetch = async (url, init) => {
    calls.push({ url, init });
    return { ok: true, text: async () => '{"ok":true}' };
  };
  const fakeFile = new Blob(['mp4'], { type: 'video/mp4' });
  const uploaded = await submitAttachments(
    [{ id: '11111111-1111-4111-8111-111111111111', kind: 'video', name: 'clip.mp4', mime: 'video/mp4', file: fakeFile }],
    { fetchImpl: fakeFetch, doc: fakeDoc },
  );
  assert.equal(uploaded.length, 1);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].init.method, 'POST');
  assert.equal(calls[0].init.headers['Content-Type'], 'video/mp4');
  assert.equal(calls[0].init.headers['X-Miyoo-Page-Token'], 'pub-page-token-xyz');

  // 3) prepareAttachment 默认 25 MiB（本机零回归），公网透传 50 MiB 或自定义上限时按配置校验并给出明确中文提示
  assert.equal(DEFAULT_MAX_VIDEO_BYTES, 25 * 1024 * 1024);
  const thirtyMibVideo = { name: 'big.mp4', type: 'video/mp4', size: 30 * 1024 * 1024 };
  await assert.rejects(
    () => prepareAttachment(thirtyMibVideo),
    /MP4 视频须小于或等于 25 MiB/,
  );
  const okPublic50 = await prepareAttachment(thirtyMibVideo, { maxVideoBytes: 50 * 1024 * 1024 });
  assert.equal(okPublic50.kind, 'video');
  const sixtyMibVideo = { name: 'huge.mp4', type: 'video/mp4', size: 60 * 1024 * 1024 };
  await assert.rejects(
    () => prepareAttachment(sixtyMibVideo, { maxVideoBytes: 50 * 1024 * 1024 }),
    /MP4 视频须小于或等于 50 MiB/,
  );
});
