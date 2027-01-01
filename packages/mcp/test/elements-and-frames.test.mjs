import assert from 'node:assert/strict';
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { start } from '@miyoo/server';
import { closeAllLedgers } from '../../server/src/domains/storage/sqlite-ledger.mjs';
import { createCanvasTools } from '../src/server.mjs';

const fixture = new URL('../../server/test/fixtures/schema-v0/', import.meta.url);

async function makeProject() {
  const project = await mkdtemp(path.join(tmpdir(), 'miyoo-mcp-ef-'));
  const miyooHome = await mkdtemp(path.join(tmpdir(), 'miyoo-mcp-efh-'));
  await cp(fixture, project, { recursive: true });
  await writeFile(path.join(project, 'canvas/canvas.json'), JSON.stringify({
    schema: 'miyoo/0',
    title: '自由元素与Frame测试',
    groups: [
      { id: 'scene-a', title: '场景 A', kind: 'free', nav: true },
      { id: 'scene-b', title: '场景 B', kind: 'free', nav: true },
    ],
    pages: [],
    scenes: [
      { id: 'board-a1', title: '首页', parent: 'scene-a', device: 'iphone-14', source: { kind: 'placeholder' } },
    ],
    links: [],
    elements: [
      { id: 'note-a1', kind: 'text', scene: 'scene-a', text: '场景A便签', fontSize: 16 },
      { id: 'note-b1', kind: 'text', scene: 'scene-b', text: '场景B便签', fontSize: 18 },
      { id: 'note-global', kind: 'text', text: '全局便签' },
    ],
  }, null, 2));
  await writeFile(path.join(project, 'canvas/layout.json'), JSON.stringify({
    schema: 'miyoo/0',
    nodes: {
      'board-a1': { x: 0, y: 0 },
      'note-a1': { x: 120, y: 80, w: 260, h: 48 },
      'note-b1': { x: 300, y: 40 },
    },
  }, null, 2));
  return { project, miyooHome };
}

test('[MCP] miyoo_get_state 读出自由元素与 elementCount，miyoo_batch_mutate 增删自由元素与 frame 画板（在线 + 离线）', { timeout: 15000 }, async t => {
  const { project, miyooHome } = await makeProject();
  const app = await start({ project, port: 0, lock: true, miyooHome });
  let closed = false;
  const closeApp = async () => {
    if (closed) return;
    closed = true;
    await app.close().catch(() => {});
  };
  t.after(async () => {
    await closeApp();
    closeAllLedgers();
    await rm(project, { recursive: true, force: true });
    await rm(miyooHome, { recursive: true, force: true });
  });

  const callOnline = createCanvasTools({ project, server: app.origin, miyooHomeDir: miyooHome });

  // 1) summary / scene / full 视图正确暴露 elementCount 与 elements + position
  const sum = await callOnline('miyoo_get_state', { scope: 'summary' });
  assert.equal(sum.fastpath, true);
  assert.equal(sum.elementCount, 3);

  const sceneA = await callOnline('miyoo_get_state', { scope: 'scene', sceneId: 'scene-a' });
  assert.equal(sceneA.elements.length, 1);
  assert.equal(sceneA.elements[0].id, 'note-a1');
  assert.deepEqual(sceneA.elements[0].position, { x: 120, y: 80, w: 260, h: 48 });

  const full = await callOnline('miyoo_get_state', { scope: 'full' });
  assert.equal(full.elements.length, 3);
  assert.equal(full.summary.elementCount, 3);
  assert.deepEqual(full.elements.find(e => e.id === 'note-a1').position, { x: 120, y: 80, w: 260, h: 48 });

  // 2) 在线 batch_mutate：新增便签、删除旧便签、新建 frame 画板并落盘 HTML
  const frameHtml = '<!DOCTYPE html><html><head></head><body><div data-miyoo-node="root"><h1 data-miyoo-node="n-h1">在线 Frame</h1></div></body></html>';
  const batchRes = await callOnline('miyoo_batch_mutate', {
    ops: [
      { tool: 'upsert_element', args: { id: 'note-new', kind: 'text', scene: 'scene-a', text: 'AI 新增便签', fontSize: 20, x: 420, y: 120, w: 300, h: 60 } },
      { tool: 'remove_element', args: { id: 'note-b1' } },
      {
        tool: 'upsert_board',
        args: {
          boardId: 'board-frame-1',
          title: '静态原型页',
          parent: 'scene-a',
          source: { kind: 'frame', frameId: 'frame-demo-online', html: frameHtml },
        },
      },
    ],
  });
  assert.equal(batchRes.fastpath, true);
  assert.equal(batchRes.applied.elements, 1);
  assert.equal(batchRes.applied.boards, 1);
  assert.equal(batchRes.applied.removed, 1);

  const savedHtml = await readFile(path.join(project, 'canvas/frames/frame-demo-online.html'), 'utf8');
  assert.equal(savedHtml, frameHtml);

  const afterOnline = await callOnline('miyoo_get_state', { scope: 'scene', sceneId: 'scene-a' });
  assert.ok(afterOnline.elements.some(e => e.id === 'note-new' && e.text === 'AI 新增便签' && e.position?.x === 420));
  const frameBoard = afterOnline.boards.find(b => b.id === 'board-frame-1');
  assert.deepEqual(frameBoard.source, { kind: 'frame', frameId: 'frame-demo-online', path: 'frames/frame-demo-online.html', origin: 'manual' });
  assert.equal(frameBoard.source.html, undefined);

  // 3) 安全防线：路径穿越 frameId 与超大 HTML 必须拒绝
  await assert.rejects(
    () => callOnline('miyoo_upsert_board', {
      boardId: 'board-bad-frame',
      parent: 'scene-a',
      source: { kind: 'frame', frameId: '../escape', html: '<p>bad</p>' },
    }),
    /frameId 格式无效/,
  );
  await assert.rejects(
    () => callOnline('miyoo_upsert_board', {
      boardId: 'board-huge-frame',
      parent: 'scene-a',
      source: { kind: 'frame', frameId: 'frame-huge-1', html: 'x'.repeat(520 * 1024) },
    }),
    /工具参数无效|上限|超限|过大|413|字节|长度|maxStringLength|maxBytes/,
  );

  // 4) 停服后离线路径同样支持增删自由元素与 frame 画板安全落盘
  await closeApp();
  const callOffline = createCanvasTools({ project, server: 'http://127.0.0.1:1', miyooHomeDir: miyooHome });
  const offBatch = await callOffline('miyoo_batch_mutate', {
    ops: [
      { tool: 'upsert_element', args: { id: 'note-off', kind: 'text', scene: 'scene-b', text: '离线便签', x: 50, y: 60 } },
      { tool: 'remove_element', args: { id: 'note-global' } },
      {
        tool: 'upsert_board',
        args: {
          boardId: 'board-frame-off',
          title: '离线 Frame',
          parent: 'scene-b',
          source: { kind: 'frame', frameId: 'frame-demo-offline', html: '<!DOCTYPE html><html><body><div data-miyoo-node="root">Offline</div></body></html>' },
        },
      },
    ],
  });
  assert.equal(offBatch.fastpath, false);
  const offHtml = await readFile(path.join(project, 'canvas/frames/frame-demo-offline.html'), 'utf8');
  assert.match(offHtml, /Offline/);

  const offState = await callOffline('miyoo_get_state', { scope: 'summary' });
  assert.equal(offState.fastpath, false);
  assert.equal(offState.elementCount, 3); // note-a1, note-new, note-off

  // 5) miyoo_remove 支持 targetType: 'element' 删除自由元素及其坐标
  const { removeTool } = await import('../src/tools/remove-target.mjs');
  assert.ok(removeTool.inputSchema.properties.targetType.enum.includes('element'));
  const removedEl = await callOffline('miyoo_remove', { id: 'note-off', targetType: 'element' });
  assert.equal(removedEl.removed.id, 'note-off');
  assert.equal(removedEl.removed.type, 'elements');
  const layoutAfter = JSON.parse(await readFile(path.join(project, 'canvas/layout.json'), 'utf8'));
  assert.equal(layoutAfter.nodes?.['note-off'], undefined);
});

test('[回归][P1] 离线 batch.mjs 与 boards.mjs 两阶段 Frame 事务：失败零写脏零残留，成功透出 frameEtags', { timeout: 15000 }, async t => {
  const { project, miyooHome } = await makeProject();
  t.after(async () => {
    closeAllLedgers();
    await rm(project, { recursive: true, force: true });
    await rm(miyooHome, { recursive: true, force: true });
  });

  const callOffline = createCanvasTools({ project, server: 'http://127.0.0.1:1', miyooHomeDir: miyooHome });
  const framesDir = path.join(project, 'canvas', 'frames');

  // 1) 离线单板成功创建 Frame，透出 frameEtag 与 frameEtags
  const htmlV1 = '<!DOCTYPE html><html><body><div data-miyoo-node="root">V1</div></body></html>';
  const singleOk = await callOffline('miyoo_upsert_board', {
    boardId: 'board-frame-v1',
    title: '离线单板 V1',
    parent: 'scene-a',
    source: { kind: 'frame', frameId: 'frame-existing-off', html: htmlV1 },
  });
  assert.equal(singleOk.board.id, 'board-frame-v1');
  assert.ok(singleOk.frameEtag);
  assert.equal(singleOk.frameEtags?.['frame-existing-off'], singleOk.frameEtag);
  assert.equal(await readFile(path.join(framesDir, 'frame-existing-off.html'), 'utf8'), htmlV1);

  // 2) 离线 batch_mutate 后序 op/校验失败：新建 Frame 不残留、已有 Frame 不被写脏
  const htmlV2 = '<!DOCTYPE html><html><body><div data-miyoo-node="root">DIRTY-V2</div></body></html>';
  await assert.rejects(
    () => callOffline('miyoo_batch_mutate', {
      ops: [
        {
          tool: 'upsert_board',
          args: {
            boardId: 'board-frame-should-not-exist',
            title: '不应落盘',
            parent: 'scene-a',
            source: { kind: 'frame', frameId: 'frame-ghost-batch', html: '<!DOCTYPE html><html><body>Ghost</body></html>' },
          },
        },
        {
          tool: 'upsert_board',
          args: {
            boardId: 'board-frame-v1',
            source: { kind: 'frame', frameId: 'frame-existing-off', html: htmlV2 },
          },
        },
        {
          tool: 'upsert_link',
          args: { from: 'board-frame-v1', to: 'nonexistent-target-board', label: '非法连线' },
        },
      ],
    }),
  );
  await assert.rejects(() => readFile(path.join(framesDir, 'frame-ghost-batch.html'), 'utf8'), { code: 'ENOENT' });
  assert.equal(await readFile(path.join(framesDir, 'frame-existing-off.html'), 'utf8'), htmlV1);

  // 3) 离线单板校验失败（不存在的 parent）：新建 Frame 不残留、已有 Frame 不被写脏
  await assert.rejects(
    () => callOffline('miyoo_upsert_board', {
      boardId: 'board-frame-bad-parent',
      title: '非法父容器',
      parent: 'nonexistent-parent-scene',
      source: { kind: 'frame', frameId: 'frame-ghost-single', html: '<!DOCTYPE html><html><body>GhostSingle</body></html>' },
    }),
  );
  await assert.rejects(() => readFile(path.join(framesDir, 'frame-ghost-single.html'), 'utf8'), { code: 'ENOENT' });

  await assert.rejects(
    () => callOffline('miyoo_upsert_board', {
      boardId: 'board-frame-v1',
      parent: 'nonexistent-parent-scene',
      source: { kind: 'frame', frameId: 'frame-existing-off', html: htmlV2 },
    }),
  );
  assert.equal(await readFile(path.join(framesDir, 'frame-existing-off.html'), 'utf8'), htmlV1);

  // 4) 离线 batch_mutate 合法提交多帧，透出完整 frameEtags
  const htmlB1 = '<!DOCTYPE html><html><body><div data-miyoo-node="root">Batch-1</div></body></html>';
  const htmlB2 = '<!DOCTYPE html><html><body><div data-miyoo-node="root">Batch-2</div></body></html>';
  const batchOk = await callOffline('miyoo_batch_mutate', {
    ops: [
      {
        tool: 'upsert_board',
        args: {
          boardId: 'board-batch-f1',
          title: '批量 Frame 1',
          parent: 'scene-b',
          source: { kind: 'frame', frameId: 'frame-batch-ok-1', html: htmlB1 },
        },
      },
      {
        tool: 'upsert_board',
        args: {
          boardId: 'board-batch-f2',
          title: '批量 Frame 2',
          parent: 'scene-b',
          source: { kind: 'frame', frameId: 'frame-batch-ok-2', html: htmlB2 },
        },
      },
    ],
  });
  assert.equal(batchOk.fastpath, false);
  assert.ok(batchOk.frameEtags?.['frame-batch-ok-1']);
  assert.ok(batchOk.frameEtags?.['frame-batch-ok-2']);
  assert.equal(await readFile(path.join(framesDir, 'frame-batch-ok-1.html'), 'utf8'), htmlB1);
  assert.equal(await readFile(path.join(framesDir, 'frame-batch-ok-2.html'), 'utf8'), htmlB2);
});
