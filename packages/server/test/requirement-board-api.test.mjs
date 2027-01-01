import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { checkPublicProjectRoute } from '../src/domains/security-public/public-review-guard.mjs';
import { handleRequirementBoardRoute } from '../src/domains/collab/requirement-board-api.mjs';
import { readJsonBodyLimited } from '../src/domains/kernel/v14-routes.mjs';

async function startFixtureServer({ isPublicReview = false } = {}) {
  const descDir = await mkdtemp(path.join(tmpdir(), 'miyoo-req-board-'));
  const events = [];
  const validPageToken = 'page-tok-123';
  const validControlToken = 'ctrl-tok-456';
  let origin = '';

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, origin);
    const result = await handleRequirementBoardRoute(req, {
      subpath: url.pathname,
      origin,
      descDir,
      isPublicReview,
      verifyPageToken: token => token === validPageToken,
      verifyControlToken: token => token === validControlToken,
      readJson: readJsonBodyLimited,
      knownDirs: [descDir],
      onUpdated: payload => events.push(payload),
    });
    if (!result) {
      res.writeHead(404);
      res.end();
      return;
    }
    res.writeHead(result.status, { 'Content-Type': 'application/json; charset=utf-8', ...(result.headers ?? {}) });
    res.end(JSON.stringify(result.body));
  });

  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  origin = `http://127.0.0.1:${addr.port}`;

  return {
    origin,
    descDir,
    events,
    validPageToken,
    validControlToken,
    close: async () => {
      await new Promise(resolve => server.close(resolve));
      await rm(descDir, { recursive: true, force: true });
    },
  };
}

test('requirement-board-api: 空态返回、PUT 写入、局部合并、多期快照幂等与事件广播', async () => {
  const fx = await startFixtureServer();
  try {
    const emptyRes = await fetch(`${fx.origin}/api/requirement-board`);
    assert.equal(emptyRes.status, 200);
    const emptyBody = await emptyRes.json();
    assert.deepEqual(emptyBody, {
      ok: true,
      board: null,
      metrics: { schemaVersion: 1, updatedAt: null, snapshots: [] },
    });

    // 跨站 Origin 拒绝
    const crossSite = await fetch(`${fx.origin}/api/requirement-board`, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        Origin: 'https://evil.example',
        'X-Miyoo-Page-Token': fx.validPageToken,
      },
      body: JSON.stringify({ title: '跨站攻击' }),
    });
    assert.equal(crossSite.status, 403);

    // 缺少有效 pageToken 且带 Origin 拒绝
    const badToken = await fetch(`${fx.origin}/api/requirement-board`, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        Origin: fx.origin,
        'X-Miyoo-Page-Token': 'wrong',
      },
      body: JSON.stringify({ title: '坏令牌' }),
    });
    assert.equal(badToken.status, 403);

    // 合法写入需求看板
    const putBoard = await fetch(`${fx.origin}/api/requirement-board`, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        Origin: fx.origin,
        'X-Miyoo-Page-Token': fx.validPageToken,
      },
      body: JSON.stringify({
        board: {
          title: '工作台重构',
          stage: 'review',
          overview: { summary: '初版摘要', background: '背景说明', goals: ['目标 1'], scopeItems: [] },
          tracking: [{ id: 't1', event: 'board_open', description: '打开看板', status: 'ready' }],
        },
      }),
    });
    assert.equal(putBoard.status, 200);
    assert.equal(fx.events.length, 1);
    assert.equal(fx.events[0].kind, 'board');

    // merge 局部更新保留 tracking
    const mergeRes = await fetch(`${fx.origin}/api/requirement-board`, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        'X-Miyoo-Control-Token': fx.validControlToken,
      },
      body: JSON.stringify({
        merge: true,
        board: { stage: 'dev', overview: { summary: '更新后摘要' } },
      }),
    });
    assert.equal(mergeRes.status, 200);
    const mergedBody = await mergeRes.json();
    assert.equal(mergedBody.board.title, '工作台重构');
    assert.equal(mergedBody.board.stage, 'dev');
    assert.equal(mergedBody.board.overview.summary, '更新后摘要');
    assert.equal(mergedBody.board.tracking.length, 1);

    // 写入多期指标快照
    const snap1 = await fetch(`${fx.origin}/api/requirement-board/metrics`, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        'X-Miyoo-Control-Token': fx.validControlToken,
      },
      body: JSON.stringify({
        snapshot: {
          id: 'baseline',
          label: '上线前基线',
          phase: 'baseline',
          kpis: [{ id: 'k1', label: '点击率', unit: '%', baselineValue: 4.2, targetValue: 6.0 }],
          charts: [],
        },
      }),
    });
    assert.equal(snap1.status, 200);

    const snap2 = await fetch(`${fx.origin}/api/requirement-board/metrics`, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        Origin: fx.origin,
        'X-Miyoo-Page-Token': fx.validPageToken,
      },
      body: JSON.stringify({
        snapshot: {
          id: 'post-7d',
          label: '上线第 7 天',
          phase: 'post-launch',
          kpis: [{ id: 'k1', label: '点击率', unit: '%', baselineValue: 4.2, targetValue: 6.0, currentValue: 6.3, status: 'achieved' }],
          charts: [],
        },
      }),
    });
    assert.equal(snap2.status, 200);
    const snap2Body = await snap2.json();
    assert.deepEqual(snap2Body.metrics.snapshots.map(s => s.id), ['baseline', 'post-7d']);
    assert.equal(fx.events.at(-1).kind, 'metrics');
    assert.equal(fx.events.at(-1).snapshotId, 'post-7d');

    // GET 完整回读
    const readBack = await (await fetch(`${fx.origin}/api/requirement-board`)).json();
    assert.equal(readBack.board.title, '工作台重构');
    assert.equal(readBack.metrics.snapshots.length, 2);
  } finally {
    await fx.close();
  }
});

test('requirement-board-api: 公网评审模式仅放行 GET，写接口与 metrics 路由严格 403', async () => {
  assert.deepEqual(checkPublicProjectRoute('GET', '/api/requirement-board'), { allowed: true, auth: 'view' });
  assert.deepEqual(checkPublicProjectRoute('PUT', '/api/requirement-board'), { allowed: false, status: 403 });
  assert.deepEqual(checkPublicProjectRoute('PUT', '/api/requirement-board/metrics'), { allowed: false, status: 403 });
  assert.deepEqual(checkPublicProjectRoute('GET', '/api/requirement-board/metrics'), { allowed: false, status: 403 });

  const fx = await startFixtureServer({ isPublicReview: true });
  try {
    const getRes = await fetch(`${fx.origin}/api/requirement-board`);
    assert.equal(getRes.status, 200);

    const putBoard = await fetch(`${fx.origin}/api/requirement-board`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: '禁止写入' }),
    });
    assert.equal(putBoard.status, 403);

    const putMetrics = await fetch(`${fx.origin}/api/requirement-board/metrics`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ snapshots: [] }),
    });
    assert.equal(putMetrics.status, 403);
  } finally {
    await fx.close();
  }
});
