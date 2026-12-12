import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { SCHEMA_VERSION } from '@miyoo/schema';
import { createOrcaHostAdapter } from '../host-wakeup.mjs';
import { projectIdFor } from '../project-location.mjs';
import { start } from '../server.mjs';

async function setupIsolatedProject(t, { profileOverrides, annotations } = {}) {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'miyoo-changes-srv-')));
  const projectDir = path.join(root, 'repo');
  const descDir = path.join(projectDir, 'canvas');
  const miyooHome = path.join(root, 'miyoo-home');
  const projectId = projectIdFor(projectDir);
  const profileDir = path.join(miyooHome, 'projects', projectId);

  await mkdir(descDir, { recursive: true });
  await mkdir(profileDir, { recursive: true });

  await writeFile(path.join(descDir, 'canvas.json'), JSON.stringify({
    schema: SCHEMA_VERSION,
    title: '测试修改单项目',
    scenes: [
      {
        id: 'home',
        title: '首页',
        source: { kind: 'url', service: 'shop-web', path: '/' },
      },
      {
        id: 'cart',
        title: '购物车',
        source: { kind: 'url', service: 'cart-web', path: '/cart' },
      },
    ],
  }, null, 2));

  if (annotations) {
    await writeFile(path.join(descDir, 'annotations.json'), JSON.stringify({
      schema: SCHEMA_VERSION,
      items: annotations,
    }, null, 2));
  }

  if (profileOverrides !== null) {
    await writeFile(path.join(profileDir, 'profile.json'), JSON.stringify({
      schema: SCHEMA_VERSION,
      id: projectId,
      name: '测试商城',
      services: [
        { id: 'shop-web', origin: 'http://127.0.0.1:4173' },
        { id: 'cart-web', origin: 'http://127.0.0.1:4174' },
      ],
      'x-agent-bindings': {
        defaultAgent: {
          agentId: 'agent-shop',
          label: '商城前端 Agent',
          host: 'orca',
          sessionId: 'orca_session_id:11111111-2222-4333-8444-555555555555',
        },
        services: {
          'cart-web': {
            agentId: 'agent-cart',
            label: '购物车 Agent',
            host: 'orca',
            sessionId: 'orca_session_id:aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
          },
        },
      },
      ...profileOverrides,
    }, null, 2));
  }

  t.after(() => rm(root, { recursive: true, force: true }));
  return { root, projectDir, descDir, miyooHome, profileDir, projectId };
}

function httpJson(origin, pathname, { method = 'GET', headers = {}, body, originHeader = origin, hostHeader } = {}) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(origin);
    const reqHeaders = {
      Host: hostHeader ?? parsed.host,
      ...(originHeader !== null && method !== 'GET' ? { Origin: originHeader } : {}),
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...headers,
    };
    const req = http.request({
      host: '127.0.0.1',
      port: Number(parsed.port),
      path: pathname,
      method,
      headers: reqHeaders,
    }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch { /* 非 JSON */ }
        resolve({ status: res.statusCode, json, text });
      });
    });
    req.on('error', reject);
    req.end(body !== undefined ? JSON.stringify(body) : undefined);
  });
}

function trackApp(t, initialApp) {
  let current = initialApp;
  t.after(async () => {
    if (current) {
      current.server.closeAllConnections();
      await current.close();
      current = null;
    }
  });
  return {
    get: () => current,
    async replace(nextApp) {
      if (current) {
        current.server.closeAllConnections();
        await current.close();
      }
      current = nextApp;
      return current;
    },
  };
}

test('样式草稿合并、ETag 并发冲突、不维护第二份可编辑评论、旧 resolved 不推断 verified 及服务重启恢复', async t => {
  const env = await setupIsolatedProject(t, {
    annotations: [
      {
        id: 'note-open',
        scene: 'home',
        point: { x: 0.4, y: 0.5 },
        text: '主按钮字号偏小',
        author: 'PM',
        createdAt: '2026-12-11T08:00:00.000Z',
        status: 'open',
        'x-attachments': [{ id: 'att-1', kind: 'image', name: 'btn.png', mime: 'image/png', size: 120 }],
        'x-replies': [{ id: 'r1', author: 'Designer', text: '改成 16px', createdAt: '2026-12-11T08:05:00.000Z' }],
      },
      {
        id: 'note-legacy',
        scene: 'home',
        point: { x: 0.2, y: 0.2 },
        text: '历史问题',
        author: 'PM',
        createdAt: '2026-12-10T08:00:00.000Z',
        status: 'resolved',
      },
    ],
  });

  const holder = trackApp(t, await start({ project: env.projectDir, profile: env.profileDir, port: 0 }));
  let app = holder.get();

  const crossSite = await httpJson(app.origin, '/api/changes', { headers: { 'Sec-Fetch-Site': 'cross-site' } });
  assert.equal(crossSite.status, 403);

  const initial = await httpJson(app.origin, '/api/changes');
  assert.equal(initial.status, 200);
  assert.equal(initial.json.etag, null);
  assert.equal(initial.json.summary.total, 1);
  assert.equal(initial.json.summary.legacy, 1);

  const legacyItem = initial.json.data.items.find(i => i.id === 'comment:note-legacy');
  assert.equal(legacyItem.legacyResolved, true);
  assert.notEqual(legacyItem.status, 'verified');

  const openComment = initial.json.data.items.find(i => i.id === 'comment:note-open');
  assert.equal(openComment.text, '主按钮字号偏小');
  assert.equal(openComment.attachments.length, 1);
  assert.equal(openComment.replies.length, 1);

  const noOrigin = await httpJson(app.origin, '/api/changes', {
    method: 'PATCH',
    originHeader: 'http://evil.example',
    headers: { 'If-Match': '"missing"' },
    body: { op: 'select', selectedItemId: null },
  });
  assert.equal(noOrigin.status, 403);

  const noIfMatch = await httpJson(app.origin, '/api/changes', {
    method: 'PATCH',
    body: { op: 'select', selectedItemId: null },
  });
  assert.equal(noIfMatch.status, 428);

  const forgeStatus = await httpJson(app.origin, '/api/changes', {
    method: 'PATCH',
    headers: { 'If-Match': '"missing"' },
    body: { op: 'select', selectedItemId: null, status: 'verified' },
  });
  assert.equal(forgeStatus.status, 403);

  const addStyle1 = await httpJson(app.origin, '/api/changes', {
    method: 'PATCH',
    headers: { 'If-Match': '"missing"' },
    body: {
      op: 'upsertStyle',
      sceneId: 'home',
      selector: '.primary-btn',
      changes: [{ prop: 'backgroundColor', label: '背景色', before: '#111111', after: '#2563eb' }],
      note: '更醒目',
    },
  });
  assert.equal(addStyle1.status, 200);
  const etag1 = addStyle1.json.etag;

  const staleWrite = await httpJson(app.origin, '/api/changes', {
    method: 'PATCH',
    headers: { 'If-Match': '"missing"' },
    body: { op: 'select', selectedItemId: null },
  });
  assert.equal(staleWrite.status, 409);
  assert.equal(staleWrite.json.code, 'ETAG_CONFLICT');
  assert.equal(staleWrite.json.etag, etag1);

  const addStyle2 = await httpJson(app.origin, '/api/changes', {
    method: 'PATCH',
    headers: { 'If-Match': `"${etag1}"` },
    body: {
      op: 'upsertStyle',
      sceneId: 'home',
      selector: '.primary-btn',
      changes: [{ prop: 'backgroundColor', before: '#2563eb', after: '#1d4ed8' }],
    },
  });
  assert.equal(addStyle2.status, 200);
  const styleItem = addStyle2.json.data.items.find(i => i.id === 'style:home::.primary-btn::backgroundColor');
  assert.equal(styleItem.before, '#111111');
  assert.equal(styleItem.after, '#1d4ed8');
  assert.equal(styleItem.revision, 2);

  // changes.json 持久化文件内不保留第二份可编辑评论文本/回复副本
  const persisted = JSON.parse(await readFile(path.join(env.descDir, 'changes.json'), 'utf8'));
  const persistedComment = persisted.items.find(i => i.id === 'comment:note-open');
  assert.equal(persistedComment.text, undefined);
  assert.equal(persistedComment.replies, undefined);
  assert.equal(persistedComment.annotationId, 'note-open');

  // 重启服务并验证持久化完整恢复
  app = await holder.replace(await start({ project: env.projectDir, profile: env.profileDir, port: 0 }));

  const afterRestart = await httpJson(app.origin, '/api/changes');
  assert.equal(afterRestart.status, 200);
  const restoredStyle = afterRestart.json.data.items.find(i => i.id === 'style:home::.primary-btn::backgroundColor');
  assert.equal(restoredStyle.before, '#111111');
  assert.equal(restoredStyle.after, '#1d4ed8');
  assert.equal(restoredStyle.revision, 2);
  const restoredComment = afterRestart.json.data.items.find(i => i.id === 'comment:note-open');
  assert.equal(restoredComment.text, '主按钮字号偏小');
  assert.equal(restoredComment.replies.length, 1);
});

test('安全边界：画布禁止传命令/URL/会话ID，代理子域禁止访问，未绑定/歧义/离线/终端拒绝派发', async t => {
  const env = await setupIsolatedProject(t, {
    annotations: [
      { id: 'c1', scene: 'home', point: { x: 0.5, y: 0.5 }, text: '首页调整', status: 'open' },
      { id: 'c2', scene: 'cart', point: { x: 0.5, y: 0.5 }, text: '购物车调整', status: 'open' },
    ],
  });

  const holder = trackApp(t, await start({ project: env.projectDir, profile: env.profileDir, port: 0 }));
  const app = holder.get();

  const proxyReq = await httpJson(app.origin, '/api/changes', {
    hostHeader: `shop-web--${env.projectId}.miyoo.localhost:${app.port}`,
  });
  assert.equal(proxyReq.status, 421);

  for (const forbidden of [
    { command: 'rm -rf /' },
    { sessionId: 'orca_session_id:99999999-9999-4999-8999-999999999999' },
    { url: 'http://127.0.0.1:9999/hook' },
    { credentials: 'secret' },
  ]) {
    const res = await httpJson(app.origin, '/api/changes/notify', {
      method: 'POST',
      body: forbidden,
    });
    assert.equal(res.status, 403);
    assert.equal(res.json.code, 'CANVAS_TARGET_FORBIDDEN');
  }

  const mixed = await httpJson(app.origin, '/api/changes/notify', {
    method: 'POST',
    body: {},
  });
  assert.equal(mixed.status, 422);
  assert.equal(mixed.json.reason, 'ambiguous');

  for (const [label, binding, expectedReason] of [
    ['offline', { agentId: 'a1', host: 'orca', sessionId: 'orca_session_id:11111111-2222-4333-8444-555555555555', online: false }, 'offline'],
    ['terminal', { agentId: 'a1', host: 'orca', kind: 'terminal', sessionId: 'orca_session_id:11111111-2222-4333-8444-555555555555' }, 'terminal_unsupported'],
    ['channel_none', { agentId: 'a1', host: 'none' }, 'channel_unavailable'],
  ]) {
    await writeFile(path.join(env.profileDir, 'profile.json'), JSON.stringify({
      schema: SCHEMA_VERSION,
      id: env.projectId,
      'x-agent-bindings': { defaultAgent: binding },
    }));
    const res = await httpJson(app.origin, '/api/changes/notify', {
      method: 'POST',
      body: { sceneIds: ['home'] },
    });
    assert.equal(res.status, 422, label);
    assert.equal(res.json.reason, expectedReason, label);
    assert.equal(res.json.deliveryState, 'failed_not_sent', label);
  }
});

test('Orca 宿主唤醒适配器：首次不传 --retry-request，仅保存真实 requestId 后可按同目标同内容重放；超时/缺回执进入未确认保护', async t => {
  const env = await setupIsolatedProject(t, {
    annotations: [
      { id: 'c1', scene: 'home', point: { x: 0.5, y: 0.5 }, text: '把标题改为左对齐', status: 'open' },
    ],
  });

  const calls = [];
  let mode = 'timeout';
  const execFileImpl = async (bin, args) => {
    calls.push({ bin, args: [...args] });
    if (args[1] === 'show') {
      return { stdout: JSON.stringify({ kind: 'chat', open: true }), stderr: '' };
    }
    if (args[1] === 'send') {
      if (mode === 'timeout') {
        const err = new Error('Timed out');
        err.code = 'ETIMEDOUT';
        err.killed = true;
        throw err;
      }
      if (mode === 'ok') {
        return { stdout: JSON.stringify({ accepted: true, requestId: 'orca-req-9001' }), stderr: '' };
      }
    }
    throw new Error('unexpected call');
  };

  const hostAdapter = createOrcaHostAdapter({ execFileImpl });
  const holder = trackApp(t, await start({ project: env.projectDir, profile: env.profileDir, port: 0, hostAdapter }));
  const app = holder.get();

  const resTimeout = await httpJson(app.origin, '/api/changes/notify', {
    method: 'POST',
    body: { serviceId: 'shop-web' },
  });
  assert.equal(resTimeout.status, 202);
  assert.equal(resTimeout.json.deliveryState, 'notified_unconfirmed');
  const sendCall1 = calls.find(c => c.args[1] === 'send');
  assert.ok(sendCall1);
  assert.ok(!sendCall1.args.includes('--retry-request'), '首次发送不得传 --retry-request');
  assert.ok(sendCall1.args[3].includes(resTimeout.json.batchId));
  assert.ok(!sendCall1.args[3].includes('把标题改为左对齐'));

  const dupNotify = await httpJson(app.origin, '/api/changes/notify', { method: 'POST', body: { serviceId: 'shop-web' } });
  assert.equal(dupNotify.status, 409);
  assert.equal(dupNotify.json.code, 'UNCONFIRMED_BATCH_PENDING');

  const blindRetry = await httpJson(app.origin, '/api/changes/retry', {
    method: 'POST',
    body: { batchId: resTimeout.json.batchId },
  });
  assert.equal(blindRetry.status, 409);
  assert.equal(blindRetry.json.reason, 'receipt_missing');
  assert.equal(calls.filter(c => c.args[1] === 'send').length, 1, '缺失 requestId 时绝不能发出第二条消息');

  const deliveriesPath = path.join(env.profileDir, 'change-deliveries.json');
  const savedDeliveries = JSON.parse(await readFile(deliveriesPath, 'utf8'));
  savedDeliveries.deliveries[resTimeout.json.batchId].requestId = 'orca-req-saved-777';
  await writeFile(deliveriesPath, JSON.stringify(savedDeliveries, null, 2));

  mode = 'ok';
  const replay = await httpJson(app.origin, '/api/changes/retry', {
    method: 'POST',
    body: { batchId: resTimeout.json.batchId },
  });
  assert.equal(replay.status, 200);
  assert.equal(replay.json.deliveryState, 'notified');
  const replayCall = calls.filter(c => c.args[1] === 'send').at(-1);
  const retryIdx = replayCall.args.indexOf('--retry-request');
  assert.ok(retryIdx > 0);
  assert.equal(replayCall.args[retryIdx + 1], 'orca-req-saved-777');

  const repoChangesRaw = await readFile(path.join(env.descDir, 'changes.json'), 'utf8');
  assert.ok(!repoChangesRaw.includes('orca_session_id:'));
  assert.ok(!repoChangesRaw.includes('orca-req-saved-777'));
});
