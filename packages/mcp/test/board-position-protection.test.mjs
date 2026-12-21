import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { SCHEMA_VERSION } from '@miyoo/schema';
import { createCanvasTools } from '../src/server.mjs';
import { readJson } from './helpers/test-utils.mjs';
import { computeAutoPosition } from '../src/layout-helper.mjs';
import { createSceneModel } from '../../canvas/src/workspace/scene-model.mjs';
import { boardLocalPosition } from '../../canvas/src/canvas/canvas-guides.mjs';

async function setupWorkspace(t, prefix = 'miyoo-pos-guard-') {
  const tmp = await mkdtemp(path.join(tmpdir(), prefix));
  const project = path.join(tmp, 'proj');
  const miyooHomeDir = path.join(tmp, 'miyoo-home');
  await mkdir(path.join(project, 'canvas'), { recursive: true });
  t.after(() => rm(tmp, { recursive: true, force: true }));
  const call = createCanvasTools({
    project,
    server: 'http://miyoo.localhost:49998',
    miyooHomeDir,
  });
  return { tmp, project, miyooHomeDir, call };
}

test('[持久化] 更新已有画板传入 x/y：保持原坐标不变并返回 POSITION_IGNORED warning（含未落盘已有画板）', async t => {
  const { project, call } = await setupWorkspace(t);
  await writeFile(path.join(project, 'canvas/canvas.json'), JSON.stringify({
    schema: SCHEMA_VERSION,
    groups: [{ id: 'g1', title: '主流程', kind: 'flow' }],
    pages: [],
    scenes: [
      { id: 'placed-board', title: '已定位画板', parent: 'g1', source: { kind: 'placeholder' }, device: 'phone' },
      { id: 'unplaced-board', title: '未落盘画板', parent: 'g1', source: { kind: 'placeholder' }, device: 'phone' },
    ],
    links: [],
  }, null, 2));
  await writeFile(path.join(project, 'canvas/layout.json'), JSON.stringify({
    schema: SCHEMA_VERSION,
    nodes: {
      'placed-board': { x: 420, y: 180 },
    },
  }, null, 2));

  // 1) 已有坐标的画板传入 x/y：原坐标 100% 不变，返回 POSITION_IGNORED，属性更新照常生效。
  const res1 = await call('miyoo_upsert_board', {
    boardId: 'placed-board',
    title: '新标题',
    status: 'ready',
    x: 999,
    y: 888,
  });
  assert.equal(res1.board.title, '新标题');
  assert.equal(res1.board.status, 'ready');
  assert.ok(
    res1.warnings?.some(w => w.code === 'POSITION_IGNORED' && w.level === 'warning'),
    JSON.stringify(res1),
  );
  const layout1 = await readJson(path.join(project, 'canvas/layout.json'));
  assert.deepEqual(layout1.nodes['placed-board'], { x: 420, y: 180 });

  // 2) 存在于 canvas.json 但尚未落盘 layout.nodes 的已有画板传入 x/y：同样忽略 Agent 的 x/y，返回 warning，并由系统自动落位。
  const res2 = await call('miyoo_upsert_board', {
    boardId: 'unplaced-board',
    title: '仍保留系统落位',
    x: 420,
    y: 180,
  });
  assert.ok(
    res2.warnings?.some(w => w.code === 'POSITION_IGNORED' && w.level === 'warning'),
    JSON.stringify(res2),
  );
  const layout2 = await readJson(path.join(project, 'canvas/layout.json'));
  assert.deepEqual(layout2.nodes['placed-board'], { x: 420, y: 180 });
  assert.ok(layout2.nodes['unplaced-board']);
  assert.notDeepEqual(layout2.nodes['unplaced-board'], { x: 420, y: 180 });
});

test('[MCP] 更换 parent：仅重新落位当前画板且避开新父容器全部兄弟，绝不挪动其他画板', async t => {
  const { project, call } = await setupWorkspace(t, 'miyoo-reparent-');
  await writeFile(path.join(project, 'canvas/canvas.json'), JSON.stringify({
    schema: SCHEMA_VERSION,
    groups: [
      { id: 'g-src', title: '源分组', kind: 'flow' },
      { id: 'g-dst', title: '目标分组', kind: 'flow' },
    ],
    pages: [],
    scenes: [
      { id: 'mover', title: '待迁移画板', parent: 'g-src', source: { kind: 'placeholder' }, device: 'phone' },
      { id: 'src-peer', title: '源分组邻居', parent: 'g-src', source: { kind: 'placeholder' }, device: 'phone' },
      { id: 'dst-placed', title: '目标已定位', parent: 'g-dst', source: { kind: 'placeholder' }, device: 'phone' },
      { id: 'dst-unplaced', title: '目标未落盘', parent: 'g-dst', source: { kind: 'placeholder' }, device: 'phone' },
    ],
    links: [],
  }, null, 2));
  await writeFile(path.join(project, 'canvas/layout.json'), JSON.stringify({
    schema: SCHEMA_VERSION,
    nodes: {
      mover: { x: 0, y: 0 },
      'src-peer': { x: 600, y: 100 },
      'dst-placed': { x: 0, y: 0 },
    },
  }, null, 2));

  const res = await call('miyoo_upsert_board', {
    boardId: 'mover',
    parent: 'g-dst',
  });
  assert.equal(res.board.parent, 'g-dst');
  assert.equal(res.warnings, undefined);

  const layout = await readJson(path.join(project, 'canvas/layout.json'));
  assert.deepEqual(layout.nodes['src-peer'], { x: 600, y: 100 });
  assert.deepEqual(layout.nodes['dst-placed'], { x: 0, y: 0 });
  // 变更 canvas.json 前已将未落盘的 dst-unplaced 按真实计算坐标定桩为 (550, 0)
  assert.deepEqual(layout.nodes['dst-unplaced'], { x: 550, y: 0 });
  // dst-placed 在 (0,0)，dst-unplaced 在 (550,0)，mover 应避开这两者落到第三位 (1100,0)。
  assert.deepEqual(layout.nodes.mover, { x: 1100, y: 0 });
});

test('[MCP] 修改已有画板尺寸变大（device 与横竖屏 orientation）：自动调用 computeLayoutAvoidance 推开挡路邻居', async t => {
  const { project, call } = await setupWorkspace(t, 'miyoo-avoidance-');
  await writeFile(path.join(project, 'canvas/canvas.json'), JSON.stringify({
    schema: SCHEMA_VERSION,
    groups: [
      { id: 'g1', title: '业务组', kind: 'flow' },
      { id: 'g2', title: '无关组', kind: 'flow' },
    ],
    pages: [],
    scenes: [
      { id: 'hero', title: '主画板', parent: 'g1', source: { kind: 'placeholder' }, device: 'phone' },
      { id: 'right-peer', title: '右侧邻居', parent: 'g1', source: { kind: 'placeholder' }, device: 'phone' },
      { id: 'below-peer', title: '下方邻居', parent: 'g1', source: { kind: 'placeholder' }, device: 'phone' },
      { id: 'other-group-board', title: '其他组画板', parent: 'g2', source: { kind: 'placeholder' }, device: 'phone' },
    ],
    links: [],
  }, null, 2));
  await writeFile(path.join(project, 'canvas/layout.json'), JSON.stringify({
    schema: SCHEMA_VERSION,
    nodes: {
      hero: { x: 0, y: 0 },
      'right-peer': { x: 480, y: 0 },
      'below-peer': { x: 0, y: 950 },
      'other-group-board': { x: 120, y: 240 },
    },
  }, null, 2));

  // 1) phone (390x844) -> desktop (1440x900)：右侧与下方邻居均应顺势推开，无关组原地不动。
  await call('miyoo_upsert_board', {
    boardId: 'hero',
    device: 'desktop',
  });
  const layout1 = await readJson(path.join(project, 'canvas/layout.json'));
  assert.deepEqual(layout1.nodes.hero, { x: 0, y: 0 });
  assert.ok(layout1.nodes['right-peer'].x >= 1440 + 48, JSON.stringify(layout1.nodes));
  assert.ok(layout1.nodes['below-peer'].y >= 900 + 44 + 48, JSON.stringify(layout1.nodes));
  assert.deepEqual(layout1.nodes['other-group-board'], { x: 120, y: 240 });

  // 2) 横竖屏切换：将 right-peer 从竖屏 phone (390x844) 改为横屏 (844x390)，推开其右侧紧邻的板。
  await call('miyoo_upsert_board', {
    boardId: 'right-far',
    title: '右侧远邻',
    parent: 'g1',
    device: 'phone',
    x: layout1.nodes['right-peer'].x + 390 + 60,
    y: 0,
  });
  const beforeRotate = await readJson(path.join(project, 'canvas/layout.json'));
  await call('miyoo_upsert_board', {
    boardId: 'right-peer',
    context: { orientation: 'landscape' },
  });
  const afterRotate = await readJson(path.join(project, 'canvas/layout.json'));
  assert.deepEqual(afterRotate.nodes['right-peer'], beforeRotate.nodes['right-peer']);
  assert.ok(
    afterRotate.nodes['right-far'].x >= afterRotate.nodes['right-peer'].x + 844 + 48,
    JSON.stringify(afterRotate.nodes),
  );
});

test('[MCP] 存在未写入 layout.json 的默认排布兄弟时，computeAutoPosition 通过 createSceneModel 避开其真实占位', () => {
  const canvas = {
    groups: [{ id: 'g1', title: '流程', kind: 'flow' }],
    pages: [
      { id: 'p1', title: '子页', parent: 'g1' },
    ],
    scenes: [
      { id: 'b1', parent: 'g1', source: { kind: 'placeholder' }, device: 'phone' },
      { id: 'b2', parent: 'g1', source: { kind: 'placeholder' }, device: 'phone' },
      { id: 'page-b1', parent: 'p1', source: { kind: 'placeholder' }, device: 'phone' },
    ],
    links: [],
  };
  // b1/b2/page-b1 均未写入 layout.json，由 createSceneModel 按默认规则排布。
  const posGroup = computeAutoPosition({
    boardId: 'b3',
    parent: 'g1',
    w: 390,
    h: 844,
    canvas,
    layout: { nodes: {} },
  });
  // p1 (含子板宽 390) 占 [0, 390]，b1 占 [550, 940]，b2 占 [1100, 1490]，因此 b3 落到 1650。
  assert.deepEqual(posGroup, { x: (390 + 160) * 3, y: 0 });

  const posPage = computeAutoPosition({
    boardId: 'page-b2',
    parent: 'p1',
    w: 390,
    h: 844,
    canvas,
    layout: { nodes: {} },
  });
  assert.deepEqual(posPage, { x: 390 + 160, y: 0 });
});

test('[MCP] 60+ 画板多组复杂布局压测：批量更新属性/误传 x/y/改尺寸后已有坐标稳如泰山且同父容器无重叠', { timeout: 15000 }, async t => {
  const { project, call } = await setupWorkspace(t, 'miyoo-stress-60-');
  const groups = Array.from({ length: 6 }, (_, gi) => ({
    id: `grp-${gi}`,
    title: `分组 ${gi}`,
    kind: gi % 2 === 0 ? 'flow' : 'free',
  }));
  const scenes = [];
  const nodes = {};
  for (let gi = 0; gi < 6; gi++) {
    for (let bi = 0; bi < 11; bi++) {
      const id = `b-${gi}-${bi}`;
      scenes.push({
        id,
        title: `画板 ${gi}-${bi}`,
        parent: `grp-${gi}`,
        source: { kind: 'placeholder' },
        device: 'phone',
      });
      // 前 8 块写入手工坐标（2 行 x 4 列，留足间距），后 3 块故意留空由默认排布处理。
      if (bi < 8) {
        const col = bi % 4;
        const row = Math.floor(bi / 4);
        nodes[id] = { x: col * 560, y: row * 1040 };
      }
    }
  }
  assert.equal(scenes.length, 66);

  await writeFile(path.join(project, 'canvas/canvas.json'), JSON.stringify({
    schema: SCHEMA_VERSION,
    groups,
    pages: [],
    scenes,
    links: [],
  }, null, 2));
  await writeFile(path.join(project, 'canvas/layout.json'), JSON.stringify({
    schema: SCHEMA_VERSION,
    nodes,
  }, null, 2));

  // 1) 对全部 66 块已有画板批量更新标题并故意传入恶意 x/y：原坐标 100% 保持不动，且均收到 POSITION_IGNORED。
  for (let gi = 0; gi < 6; gi++) {
    for (let bi = 0; bi < 8; bi++) {
      const id = `b-${gi}-${bi}`;
      const res = await call('miyoo_upsert_board', {
        boardId: id,
        title: `已校对 ${gi}-${bi}`,
        x: 1,
        y: 2,
      });
      assert.ok(res.warnings?.some(w => w.code === 'POSITION_IGNORED'));
    }
  }
  const afterAttemptedOverwrite = await readJson(path.join(project, 'canvas/layout.json'));
  for (const [id, pos] of Object.entries(nodes)) {
    assert.deepEqual(afterAttemptedOverwrite.nodes[id], pos, `已有坐标 ${id} 不得被修改`);
  }
  assert.equal(Object.keys(afterAttemptedOverwrite.nodes).length, scenes.length, '未落盘已有画板应已按计算坐标定桩');

  // 2) 在每个分组各新增 1 块画板：不得压到 8 块已定位画板，也不得压到 3 块未落盘默认排布画板。
  for (let gi = 0; gi < 6; gi++) {
    await call('miyoo_upsert_board', {
      boardId: `new-${gi}`,
      title: `新增 ${gi}`,
      parent: `grp-${gi}`,
      device: 'phone',
    });
  }

  // 3) 将 grp-0 的首块画板改为 desktop，触发局部避让；其他 5 个分组的坐标保持完全一致。
  await call('miyoo_upsert_board', {
    boardId: 'b-0-0',
    device: 'desktop',
  });

  const finalCanvas = await readJson(path.join(project, 'canvas/canvas.json'));
  const finalLayout = await readJson(path.join(project, 'canvas/layout.json'));
  for (let gi = 1; gi < 6; gi++) {
    for (let bi = 0; bi < 8; bi++) {
      const id = `b-${gi}-${bi}`;
      assert.deepEqual(finalLayout.nodes[id], nodes[id]);
    }
  }

  // 校验所有 6 个分组内全部 72 块画板局部矩形两两不重叠（含 44px 标题带）。
  const model = createSceneModel(finalCanvas, finalLayout, {});
  for (let gi = 0; gi < 6; gi++) {
    const groupBoards = [...model.boards.values()]
      .filter(board => board.parent === `grp-${gi}`)
      .map(board => ({ ...board, ...boardLocalPosition(model, board, board) }));
    assert.equal(groupBoards.length, 12);
    for (let i = 0; i < groupBoards.length; i++) {
      for (let j = i + 1; j < groupBoards.length; j++) {
        const a = groupBoards[i];
        const b = groupBoards[j];
        const overlap = a.x < b.x + b.w &&
          a.x + a.w > b.x &&
          a.y < b.y + b.h + 44 &&
          a.y + a.h + 44 > b.y;
        assert.equal(overlap, false, `分组 grp-${gi} 内 ${a.id} 与 ${b.id} 重叠`);
      }
    }
  }
});

test('[MCP] miyoo_remove：删板前先定桩幸存的未落盘画板坐标，杜绝多米诺移位', async t => {
  const { project, call } = await setupWorkspace(t, 'miyoo-remove-pin-');
  await writeFile(path.join(project, 'canvas/canvas.json'), JSON.stringify({
    schema: SCHEMA_VERSION,
    groups: [{ id: 'g1', title: '流程', kind: 'flow' }],
    pages: [],
    scenes: [
      { id: 'b1', title: '一', parent: 'g1', source: { kind: 'placeholder' }, device: 'phone' },
      { id: 'b2', title: '二', parent: 'g1', source: { kind: 'placeholder' }, device: 'phone' },
    ],
    links: [],
  }, null, 2));
  await writeFile(path.join(project, 'canvas/layout.json'), JSON.stringify({
    schema: SCHEMA_VERSION,
    nodes: {},
  }, null, 2));

  await call('miyoo_remove', { id: 'b1', targetType: 'board' });
  const layout = await readJson(path.join(project, 'canvas/layout.json'));
  assert.equal(layout.nodes.b1, undefined);
  assert.deepEqual(layout.nodes.b2, { x: 550, y: 0 }, '幸存画板 b2 应固化为删前真实坐标而非左移到 0');
});

test('[隔离] miyoo_upsert_board：MIYOO_PROFILE 误指业务仓内时拒绝写入 layout-write-journal.json', async t => {
  const { project, call } = await setupWorkspace(t, 'miyoo-journal-inside-repo-');
  const insideRepoProfile = path.join(project, '.unsafe-profile');
  const oldProfile = process.env.MIYOO_PROFILE;
  process.env.MIYOO_PROFILE = insideRepoProfile;
  t.after(() => {
    if (oldProfile === undefined) delete process.env.MIYOO_PROFILE;
    else process.env.MIYOO_PROFILE = oldProfile;
  });

  await writeFile(path.join(project, 'canvas/canvas.json'), JSON.stringify({
    schema: SCHEMA_VERSION,
    groups: [{ id: 'g1', title: '流程', kind: 'flow' }],
    pages: [],
    scenes: [],
    links: [],
  }, null, 2));

  const res = await call('miyoo_upsert_board', {
    boardId: 'safe-board-1',
    title: '安全校验画板',
    parent: 'g1',
  });
  assert.equal(res.board.id, 'safe-board-1');

  await assert.rejects(
    readFile(path.join(insideRepoProfile, 'layout-write-journal.json'), 'utf8'),
    err => err.code === 'ENOENT',
    '严禁在业务仓内创建或写入 layout-write-journal.json',
  );
});

