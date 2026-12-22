import assert from 'node:assert/strict';
import test from 'node:test';
import { SCHEMA_VERSION } from '@miyoo/schema';
import { computeLayoutAvoidance, mergeSectionAutoExpand, resolveLocalAvoidance, resolveSectionAvoidance } from '../../src/canvas/board-avoidance.mjs';
import {
  commitPropertyHistory,
  executePropertyCommit,
  executePropertyRestore,
  planPropertyRestore,
} from '../../src/canvas/property-history.mjs';
import { createSceneModel } from '../../src/workspace/scene-model.mjs';

test('[业务] 局部避让：变宽向右顺推并级联，变高向下顺推，未遮挡行/分组及左侧/上方保持不动', () => {
  const boards = [
    { id: 'left', x: 0, y: 100, w: 300, h: 400 },
    { id: 'target', x: 460, y: 100, w: 390, h: 844 },
    { id: 'right-1', x: 920, y: 100, w: 390, h: 844 },
    { id: 'right-2', x: 1380, y: 100, w: 390, h: 844 },
    { id: 'below', x: 460, y: 1040, w: 390, h: 600 },
    { id: 'other-row', x: 1800, y: 1200, w: 390, h: 400 },
    { id: 'other-group-row', x: 0, y: 1800, w: 390, h: 400 },
  ];

  // target 从 390×844 变为 768×1024：右侧与下方均侵入 < 48px 安全间距
  const wide = resolveLocalAvoidance(boards, [{ id: 'target', w: 768, h: 1024 }]);
  // right-1 原距 920 - (460 + 390) = 70px（<=160），推至 460 + 768 + 70 = 1298
  // right-2 原距 1380 - (920 + 390) = 70px，级联推至 1298 + 390 + 70 = 1758
  // below 原距 1040 - (100 + 844 + 44) = 52px（<=120），推至 100 + 1024 + 44 + 52 = 1220
  assert.deepEqual(wide.positions, {
    'right-1': { x: 1298, y: 100 },
    'right-2': { x: 1758, y: 100 },
    below: { x: 460, y: 1220 },
  });
  assert.equal(wide.movedIds.includes('left'), false);
  assert.equal(wide.movedIds.includes('other-row'), false);
  assert.equal(wide.movedIds.includes('other-group-row'), false);

  // target 改小时邻居保持原地不动，不自动吸回
  const shrunk = resolveLocalAvoidance(boards, [{ id: 'target', w: 320, h: 640 }]);
  assert.deepEqual(shrunk, { positions: {}, before: {}, movedIds: [] });
});

test('[业务] 局部避让支持多画板同时变大（为 #51 批量改尺寸预留）', () => {
  const boards = [
    { id: 'a', x: 0, y: 0, w: 390, h: 844 },
    { id: 'b', x: 550, y: 0, w: 390, h: 844 },
    { id: 'c', x: 1100, y: 0, w: 390, h: 844 },
  ];
  // a 和 b 同时变为 768×1024（两者各自保持原位且把 c 往右推，a 还把 b 推开或 b 作为 fixed 保留由多选调用方/算法处理）
  // 单行场景中 a(0, 768) 固定、c(1100) 非 fixed：b 变宽后从 550+768=1318 挡住 c
  const res = resolveLocalAvoidance(boards, [
    { id: 'a', w: 500, h: 844 },
    { id: 'b', w: 768, h: 1024 },
  ]);
  assert.deepEqual(res.positions, {
    c: { x: 550 + 768 + 160, y: 0 },
  });
});

function createMemoryHarness(initialCanvas, initialLayout, devices = {}) {
  const state = {
    data: {
      canvas: structuredClone(initialCanvas),
      view: structuredClone(initialCanvas),
      layout: structuredClone(initialLayout),
      devices,
      etags: { canvas: 'c-1', layout: 'l-1' },
    },
  };
  let seq = 1;
  async function patchDocument(kind, body, expectedEtag) {
    if (expectedEtag && expectedEtag !== state.data.etags[kind]) {
      return { ok: false, status: 409, diagnostics: [{ level: 'error', message: 'ETAG_CONFLICT' }] };
    }
    if (kind === 'canvas') {
      const next = structuredClone(state.data.canvas);
      if (body.defaults) {
        next.defaults ??= {};
        for (const [k, v] of Object.entries(body.defaults)) {
          if (v === null) delete next.defaults[k];
          else next.defaults[k] = v;
        }
        if (!Object.keys(next.defaults).length) delete next.defaults;
      }
      if (body.scene) {
        const target = next.scenes.find(s => s.id === body.scene);
        for (const [k, v] of Object.entries(body.changes)) {
          if (v === null) delete target[k];
          else if (k === 'context' && typeof v === 'object') {
            target.context ??= {};
            for (const [ck, cv] of Object.entries(v)) {
              if (cv === null) delete target.context[ck];
              else target.context[ck] = cv;
            }
            if (!Object.keys(target.context).length) delete target.context;
          } else target[k] = v;
        }
      }
      state.data = { ...state.data, canvas: next, view: next, etags: { ...state.data.etags, canvas: 'c-' + (++seq) } };
      return { ok: true, status: 200, data: structuredClone(next) };
    }
    if (kind === 'layout') {
      const next = structuredClone(state.data.layout);
      next.nodes ??= {};
      for (const [id, node] of Object.entries(body.nodes)) {
        if (node === null) delete next.nodes[id];
        else next.nodes[id] = { ...next.nodes[id], ...node };
      }
      state.data = { ...state.data, layout: next, etags: { ...state.data.etags, layout: 'l-' + (++seq) } };
      return { ok: true, status: 200, data: structuredClone(next) };
    }
    throw new Error('unsupported kind: ' + kind);
  }
  return { state, patchDocument };
}

test('[撤销] 改尺寸触发局部避让并写入单条复合撤销记录：一步撤销/重做同步还原尺寸与邻居位移（含未定位板 null）', async () => {
  const initialCanvas = {
    groups: [{ id: 'g1', kind: 'flow', title: '流程' }],
    pages: [],
    scenes: [
      { id: 'b1', parent: 'g1', source: { kind: 'placeholder' } },
      { id: 'b2', parent: 'g1', source: { kind: 'placeholder' } },
      { id: 'other', parent: 'g1', device: 'iphone-14', source: { kind: 'placeholder' } },
    ],
    links: [{ id: 'l1', from: 'b1', to: 'b2' }],
  };
  // b1 手工在 (0,0)，b2 未定位（同流右排落在 x = 390 + 160 = 550），other 位于另一行保持静止
  const initialLayout = { nodes: { g1: { x: 24, y: 72 }, b1: { x: 0, y: 0 }, other: { x: 0, y: 1200 } } };
  const initialModel = createSceneModel(initialCanvas, initialLayout, {});
  const initialB2 = initialModel.boards.get('b2');
  assert.equal(initialB2.placed, undefined);

  const { state, patchDocument } = createMemoryHarness(initialCanvas, initialLayout);
  let history = { past: [], future: [] };

  // 将 b1 改为 desktop (1440×900)，会推开自动摆放的 b2，但不影响另一行的 other (0, 1200)
  const commitRes = await executePropertyCommit({
    data: state.data,
    patchDocument,
    target: { scene: 'b1' },
    changes: { device: 'desktop' },
    base: { item: state.data.canvas.scenes[0], etag: state.data.etags.canvas },
    order: 1,
  });
  assert.equal(commitRes.ok, true);
  assert.ok(commitRes.entry?.layout, '应记录连带的局部避让位移');
  history = commitPropertyHistory(history, commitRes.entry);

  assert.equal(state.data.canvas.scenes[0].device, 'desktop');
  assert.ok(state.data.layout.nodes.b2.x > 1440);
  assert.deepEqual(state.data.layout.nodes.other, { x: 0, y: 1200 });

  // 一步撤销：同时恢复 b1 的 device=null 与 b2 在 layout.json 中的缺省状态（删除节点回到 null）
  const undoRes = await executePropertyRestore({ entry: history.past.at(-1), data: state.data, patchDocument, redo: false });
  assert.equal(undoRes.ok, true);
  history = commitPropertyHistory(history, history.past.at(-1), false, 2);

  assert.equal(state.data.canvas.scenes[0].device, undefined);
  assert.equal(Object.hasOwn(state.data.layout.nodes, 'b2'), false);

  // 一步重做：再次恢复 desktop 与推开后的 b2 位置
  const redoRes = await executePropertyRestore({ entry: history.future.at(-1), data: state.data, patchDocument, redo: true });
  assert.equal(redoRes.ok, true);
  assert.equal(state.data.canvas.scenes[0].device, 'desktop');
  assert.ok(state.data.layout.nodes.b2.x > 1440);
});

test('[撤销] 设为画布默认同步更新跟随板并避让邻居、保留独立覆盖板，支持一步撤销；外部修改布局后安全中止撤销', async () => {
  const initialCanvas = {
    groups: [{ id: 'g1', kind: 'flow', title: '流程' }],
    pages: [],
    scenes: [
      { id: 'b1', parent: 'g1', device: 'tablet', source: { kind: 'placeholder' } },
      { id: 'follow', parent: 'g1', source: { kind: 'placeholder' } },
      { id: 'neighbor', parent: 'g1', source: { kind: 'placeholder' } },
      { id: 'custom', parent: 'g1', device: 'iphone-se', source: { kind: 'placeholder' } },
    ],
  };
  const initialLayout = {
    nodes: {
      b1: { x: 0, y: 0 },
      follow: { x: 1000, y: 0 },
      neighbor: { x: 1500, y: 0 },
      custom: { x: 0, y: 1300 },
    },
  };
  const { state, patchDocument } = createMemoryHarness(initialCanvas, initialLayout);

  // 点击「设为画布默认」把 b1(tablet 768×1024) 设为默认并清除 b1 自身覆盖
  const commitRes = await executePropertyCommit({
    data: state.data,
    patchDocument,
    target: { scene: 'b1' },
    changes: { device: null },
    defaultsPatch: { device: 'tablet', orientation: null },
    base: { item: state.data.canvas.scenes[0], etag: state.data.etags.canvas },
    order: 10,
  });
  assert.equal(commitRes.ok, true);
  assert.equal(state.data.canvas.defaults.device, 'tablet');
  assert.equal(state.data.canvas.scenes[0].device, undefined);
  assert.equal(state.data.canvas.scenes.find(s => s.id === 'custom').device, 'iphone-se');

  const modelAfter = createSceneModel(state.data.canvas, state.data.layout, {});
  assert.deepEqual([modelAfter.boards.get('follow').w, modelAfter.boards.get('follow').h], [768, 1024]);
  assert.deepEqual([modelAfter.boards.get('custom').w, modelAfter.boards.get('custom').h], [375, 667]);
  assert.ok(state.data.layout.nodes.neighbor.x >= 1000 + 768 + 48, 'follow 变大后应推开 neighbor');

  // 若外部拖动修改了 neighbor 位置，planPropertyRestore 应安全拒绝，不覆盖外部修改
  const drifted = structuredClone(state.data);
  drifted.layout.nodes.neighbor.x = 2600;
  assert.deepEqual(planPropertyRestore(commitRes.entry, drifted, false), { ok: false, reason: 'stale' });

  // 正常一步撤销：恢复 defaults、b1 独立设备、follow 原尺寸及 neighbor 原位置
  const undoRes = await executePropertyRestore({ entry: commitRes.entry, data: state.data, patchDocument, redo: false });
  assert.equal(undoRes.ok, true);
  assert.equal(state.data.canvas.defaults, undefined);
  assert.equal(state.data.canvas.scenes[0].device, 'tablet');
  assert.equal(state.data.layout.nodes.neighbor.x, 1500);
});

test('[业务] computeLayoutAvoidance 忽略纯缩小改动与无关布局计算', () => {
  const beforeCanvas = {
    groups: [{ id: 'g1', kind: 'flow' }],
    scenes: [
      { id: 'a', parent: 'g1', device: 'desktop' },
      { id: 'b', parent: 'g1', device: 'phone' },
    ],
  };
  const afterCanvas = {
    groups: [{ id: 'g1', kind: 'flow' }],
    scenes: [
      { id: 'a', parent: 'g1', device: 'phone' },
      { id: 'b', parent: 'g1', device: 'phone' },
    ],
  };
  const layout = { nodes: { a: { x: 0, y: 0 }, b: { x: 1600, y: 0 } } };
  assert.deepEqual(computeLayoutAvoidance({ beforeCanvas, afterCanvas, layout }), { after: {}, before: {}, movedIds: [] });
});

test('[业务] 纯变宽不会把右下角邻居错误向下推乱，全自动排布容器不写入硬编码避让坐标', () => {
  const boards = [
    { id: 'a', x: 0, y: 0, w: 390, h: 844 },
    { id: 'b', x: 550, y: 900, w: 390, h: 844 },
  ];
  const res = resolveLocalAvoidance(boards, [{ id: 'a', w: 1440, h: 844 }]);
  assert.equal(res.positions.b.y, 900, '高度未增加时应保持右下角邻居原有行 Y 坐标');
  assert.ok(res.positions.b.x >= 1440 + 48, '应向右推开以避免水平重叠');

  const beforeCanvas = {
    groups: [{ id: 'g1', kind: 'flow' }],
    scenes: [
      { id: 'a', parent: 'g1', device: 'tablet' },
      { id: 'b', parent: 'g1' },
      { id: 'c', parent: 'g1' },
    ],
  };
  const afterCanvas = {
    groups: [{ id: 'g1', kind: 'flow', defaults: { device: 'tablet' } }],
    scenes: [
      { id: 'a', parent: 'g1' },
      { id: 'b', parent: 'g1' },
      { id: 'c', parent: 'g1' },
    ],
  };
  assert.deepEqual(
    computeLayoutAvoidance({ beforeCanvas, afterCanvas, layout: { schema: 'miyoo/0', nodes: {} } }),
    { after: {}, before: {}, movedIds: [] },
  );
});

test('[业务] mergeSectionAutoExpand 外扩自身 Section 并推开重叠兄弟分组，不冲突对象保持原地', () => {
  const beforeCanvas = {
    schema: 'miyoo/0',
    groups: [
      { id: 'sc-main', title: '主场景', kind: 'flow' },
      { id: 'sec-a', title: 'A组', kind: 'section', nav: false, parent: 'sc-main' },
      { id: 'sec-b', title: 'B组', kind: 'section', nav: false, parent: 'sc-main' },
    ],
    pages: [{ id: 'p-in-b', title: 'B子页', parent: 'sec-b' }],
    scenes: [
      { id: 'a1', parent: 'sec-a', device: 'phone' },
      { id: 'b1', parent: 'p-in-b', device: 'phone' },
      { id: 'free-far', parent: 'sc-main', device: 'phone' },
    ],
  };
  const afterCanvas = structuredClone(beforeCanvas);
  afterCanvas.scenes.find(s => s.id === 'a1').device = 'desktop'; // 390x844 -> 1440x900

  const beforeLayout = {
    schema: 'miyoo/0',
    nodes: {
      'sc-main': { x: 0, y: 0 },
      'sec-a': { x: 0, y: 0, w: 590, h: 1088 },
      a1: { x: 100, y: 144 },
      'sec-b': { x: 700, y: 0, w: 590, h: 1088 },
      'p-in-b': { x: 100, y: 144 },
      b1: { x: 0, y: 0 },
      'free-far': { x: 3500, y: 0 },
    },
  };

  const expanded = mergeSectionAutoExpand({
    beforeLayout,
    afterCanvas,
    afterNodes: {},
    beforeNodes: {},
  });

  // sec-a 应外扩到 w = 100 + 1440 + 100 = 1640, h = 144 + 900 + 100 = 1144
  assert.equal(expanded.after['sec-a'].w, 1640);
  assert.equal(expanded.after['sec-a'].h, 1144);
  assert.deepEqual(expanded.before['sec-a'], { x: 0, y: 0, w: 590, h: 1088 });
  // 右侧重叠兄弟 sec-b 沿 X 轴顺推开并保持原净距 110px（700 - 590），不冲突对象与子板相对坐标不变
  assert.deepEqual(expanded.after['sec-b'], { x: 1640 + 110, y: 0, w: 590, h: 1088 });
  assert.deepEqual(expanded.before['sec-b'], { x: 700, y: 0, w: 590, h: 1088 });
  assert.equal(Object.hasOwn(expanded.after, 'free-far'), false, '不冲突对象应保持 0px 位移');
  assert.equal(Object.hasOwn(expanded.after, 'p-in-b'), false);
  assert.equal(Object.hasOwn(expanded.after, 'b1'), false);

  // 直接校验 resolveSectionAvoidance 对垂直重叠下推（供手动建组等场景显式调用）
  const vCanvas = {
    schema: 'miyoo/0',
    defaults: { device: { w: 200, h: 300 } },
    groups: [
      { id: 's-top', title: '上', kind: 'section', nav: false },
      { id: 's-bot', title: '下', kind: 'section', nav: false },
    ],
    scenes: [],
  };
  const vLayout = {
    schema: 'miyoo/0',
    nodes: {
      's-top': { x: 0, y: 0, w: 400, h: 300 },
      's-bot': { x: 0, y: 260, w: 400, h: 300 },
    },
  };
  const vModel = createSceneModel(vCanvas, vLayout, {});
  const vRes = resolveSectionAvoidance({
    model: vModel,
    existingNodes: vLayout.nodes,
    seedSectionIds: ['s-top'],
    beforeNodes: {},
    afterNodes: {},
  });
  assert.deepEqual(vRes.movedIds, ['s-bot']);
  assert.equal(vRes.after['s-bot'].y, 300 + 44 + 48, '垂直冲突应向下推开并留出标题带与 48px 安全距');
});

test('[业务] mergeSectionAutoExpand：画板下移撑大显式 Section → 纵向级联下推兄弟 Section 并可一步撤销（#195）', () => {
  const canvas = {
    schema: SCHEMA_VERSION,
    defaults: { device: { w: 390, h: 844 } },
    groups: [
      { id: 'sc-main', title: '主场景', kind: 'flow' },
      { id: 'sec-top', title: '上组', kind: 'section', nav: false, parent: 'sc-main' },
      { id: 'sec-bot', title: '下组', kind: 'section', nav: false, parent: 'sc-main' },
    ],
    scenes: [
      { id: 'b-top', parent: 'sec-top' },
      { id: 'b-bot', parent: 'sec-bot' },
    ],
  };
  const beforeLayout = {
    schema: SCHEMA_VERSION,
    nodes: {
      'sc-main': { x: 0, y: 0 },
      'sec-top': { x: 0, y: 0, w: 590, h: 1088 },
      'b-top': { x: 100, y: 144 },
      'sec-bot': { x: 0, y: 1200, w: 590, h: 1088 },
      'b-bot': { x: 100, y: 144 },
    },
  };

  // 将 b-top 在 sec-top 内向下拖动 400px，撑大 sec-top 底部边界并压到 sec-bot
  const expanded = mergeSectionAutoExpand({
    beforeLayout,
    afterCanvas: canvas,
    beforeNodes: { 'b-top': { x: 100, y: 144 } },
    afterNodes: { 'b-top': { x: 100, y: 544 } },
  });

  // sec-top 外扩：544 + 844 + 100 = 1488
  assert.equal(expanded.after['sec-top'].h, 1488);
  assert.deepEqual(expanded.before['sec-top'], { x: 0, y: 0, w: 590, h: 1088 });
  // sec-bot 被纵向级联下推且记录完整 before/after 供单次 moveNodes 原子提交与一步撤销
  assert.ok(expanded.after['sec-bot'].y > 1488, `sec-bot 应被下推至 sec-top 下方，实际 y=${expanded.after['sec-bot'].y}`);
  assert.deepEqual(expanded.before['sec-bot'], { x: 0, y: 1200, w: 590, h: 1088 });
  assert.deepEqual(expanded.before['b-top'], { x: 100, y: 144 });
  assert.deepEqual(expanded.after['b-top'], { x: 100, y: 544 });

  // 按单次 moveNodes 记录的 before 快照回退，验证可一步完整撤销
  const restored = { ...beforeLayout.nodes };
  for (const id of Object.keys(expanded.after)) restored[id] = expanded.before[id];
  assert.deepEqual(restored, beforeLayout.nodes);
});
