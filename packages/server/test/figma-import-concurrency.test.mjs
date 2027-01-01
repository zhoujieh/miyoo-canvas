// @ts-check
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { read as readSchemaDoc, SCHEMA_VERSION } from '@miyoo/schema';
import { readServerLock } from '../src/domains/kernel/control.mjs';
import { createDomainServiceContainer, defineDomain } from '../src/domains/service-container.mjs';
import { buildCanvasAndLayoutPatch, defaultCommitProjectDocs } from '../src/domains/surfaces/figma/figma-import-commit.mjs';
import { createFigmaImportManager } from '../src/domains/surfaces/figma/figma-import-service.mjs';
import { saveFigmaToken } from '../src/domains/surfaces/figma/figma-token-store.mjs';
import { start } from '../src/server.mjs';
import { closeAllLedgers, listOpLog } from '../src/domains/storage/sqlite-ledger.mjs';
import { fetchPageToken } from './helpers/fetch-page-token.mjs';

/**
 * @param {number} port
 * @param {{ method?: string, path: string, headers?: Record<string, string>, body?: any }} opts
 */
function rawReq(port, { method = 'GET', path: reqPath, headers = {}, body = null }) {
  return new Promise((resolve, reject) => {
    const payload = body === null ? null : (typeof body === 'string' ? body : JSON.stringify(body));
    const reqHeaders = {
      ...(payload !== null ? { 'Content-Type': 'application/json', 'Content-Length': String(Buffer.byteLength(payload)) } : {}),
      ...headers,
    };
    const req = http.request({ hostname: '127.0.0.1', port, method, path: reqPath, headers: reqHeaders }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch { /* 非 JSON */ }
        resolve({ status: res.statusCode, headers: res.headers, body: text, json });
      });
    });
    req.on('error', reject);
    if (payload !== null) req.write(payload);
    req.end();
  });
}

function makeSimpleFigmaFetch(onNodesRequest = null) {
  return async (/** @type {any} */ rawUrl, /** @type {any} */ init) => {
    const u = new URL(String(rawUrl));
    if (u.pathname.endsWith('/nodes')) {
      if (onNodesRequest) await onNodesRequest(init?.signal);
      return new Response(JSON.stringify({
        name: 'Race File',
        nodes: {
          '0:1': {
            document: {
              id: '0:1',
              name: 'Figma Page',
              type: 'CANVAS',
              children: [
                {
                  id: '10:1',
                  name: 'Imported Screen',
                  type: 'FRAME',
                  absoluteBoundingBox: { x: 0, y: 0, width: 375, height: 812 },
                  fills: [{ type: 'SOLID', color: { r: 1, g: 1, b: 1, a: 1 } }],
                  children: [],
                },
              ],
            },
          },
        },
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    return new Response(JSON.stringify({ err: 'not found' }), { status: 404 });
  };
}

test('[并发] Figma 导入提交瞬间并发 PATCH /api/layout 与 miyoo_upsert_board：三方改动 0 丢失且记录 op_log', async t => {
  const base = await mkdtemp(path.join(os.tmpdir(), 'miyoo-figma-race-'));
  const projectDir = path.join(base, 'proj');
  const descDir = path.join(projectDir, 'canvas');
  const profileDir = path.join(base, 'profile');
  const miyooHome = path.join(base, 'miyoo-home');
  await Promise.all([
    mkdir(descDir, { recursive: true }),
    mkdir(profileDir, { recursive: true }),
    mkdir(miyooHome, { recursive: true, mode: 0o700 }),
  ]);

  await saveFigmaToken({ token: 'figd_race_token_1234', miyooHome });
  await writeFile(path.join(descDir, 'canvas.json'), JSON.stringify({
    schema: SCHEMA_VERSION,
    title: 'Concurrency Test',
    groups: [{ id: 'scene-main', title: '主流程', nav: true }],
    scenes: [
      {
        id: 'board-existing',
        title: '已有画板',
        parent: 'scene-main',
        device: 'iphone-15-pro',
        source: { kind: 'placeholder', note: '初始占位' },
      },
    ],
    links: [],
  }, null, 2) + '\n');
  await writeFile(path.join(descDir, 'layout.json'), JSON.stringify({
    schema: SCHEMA_VERSION,
    nodes: { 'board-existing': { x: 100, y: 100 } },
  }, null, 2) + '\n');

  /** @type {() => void} */
  let releaseFetch = () => {};
  let resolveFetchEntered = () => {};
  const fetchEntered = new Promise(r => { resolveFetchEntered = r; });
  const fetchGate = new Promise(r => { releaseFetch = r; });

  const app = await start({
    project: projectDir,
    profile: profileDir,
    port: 0,
    lock: true,
    miyooHome,
    figmaImportOptions: {
      fetchImpl: /** @type {any} */ (makeSimpleFigmaFetch(async () => {
        resolveFetchEntered();
        await fetchGate;
      })),
    },
  });
  t.after(async () => {
    releaseFetch();
    await app.close();
    closeAllLedgers();
    await rm(base, { recursive: true, force: true });
  });

  const lock = await readServerLock(app.port, miyooHome);
  const pageToken = await fetchPageToken(app.origin, app.slug);
  const hostHeader = new URL(app.origin).host;

  // 1) 启动 Figma 后台导入并在拉取节点处停住
  const startRes = await rawReq(app.port, {
    method: 'POST',
    path: `/${app.slug}/api/figma/import`,
    headers: {
      Host: hostHeader,
      Origin: app.origin,
      'Sec-Fetch-Site': 'same-origin',
      'X-Miyoo-Page-Token': pageToken,
    },
    body: { fileKey: 'RaceKey123456', scope: 'pages', pageIds: ['0:1'] },
  });
  assert.equal(startRes.status, 202, JSON.stringify(startRes.json));
  const jobId = startRes.json.jobId;
  await fetchEntered;

  // 2) 释放 Figma 导入进入提交阶段，同时并发触发 PATCH /api/layout 与 miyoo_upsert_board (fastpath)
  const layoutBefore = await readSchemaDoc(path.join(descDir, 'layout.json'));
  releaseFetch();

  const [patchLayoutRes, upsertBoardRes] = await Promise.all([
    rawReq(app.port, {
      method: 'PATCH',
      path: `/${app.slug}/api/layout`,
      headers: {
        Host: hostHeader,
        Origin: app.origin,
        'Sec-Fetch-Site': 'same-origin',
        'X-Miyoo-Page-Token': pageToken,
        'If-Match': `"${layoutBefore.etag}"`,
      },
      body: {
        nodes: { 'board-existing': { x: 420, y: 360 } },
      },
    }),
    rawReq(app.port, {
      method: 'POST',
      path: `/${app.slug}/api/mcp-fastpath`,
      headers: {
        Host: hostHeader,
        'X-Miyoo-Control-Token': lock.token,
      },
      body: {
        action: 'upsert_board',
        projectDir,
        agentId: 'race-agent',
        boardId: 'board-agent-new',
        title: 'Agent 并发新板',
        parent: 'scene-main',
        source: { kind: 'placeholder', reason: '并发新增' },
      },
    }),
  ]);

  // 等待 Figma 导入任务结束
  let finalJob = null;
  for (let i = 0; i < 60; i += 1) {
    const poll = await rawReq(app.port, {
      method: 'GET',
      path: `/${app.slug}/api/figma/import/${jobId}`,
      headers: { Host: hostHeader, Origin: app.origin, 'Sec-Fetch-Site': 'same-origin', 'X-Miyoo-Page-Token': pageToken },
    });
    if (poll.json?.job?.status && poll.json.job.status !== 'running') {
      finalJob = poll.json.job;
      break;
    }
    await new Promise(r => setTimeout(r, 25));
  }

  assert.equal(finalJob?.status, 'completed', JSON.stringify(finalJob));
  assert.equal(upsertBoardRes.status, 200, JSON.stringify(upsertBoardRes.json));
  // 若 PATCH /api/layout 恰好先抢到锁则 200；若后到遇 ETAG_CONFLICT 则带最新 ETag 重试一次，确认锁后不互相覆写
  if (patchLayoutRes.status === 409) {
    const latestLayout = await readSchemaDoc(path.join(descDir, 'layout.json'));
    const retryRes = await rawReq(app.port, {
      method: 'PATCH',
      path: `/${app.slug}/api/layout`,
      headers: {
        Host: hostHeader,
        Origin: app.origin,
        'Sec-Fetch-Site': 'same-origin',
        'X-Miyoo-Page-Token': pageToken,
        'If-Match': `"${latestLayout.etag}"`,
      },
      body: {
        nodes: { 'board-existing': { x: 420, y: 360 } },
      },
    });
    assert.equal(retryRes.status, 200, JSON.stringify(retryRes.json));
  } else {
    assert.equal(patchLayoutRes.status, 200, JSON.stringify(patchLayoutRes.json));
  }

  // 3) 校验最终 canvas.json 与 layout.json 完整保留三方改动（0 丢失）
  const finalCanvas = (await readSchemaDoc(path.join(descDir, 'canvas.json'))).data;
  const finalLayout = (await readSchemaDoc(path.join(descDir, 'layout.json'))).data;
  const sceneIds = new Set(finalCanvas.scenes.map((/** @type {any} */ s) => s.id));
  assert.ok(sceneIds.has('board-existing'), '保留已有画板');
  assert.ok(sceneIds.has('board-agent-new'), '保留 Agent 并发新增画板');
  assert.ok(finalJob.createdBoardIds.every((/** @type {string} */ id) => sceneIds.has(id)), '保留 Figma 导入画板');

  assert.deepEqual(finalLayout.nodes['board-existing'], { x: 420, y: 360 }, '保留 PATCH /api/layout 坐标');
  assert.ok(finalLayout.nodes['board-agent-new'], '保留 Agent 新增画板坐标');
  assert.ok(finalJob.createdBoardIds.every((/** @type {string} */ id) => Boolean(finalLayout.nodes[id])), '保留 Figma 导入画板坐标');

  // 4) 校验 SQLite op_log 记录了 figma_import
  const logs = listOpLog({ projectDir, profileDir, limit: 50 });
  assert.ok(logs.some(entry => entry.opType === 'figma_import'), 'op_log 应记录 figma_import');
});

test('[校验] defaultCommitProjectDocs 拦截非法 Schema 字段且锁内重算 ID 防碰撞', async t => {
  const base = await mkdtemp(path.join(os.tmpdir(), 'miyoo-figma-schema-'));
  const descDir = path.join(base, 'canvas');
  t.after(() => rm(base, { recursive: true, force: true }));
  await mkdir(descDir, { recursive: true });
  await writeFile(path.join(descDir, 'canvas.json'), JSON.stringify({
    schema: SCHEMA_VERSION,
    groups: [{ id: 'scene-fig-page-0-1', title: '已有同名组', nav: true }],
    scenes: [],
    links: [],
  }, null, 2) + '\n');
  await writeFile(path.join(descDir, 'layout.json'), JSON.stringify({
    schema: SCHEMA_VERSION,
    nodes: {},
  }, null, 2) + '\n');

  // 非法字段被 Schema 拦截，原文件保持不变
  await assert.rejects(
    () => defaultCommitProjectDocs(descDir, {
      groupsToAdd: [],
      scenesToAdd: [{ id: 'INVALID ID!!', title: 'Bad', source: { kind: 'frame', frameId: 'bad', path: '../evil.html' } }],
      linksToAdd: [],
      layoutNodes: {},
    }),
    (/** @type {any} */ err) => err?.code === 'VALIDATION_ERROR',
  );
  const afterReject = (await readSchemaDoc(path.join(descDir, 'canvas.json'))).data;
  assert.equal(afterReject.scenes.length, 0);

  // 锁内基于最新 canvas.json 提取 existingIds，自动避开已存在的 scene-fig-page-0-1
  const res = await defaultCommitProjectDocs(descDir, existingIds => {
    assert.ok(existingIds.has('scene-fig-page-0-1'));
    return buildCanvasAndLayoutPatch({
      units: [{
        pageFigmaId: '0:1',
        pageName: 'page',
        sections: [],
        looseFrames: [{ id: '1:1', name: 'Card', absoluteBoundingBox: { x: 0, y: 0, width: 320, height: 240 } }],
      }],
      compiledByFigmaId: new Map([['1:1', { frameId: 'frame-fig-card-1', width: 320, height: 240, prototypeLinks: [] }]]),
      fileKey: 'SchemaKey1234',
      fileName: 'Demo',
      targetSceneId: null,
      importPrototypeLinks: false,
      pastePoint: null,
      existingIds,
    });
  });
  assert.notEqual(res.patchData.createdSceneIds[0], 'scene-fig-page-0-1');
  const afterOk = (await readSchemaDoc(path.join(descDir, 'canvas.json'))).data;
  assert.equal(afterOk.groups.length, 2);
  assert.equal(afterOk.scenes.length, 1);
});

test('[生命周期] 服务关闭与项目卸载通过 DomainServiceContainer 中止在途 Figma 导入且 0 落盘', async t => {
  const base = await mkdtemp(path.join(os.tmpdir(), 'miyoo-figma-abort-'));
  const projA = path.join(base, 'proj-a');
  const projB = path.join(base, 'proj-b');
  const descA = path.join(projA, 'canvas');
  const descB = path.join(projB, 'canvas');
  const miyooHome = path.join(base, 'miyoo-home');
  await Promise.all([
    mkdir(descA, { recursive: true }),
    mkdir(descB, { recursive: true }),
    mkdir(miyooHome, { recursive: true, mode: 0o700 }),
  ]);
  await saveFigmaToken({ token: 'figd_abort_token_1234', miyooHome });
  const initCanvas = JSON.stringify({ schema: SCHEMA_VERSION, groups: [], scenes: [], links: [] }, null, 2) + '\n';
  await writeFile(path.join(descA, 'canvas.json'), initCanvas);
  await writeFile(path.join(descB, 'canvas.json'), initCanvas);
  t.after(async () => {
    closeAllLedgers();
    await rm(base, { recursive: true, force: true });
  });

  // 1) 通过 DomainServiceContainer.unloadProject 精确中止 projA 在途任务（不影响 projB）
  let signalA = null;
  let resolveEnteredA = () => {};
  const enteredA = new Promise(r => { resolveEnteredA = r; });

  const manager = createFigmaImportManager({
    miyooHome,
    fetchImpl: /** @type {any} */ (async (rawUrl, init) => {
      const u = new URL(String(rawUrl));
      if (u.pathname.includes('AbortKeyA')) {
        signalA = init?.signal ?? null;
        resolveEnteredA();
        await new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })), { once: true });
        });
      }
      return makeSimpleFigmaFetch()(rawUrl, init);
    }),
  });

  const container = createDomainServiceContainer([defineDomain({ id: 'base' })]);
  container.registerServerService('figmaImportManager', {
    create: () => manager,
    onProjectUnload: (svc, meta) => svc.abortForProject(meta),
    dispose: svc => svc.dispose(),
  }, 'figma');
  const activeManager = container.get('figmaImportManager');

  const jobA = activeManager.startImport({
    descDir: descA,
    projectDir: projA,
    fileKey: 'AbortKeyA1234',
    scope: 'pages',
    pageIds: ['0:1'],
  });
  await enteredA;
  await container.unloadProject({ projectDir: projA });

  assert.equal(signalA?.aborted, true, 'unloadProject 应触发 AbortController 中止在途请求');
  const snapA = activeManager.getJob(jobA.jobId);
  assert.equal(snapA?.status, 'cancelled');
  assert.equal(existsSync(path.join(descA, 'frames')), false, '取消后不得落盘 frames 目录');
  assert.equal(await readFile(path.join(descA, 'canvas.json'), 'utf8'), initCanvas, '取消后不得修改 canvas.json');

  // projB 仍可正常完成
  const jobB = activeManager.startImport({
    descDir: descB,
    projectDir: projB,
    fileKey: 'OkKeyB123456',
    scope: 'pages',
    pageIds: ['0:1'],
  });
  const snapB = await activeManager.waitForJob(jobB.jobId);
  assert.equal(snapB?.status, 'completed');

  // 2) 真实 server app.close() 触发 DomainServiceContainer.dispose() 中止在途任务且不落盘
  const projC = path.join(base, 'proj-c');
  const descC = path.join(projC, 'canvas');
  await mkdir(descC, { recursive: true });
  await writeFile(path.join(descC, 'canvas.json'), initCanvas);

  let signalC = null;
  let resolveEnteredC = () => {};
  const enteredC = new Promise(r => { resolveEnteredC = r; });

  const app = await start({
    project: projC,
    port: 0,
    lock: false,
    miyooHome,
    figmaImportOptions: {
      fetchImpl: /** @type {any} */ (async (_rawUrl, init) => {
        signalC = init?.signal ?? null;
        resolveEnteredC();
        await new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })), { once: true });
        });
      }),
    },
  });

  const canvasBeforeImport = await readFile(path.join(descC, 'canvas.json'), 'utf8');
  const pageToken = await fetchPageToken(app.origin, app.slug);
  const hostHeader = new URL(app.origin).host;
  const resC = await rawReq(app.port, {
    method: 'POST',
    path: `/${app.slug}/api/figma/import`,
    headers: {
      Host: hostHeader,
      Origin: app.origin,
      'Sec-Fetch-Site': 'same-origin',
      'X-Miyoo-Page-Token': pageToken,
    },
    body: { fileKey: 'CloseKeyC1234', scope: 'pages', pageIds: ['0:1'] },
  });
  assert.equal(resC.status, 202);
  await enteredC;

  await app.close();
  assert.equal(signalC?.aborted, true, 'app.close() 应通过 DomainServiceContainer 中止在途 Figma 导入');
  const descCEntries = await readdir(descC);
  assert.deepEqual(descCEntries, ['canvas.json'], 'app.close() 中止后不得落盘 frames/assets/layout');
  assert.equal(await readFile(path.join(descC, 'canvas.json'), 'utf8'), canvasBeforeImport);
});

test('[清理] Figma 导入中途 abort 清理新建切图与 Frame HTML；首次建盘 layout 失败删除半成品 canvas.json；回滚冲突调用 stateEngine.checkNow', async t => {
  const base = await mkdtemp(path.join(os.tmpdir(), 'miyoo-figma-cleanup-'));
  t.after(() => rm(base, { recursive: true, force: true }));

  // 1) 中途 abort（切图与 Frame HTML 已落盘，提交阶段被取消）-> 清理本次新建的 assets/figma 与 frames/*.html，保留已有缓存文件
  const descMid = path.join(base, 'mid-abort', 'canvas');
  const miyooHome = path.join(base, 'miyoo-home');
  await mkdir(path.join(descMid, 'assets', 'figma'), { recursive: true });
  await mkdir(miyooHome, { recursive: true, mode: 0o700 });
  await saveFigmaToken({ token: 'figd_cleanup_token_1234', miyooHome });
  const preExistingAsset = path.join(descMid, 'assets', 'figma', 'keep-existing.svg');
  await writeFile(preExistingAsset, '<svg/>');

  const manager = createFigmaImportManager({
    miyooHome,
    fetchImpl: /** @type {any} */ (async rawUrl => {
      const u = new URL(String(rawUrl));
      if (u.pathname.endsWith('/nodes')) {
        return new Response(JSON.stringify({
          name: 'Cleanup File',
          nodes: {
            '0:1': {
              document: {
                id: '0:1',
                name: 'Main',
                type: 'CANVAS',
                children: [{
                  id: '20:1',
                  name: 'Screen',
                  type: 'FRAME',
                  absoluteBoundingBox: { x: 0, y: 0, width: 375, height: 812 },
                  fills: [{ type: 'SOLID', color: { r: 1, g: 1, b: 1, a: 1 } }],
                  children: [{
                    id: '20:2',
                    name: 'Icon',
                    type: 'VECTOR',
                    absoluteBoundingBox: { x: 10, y: 10, width: 24, height: 24 },
                  }],
                }],
              },
            },
          },
        }), { status: 200 });
      }
      if (u.pathname.includes('/images/')) {
        return new Response(JSON.stringify({ images: { '20:2': 'https://s3.figma.com/cleanup-icon.svg' } }), { status: 200 });
      }
      if (u.hostname === 's3.figma.com') {
        return new Response('<svg xmlns="http://www.w3.org/2000/svg"></svg>', {
          status: 200,
          headers: { 'Content-Type': 'image/svg+xml' },
        });
      }
      return new Response('not found', { status: 404 });
    }),
  });

  let releaseCommit = () => {};
  let resolveCommitEntered = () => {};
  const commitEntered = new Promise(r => { resolveCommitEntered = r; });
  const commitGate = new Promise(r => { releaseCommit = r; });

  const started = manager.startImport({
    descDir: descMid,
    fileKey: 'CleanKey12345',
    scope: 'pages',
    pageIds: ['0:1'],
    commitProjectDocs: async (d, builder, opts) => {
      resolveCommitEntered();
      await commitGate;
      return defaultCommitProjectDocs(d, builder, opts);
    },
  });
  await commitEntered;
  // 此时切图与 frames/*.html 已落盘，立刻中止任务
  releaseCommit();
  await manager.abortJob(started.jobId, '测试中途取消');

  const abortedSnap = manager.getJob(started.jobId);
  assert.equal(abortedSnap?.status, 'cancelled');
  assert.equal(existsSync(path.join(descMid, 'frames')), false, '中途取消应清理新建 frames HTML 及空目录');
  assert.deepEqual(await readdir(path.join(descMid, 'assets', 'figma')), ['keep-existing.svg'], '应仅删除本次新建切图，保留已有文件');
  assert.equal(existsSync(path.join(descMid, 'canvas.json')), false, '中止后不应残留 canvas.json');

  // 2) 首次建盘（canvasEtag === null）layout 写失败 -> unlink 半成品 canvas.json
  const descFirst = path.join(base, 'first-fail', 'canvas');
  await mkdir(descFirst, { recursive: true });
  const validPatch = {
    groupsToAdd: [{ id: 'scene-fig-p1', title: 'Page 1', nav: true }],
    scenesToAdd: [{
      id: 'board-fig-f1',
      title: 'Frame 1',
      parent: 'scene-fig-p1',
      device: { w: 375, h: 812 },
      source: { kind: 'frame', frameId: 'frame-fig-f1', path: 'frames/frame-fig-f1.html' },
    }],
    linksToAdd: [],
    layoutNodes: { 'board-fig-f1': { x: 80, y: 80 } },
  };
  await assert.rejects(
    () => defaultCommitProjectDocs(descFirst, validPatch, {
      onBeforeLayoutWrite: () => { throw new Error('模拟 layout 落盘失败'); },
    }),
    /模拟 layout 落盘失败/,
  );
  assert.equal(existsSync(path.join(descFirst, 'canvas.json')), false, '首次建盘 layout 失败应 unlink 半成品 canvas.json');
  assert.equal(existsSync(path.join(descFirst, 'layout.json')), false);

  // 3) 已有 canvas.json 且 layout 失败同时外部并发改写了 canvas.json 导致回滚冲突 -> 调用 stateEngine.checkNow
  const descConflict = path.join(base, 'rollback-conflict', 'canvas');
  await mkdir(descConflict, { recursive: true });
  await writeFile(path.join(descConflict, 'canvas.json'), JSON.stringify({
    schema: SCHEMA_VERSION,
    groups: [],
    scenes: [],
    links: [],
  }, null, 2) + '\n');
  await writeFile(path.join(descConflict, 'layout.json'), JSON.stringify({
    schema: SCHEMA_VERSION,
    nodes: {},
  }, null, 2) + '\n');

  /** @type {Array<{ docs: string[], opts: unknown }>} */
  const checkNowCalls = [];
  await assert.rejects(
    () => defaultCommitProjectDocs(descConflict, validPatch, {
      stateEngine: {
        checkNow: (docs, opts) => { checkNowCalls.push({ docs, opts }); },
      },
      onBeforeLayoutWrite: async () => {
        // 外部进程在 canvas 写入后、layout 失败前抢先改动 canvas.json，令回滚遇到 ETAG_CONFLICT
        await writeFile(path.join(descConflict, 'canvas.json'), JSON.stringify({
          schema: SCHEMA_VERSION,
          title: 'concurrent-external-write',
          groups: [],
          scenes: [],
          links: [],
        }, null, 2) + '\n');
        throw new Error('模拟 layout 写入异常');
      },
    }),
    /模拟 layout 写入异常/,
  );
  assert.equal(checkNowCalls.length, 1, '回滚冲突后必须触发 stateEngine.checkNow');
  assert.deepEqual(checkNowCalls[0].docs, ['canvas', 'layout']);
});
