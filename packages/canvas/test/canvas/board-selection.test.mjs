import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { loadBundledModule } from '../helpers/esbuild-test-helper.mjs';
import { createSceneModel } from '../../src/workspace/scene-model.mjs';
import {
  alignBoards,
  boardArrangement,
  boardSpacing,
  boardsInMarquee,
  distributeBoards,
  groupBounds,
  marqueeRect,
  mergeMarqueeSelection,
  nearestGroupDelta,
  normalizeSelection,
  resolveAlignedOverlaps,
  sameSelection,
  screenRectToWorld,
  selectSingleBoard,
  snapGroupDrag,
  spaceBoards,
  toggleBoardSelection,
} from '../../src/canvas/board-selection.mjs';
import {
  commitPropertyHistory,
  executeBatchDelete,
  executeBatchPropertyCommit,
  executePropertyRestore,
  planPropertyRestore,
  restoredSceneIds,
} from '../../src/canvas/property-history.mjs';
import {
  initialInspectorState,
  selectBoardInspectorState,
} from '../../src/workspace/inspector-state.mjs';

function applySceneChanges(target, changes) {
  for (const [k, v] of Object.entries(changes)) {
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
      if (body.op === 'deleteScenes') {
        const idSet = new Set(body.ids);
        next.scenes = (next.scenes ?? []).filter(s => !idSet.has(s.id));
        for (const s of next.scenes) {
          if (idSet.has(s.variantOf)) delete s.variantOf;
        }
        next.links = (next.links ?? []).filter(l => !idSet.has(l.from) && !idSet.has(l.to));
      } else if (body.op === 'restoreScenes') {
        next.scenes ??= [];
        for (const entry of [...body.scenes].sort((a, b) => a.index - b.index)) {
          next.scenes.splice(Math.min(entry.index, next.scenes.length), 0, structuredClone(entry.item));
        }
        if (body.links?.length) {
          next.links ??= [];
          for (const entry of [...body.links].sort((a, b) => a.index - b.index)) {
            next.links.splice(Math.min(entry.index, next.links.length), 0, structuredClone(entry.item));
          }
        }
        for (const v of body.variants ?? []) {
          const target = next.scenes.find(s => s.id === v.id);
          if (target) target.variantOf = v.variantOf;
        }
      } else if (Array.isArray(body.scenes)) {
        for (const { scene, changes } of body.scenes) {
          const target = next.scenes.find(s => s.id === scene);
          if (!target) return { ok: false, status: 404, diagnostics: [{ level: 'error', message: 'NOT_FOUND' }] };
          applySceneChanges(target, changes);
        }
      } else if (body.scene) {
        const target = next.scenes.find(s => s.id === body.scene);
        if (!target) return { ok: false, status: 404, diagnostics: [{ level: 'error', message: 'NOT_FOUND' }] };
        applySceneChanges(target, body.changes);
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

test('[业务] 框选命中算法与摄像机反算准确识别多选画板（含标题区与追加框选）', () => {
  const boards = [
    { id: 'a', x: 0, y: 0, w: 390, h: 844 },
    { id: 'b', x: 550, y: 0, w: 390, h: 844 },
    { id: 'c', x: 0, y: 1000, w: 390, h: 844 },
  ];
  const camera = { x: 100, y: 80, zoom: 0.5 };
  const screenBox = marqueeRect({ x: 400, y: 100 }, { x: 250, y: 260 });
  assert.deepEqual(screenBox, { left: 250, top: 100, right: 400, bottom: 260, width: 150, height: 160 });

  const worldBox = screenRectToWorld(screenBox, camera);
  assert.deepEqual(worldBox, { left: 300, top: 40, right: 600, bottom: 360 });
  assert.deepEqual(boardsInMarquee(boards, worldBox), ['a', 'b']);

  const pointWorld = screenRectToWorld(marqueeRect({ x: 150, y: 150 }, { x: 150, y: 150 }), camera);
  assert.deepEqual(boardsInMarquee(boards, pointWorld), []);

  assert.deepEqual(boardsInMarquee(boards, { left: 10, top: -20, right: 50, bottom: -5 }, { heading: 0 }), []);
  assert.deepEqual(boardsInMarquee(boards, { left: 10, top: -20, right: 50, bottom: -5 }, { heading: 30 }), ['a']);

  assert.deepEqual(mergeMarqueeSelection(['c', 'a'], ['a', 'b'], { additive: true }), ['c', 'a', 'b']);
  assert.deepEqual(mergeMarqueeSelection(['c', 'a'], ['b'], { additive: false }), ['b']);
});

test('[业务] Shift 加选/反选与单选/归一状态机，以及多选自动展开批量属性面板状态', () => {
  const valid = new Set(['a', 'b', 'c']);
  assert.deepEqual(normalizeSelection(['b', 'b', '', 'ghost', 'a'], valid), ['b', 'a']);
  assert.equal(sameSelection(['a', 'b'], ['a', 'b']), true);
  assert.equal(sameSelection(['a', 'b'], ['b', 'a']), false);

  let sel = selectSingleBoard('a', valid);
  assert.deepEqual(sel, ['a']);
  sel = toggleBoardSelection(sel, 'b', valid);
  assert.deepEqual(sel, ['a', 'b']);
  sel = toggleBoardSelection(sel, 'a', valid);
  assert.deepEqual(sel, ['b']);
  sel = toggleBoardSelection(sel, 'c', valid);
  assert.deepEqual(sel, ['b', 'c']);

  let panel = initialInspectorState({ pinned: false, hasBoard: true });
  panel = selectBoardInspectorState(panel, { id: 'b', count: 1, mode: 'preview', user: true });
  assert.equal(panel.open, false);

  panel = selectBoardInspectorState(panel, { id: null, count: 2, mode: 'preview', user: true });
  assert.deepEqual(panel, { pinned: false, open: true, showingBoard: true });

  panel = selectBoardInspectorState(panel, { id: 'b', count: 1, mode: 'preview', user: true });
  assert.equal(panel.open, false);

  panel = selectBoardInspectorState(panel, { id: null, count: 0, mode: 'preview', user: true });
  assert.equal(panel.open, false);
});

test('[业务] 多选同步平移保持相对位置、吸附对齐外部画板并防止碰撞穿透', () => {
  const selected = [
    { id: 'a', x: 0, y: 0, w: 300, h: 400 },
    { id: 'b', x: 350, y: 50, w: 300, h: 400 },
  ];
  const bounds = groupBounds(selected);
  assert.deepEqual({ x: bounds.x, y: bounds.y, w: bounds.w, h: bounds.h }, { x: 0, y: 0, w: 650, h: 450 });

  const peers = [{ id: 'p', x: 200, y: 700, w: 300, h: 400 }];
  const dragged = snapGroupDrag(selected, selected[0], { x: 199, y: 100 }, peers, 1, true);
  assert.equal(dragged.positionsById.a.x, 200);
  assert.equal(dragged.positionsById.b.x, 550);
  assert.equal(dragged.positionsById.b.y - dragged.positionsById.a.y, 50);
  assert.ok(dragged.alignment.some(line => line.axis === 'x' && line.value === 200));

  const clamped = nearestGroupDelta({ x: 200, y: 550 }, selected, peers, true);
  const movedA = { ...selected[0], x: selected[0].x + clamped.x, y: selected[0].y + clamped.y };
  const movedB = { ...selected[1], x: selected[1].x + clamped.x, y: selected[1].y + clamped.y };
  assert.ok(movedB.x - movedA.x === 350 && movedB.y - movedA.y === 50);
  const p = peers[0];
  const noOverlapWithPeer = m => (
    m.x + m.w + 48 <= p.x || p.x + p.w + 48 <= m.x ||
    m.y + m.h + 44 + 48 <= p.y || p.y + p.h + 44 + 48 <= m.y
  );
  assert.ok(noOverlapWithPeer(movedA) && noOverlapWithPeer(movedB));
});

test('[业务] 6 向对齐与 2 向等距分布纯算法正确，≤2 画板分布无破坏且交叉重叠自动避让', () => {
  const boards = [
    { id: 'b1', x: 10, y: 20, w: 100, h: 200 },
    { id: 'b2', x: 260, y: 100, w: 140, h: 300 },
    { id: 'b3', x: 600, y: 60, w: 200, h: 100 },
  ];
  assert.deepEqual(alignBoards(boards, 'left'), { b1: { x: 10, y: 20 }, b2: { x: 10, y: 100 }, b3: { x: 10, y: 60 } });
  assert.deepEqual(alignBoards(boards, 'right'), { b1: { x: 700, y: 20 }, b2: { x: 660, y: 100 }, b3: { x: 600, y: 60 } });
  assert.deepEqual(alignBoards(boards, 'center-x'), { b1: { x: 355, y: 20 }, b2: { x: 335, y: 100 }, b3: { x: 305, y: 60 } });
  assert.deepEqual(alignBoards(boards, 'top'), { b1: { x: 10, y: 20 }, b2: { x: 260, y: 20 }, b3: { x: 600, y: 20 } });
  assert.deepEqual(alignBoards(boards, 'bottom'), { b1: { x: 10, y: 200 }, b2: { x: 260, y: 100 }, b3: { x: 600, y: 300 } });
  assert.deepEqual(alignBoards(boards, 'center-y'), { b1: { x: 10, y: 110 }, b2: { x: 260, y: 60 }, b3: { x: 600, y: 160 } });

  const leftAligned = resolveAlignedOverlaps(alignBoards(boards, 'left'), boards, boards, 'left');
  assert.equal(leftAligned.b1.x, 10);
  assert.equal(leftAligned.b2.x, 10);
  assert.equal(leftAligned.b3.x, 10);
  assert.ok(leftAligned.b3.y >= leftAligned.b1.y + 200 + 44 + 48);
  assert.ok(leftAligned.b2.y >= leftAligned.b3.y + 100 + 44 + 48);

  assert.deepEqual(distributeBoards(boards, 'horizontal'), {
    b1: { x: 10, y: 20 },
    b2: { x: 285, y: 100 },
    b3: { x: 600, y: 60 },
  });

  const stacked = [
    { id: 'v1', x: 0, y: 0, w: 100, h: 100 },
    { id: 'v2', x: 0, y: 150, w: 100, h: 100 },
    { id: 'v3', x: 0, y: 500, w: 100, h: 100 },
  ];
  assert.deepEqual(distributeBoards(stacked, 'vertical'), {
    v1: { x: 0, y: 0 },
    v2: { x: 0, y: 250 },
    v3: { x: 0, y: 500 },
  });

  assert.deepEqual(distributeBoards(boards.slice(0, 2), 'horizontal'), {});
  assert.deepEqual(distributeBoards([], 'vertical'), {});
});

test('[撤销] 批量修改设备尺寸触发多画板局部避让无重叠，并支持 Cmd+Z 一步完整撤销与重做', async () => {
  const initialCanvas = {
    groups: [{ id: 'g1', kind: 'flow', title: '主流程' }],
    pages: [],
    scenes: [
      { id: 's1', group: 'g1', title: '第一页', status: 'design', source: { kind: 'url', url: 'http://localhost:3000/1' }, device: 'phone' },
      { id: 's2', group: 'g1', title: '第二页', status: 'design', source: { kind: 'url', url: 'http://localhost:3000/2' }, device: 'phone' },
      { id: 's3', group: 'g1', title: '第三页', status: 'design', source: { kind: 'url', url: 'http://localhost:3000/3' }, device: 'phone' },
    ],
  };
  const initialLayout = { nodes: { s1: { x: 0, y: 0 }, s2: { x: 550, y: 0 } } };
  const harness = createMemoryHarness(initialCanvas, initialLayout);

  const commit = await executeBatchPropertyCommit({
    data: harness.state.data,
    patchDocument: harness.patchDocument,
    updates: [
      { scene: 's1', changes: { device: 'tablet' } },
      { scene: 's2', changes: { device: 'tablet' } },
    ],
    order: 10,
  });
  assert.equal(commit.ok, true);
  assert.equal(commit.entry.kind, 'batchUpdate');

  const modelAfter = createSceneModel(harness.state.data.view, harness.state.data.layout, harness.state.data.devices);
  const b1 = modelAfter.boards.get('s1');
  const b2 = modelAfter.boards.get('s2');
  const b3 = modelAfter.boards.get('s3');
  assert.ok(b2.x >= b1.x + b1.w + 48, `s2(${b2.x}) 避让 s1(${b1.x}+${b1.w})`);
  assert.ok(b3.x >= b2.x + b2.w + 48, `s3(${b3.x}) 避让 s2(${b2.x}+${b2.w})`);

  let stack = commitPropertyHistory({ past: [], future: [] }, commit.entry);
  const undo = await executePropertyRestore({ entry: commit.entry, data: harness.state.data, patchDocument: harness.patchDocument, redo: false });
  assert.equal(undo.ok, true);
  stack = commitPropertyHistory(stack, commit.entry, false, 11);
  assert.equal(harness.state.data.canvas.scenes[0].device, 'phone');
  assert.equal(harness.state.data.canvas.scenes[1].device, 'phone');
  assert.equal(Object.hasOwn(harness.state.data.layout.nodes, 's3'), false);

  const redo = await executePropertyRestore({ entry: stack.future.at(-1), data: harness.state.data, patchDocument: harness.patchDocument, redo: true });
  assert.equal(redo.ok, true);
  assert.equal(harness.state.data.canvas.scenes[0].device, 'tablet');
  assert.equal(harness.state.data.canvas.scenes[1].device, 'tablet');
  assert.ok(Number.isFinite(harness.state.data.layout.nodes.s3?.x));
});

test('[撤销] 批量删除单/多画板清理连线与坐标，Cmd+Z 一步恢复全部画板、连线、变体引用及原始顺序', async () => {
  const cases = [
    {
      name: '单画板 (#143)',
      scenes: [
        { id: 's1', group: 'g1', title: 'S1', device: 'phone' },
        { id: 's2', group: 'g1', title: 'S2', device: 'phone', variantOf: 's1' },
      ],
      links: [{ id: 'l1', from: 's1', to: 's2' }],
      nodes: { s1: { x: 40, y: 80 }, s2: { x: 600, y: 80 } },
      deleteIds: ['s1'],
      order: 30,
      remainingIds: ['s2'],
      remainingNodes: { s2: { x: 600, y: 80 } },
      restoredIds: ['s1', 's2'],
      restoredLinkIds: ['l1'],
      variantIndex: 1,
      variantOf: 's1',
      checkStale: false,
    },
    {
      name: '多画板',
      scenes: [
        { id: 's1', group: 'g1', title: '首页', status: 'design', source: { kind: 'url', url: 'http://localhost:3000/1' }, device: 'phone' },
        { id: 's2', group: 'g1', title: '列表', status: 'design', source: { kind: 'url', url: 'http://localhost:3000/2' }, device: 'phone' },
        { id: 's3', group: 'g1', title: '详情', status: 'design', source: { kind: 'url', url: 'http://localhost:3000/3' }, variantOf: 's2' },
      ],
      links: [
        { id: 'l1', from: 's1', to: 's2', kind: 'flow' },
        { id: 'l2', from: 's2', to: 's3', kind: 'back' },
      ],
      nodes: { s1: { x: 40, y: 80 }, s2: { x: 600, y: 80 }, s3: { x: 1160, y: 80 } },
      deleteIds: ['s1', 's2'],
      order: 20,
      remainingIds: ['s3'],
      remainingNodes: { s3: { x: 1160, y: 80 } },
      restoredIds: ['s1', 's2', 's3'],
      restoredLinkIds: ['l1', 'l2'],
      variantIndex: 2,
      variantOf: 's2',
      checkStale: true,
    },
  ];

  for (const c of cases) {
    const initialCanvas = {
      groups: [{ id: 'g1', kind: 'flow', title: '流程' }],
      pages: [],
      scenes: c.scenes,
      links: c.links,
    };
    const harness = createMemoryHarness(initialCanvas, { nodes: c.nodes });

    const deleted = await executeBatchDelete({
      data: harness.state.data,
      patchDocument: harness.patchDocument,
      ids: c.deleteIds,
      order: c.order,
    });
    assert.equal(deleted.ok, true, c.name);
    assert.deepEqual(harness.state.data.canvas.scenes.map(s => s.id), c.remainingIds, c.name);
    assert.equal(harness.state.data.canvas.scenes[0].variantOf, undefined, c.name);
    assert.deepEqual(harness.state.data.canvas.links, [], c.name);
    assert.deepEqual(harness.state.data.layout.nodes, c.remainingNodes, c.name);

    assert.deepEqual(restoredSceneIds(deleted.entry, false), c.deleteIds, c.name);
    const undo = await executePropertyRestore({ entry: deleted.entry, data: harness.state.data, patchDocument: harness.patchDocument, redo: false });
    assert.equal(undo.ok, true, c.name);
    assert.deepEqual(harness.state.data.canvas.scenes.map(s => s.id), c.restoredIds, c.name);
    assert.equal(harness.state.data.canvas.scenes[c.variantIndex].variantOf, c.variantOf, c.name);
    assert.deepEqual(harness.state.data.canvas.links.map(l => l.id), c.restoredLinkIds, c.name);
    for (const id of c.deleteIds) {
      assert.deepEqual(harness.state.data.layout.nodes[id], c.nodes[id], c.name);
    }

    if (c.checkStale) {
      const conflict = await harness.patchDocument('canvas', { scene: 's1', changes: { title: '改动' } }, harness.state.data.etags.canvas);
      assert.equal(conflict.ok, true, c.name);
      assert.deepEqual(planPropertyRestore(deleted.entry, harness.state.data, true).reason, 'stale', c.name);
    }
  }
});

test('[业务] Delete/Backspace 批量删除快捷键遵守输入框焦点保护与辅助线优先规则', async () => {
  const { dispatchCanvasDeleteKeydown } = await loadBundledModule('src/review/review-tools.jsx', {
    shimReactDom: true,
    jsx: 'automatic',
  });

  const makeEl = (tag, matches = []) => {
    const set = new Set([tag, ...matches]);
    return {
      tagName: tag.toUpperCase(),
      localName: tag,
      isContentEditable: false,
      parentElement: null,
      matches: sel => sel.split(',').some(p => set.has(p.trim())),
      closest: sel => (set.has(sel) || sel.split(',').some(p => set.has(p.trim())) ? {} : null),
    };
  };
  const makeEvent = (key, target) => {
    let prevented = false;
    return {
      key,
      target,
      isComposing: false,
      repeat: false,
      metaKey: false,
      ctrlKey: false,
      altKey: false,
      get defaultPrevented() { return prevented; },
      preventDefault() { prevented = true; },
      composedPath: () => [target],
    };
  };

  let calls = 0;
  const div = makeEl('div');
  for (const key of ['Delete', 'Backspace']) {
    const ev = makeEvent(key, div);
    assert.equal(dispatchCanvasDeleteKeydown(ev, {
      active: true, mode: 'preview', hasGuideSelection: false, selectedCount: 2, onDelete: () => { calls++; },
    }), true);
    assert.equal(ev.defaultPrevented, true);
  }
  assert.equal(calls, 2);

  for (const el of [makeEl('input'), makeEl('textarea'), makeEl('div', ['[role="textbox"]'])]) {
    const ev = makeEvent('Backspace', el);
    assert.equal(dispatchCanvasDeleteKeydown(ev, {
      active: true, mode: 'preview', hasGuideSelection: false, selectedCount: 3, onDelete: () => { calls++; },
    }), false);
    assert.equal(ev.defaultPrevented, false);
  }
  assert.equal(dispatchCanvasDeleteKeydown(makeEvent('Delete', div), {
    active: true, mode: 'preview', hasGuideSelection: true, selectedCount: 2, onDelete: () => { calls++; },
  }), false);
  assert.equal(dispatchCanvasDeleteKeydown(makeEvent('Delete', div), {
    active: true, mode: 'preview', hasGuideSelection: false, selectedCount: 1, onDelete: () => { calls++; },
  }), false);
  assert.equal(dispatchCanvasDeleteKeydown(makeEvent('Delete', div), {
    active: true, mode: 'edit', hasGuideSelection: false, selectedCount: 2, onDelete: () => { calls++; },
  }), false);
  assert.equal(calls, 2);

  // 回归 #143：单选画板（canDeleteSingle: true）按 Delete / Backspace 触发删除，且可编辑元素仍受保护
  for (const key of ['Delete', 'Backspace']) {
    const ev = makeEvent(key, div);
    assert.equal(dispatchCanvasDeleteKeydown(ev, {
      active: true, mode: 'preview', hasGuideSelection: false, selectedCount: 1, canDeleteSingle: true, onDelete: () => { calls++; },
    }), true);
    assert.equal(ev.defaultPrevented, true);
  }
  assert.equal(calls, 4);

  const editableDiv = { ...makeEl('div'), isContentEditable: true };
  for (const el of [makeEl('input'), makeEl('textarea'), editableDiv, makeEl('div', ['[role="textbox"]'])]) {
    const ev = makeEvent('Backspace', el);
    assert.equal(dispatchCanvasDeleteKeydown(ev, {
      active: true, mode: 'preview', hasGuideSelection: false, selectedCount: 1, canDeleteSingle: true, onDelete: () => { calls++; },
    }), false);
    assert.equal(ev.defaultPrevented, false);
  }
  assert.equal(calls, 4);
});

test('[撤销] 单画板 executeBatchDelete 清理关联连线与坐标并支持一步撤销 (#143)', async () => {
  const initialCanvas = {
    groups: [{ id: 'g1', kind: 'flow', title: '主流程' }],
    pages: [],
    scenes: [
      { id: 's1', group: 'g1', title: 'S1', device: 'phone' },
      { id: 's2', group: 'g1', title: 'S2', device: 'phone', variantOf: 's1' },
    ],
    links: [{ id: 'l1', from: 's1', to: 's2' }],
  };
  const initialLayout = { nodes: { s1: { x: 40, y: 80 }, s2: { x: 600, y: 80 } } };
  const harness = createMemoryHarness(initialCanvas, initialLayout);

  const deleted = await executeBatchDelete({
    data: harness.state.data,
    patchDocument: harness.patchDocument,
    ids: ['s1'],
    order: 30,
  });
  assert.equal(deleted.ok, true);
  assert.deepEqual(harness.state.data.canvas.scenes.map(s => s.id), ['s2']);
  assert.equal(harness.state.data.canvas.scenes[0].variantOf, undefined);
  assert.deepEqual(harness.state.data.canvas.links, []);
  assert.deepEqual(harness.state.data.layout.nodes, { s2: { x: 600, y: 80 } });

  const undo = await executePropertyRestore({ entry: deleted.entry, data: harness.state.data, patchDocument: harness.patchDocument, redo: false });
  assert.equal(undo.ok, true);
  assert.deepEqual(harness.state.data.canvas.scenes.map(s => s.id), ['s1', 's2']);
  assert.equal(harness.state.data.canvas.scenes[1].variantOf, 's1');
  assert.deepEqual(harness.state.data.canvas.links.map(l => l.id), ['l1']);
  assert.deepEqual(harness.state.data.layout.nodes.s1, { x: 40, y: 80 });
});

test('BatchBoardProperties 渲染 6 向对齐 + 2 向分布（2 个画板置灰、3 个启用）且移除底部操作按钮栏', async () => {
  const { BatchBoardProperties } = await loadBundledModule('src/board/batch-board-properties.jsx', {
    shimReactDom: true,
    jsx: 'automatic',
  });
  const canvas = {
    groups: [{ id: 'g1', kind: 'flow', title: 'G' }],
    pages: [],
    scenes: [
      { id: 's1', group: 'g1', title: 'S1', device: 'phone' },
      { id: 's2', group: 'g1', title: 'S2', device: 'tablet' },
      { id: 's3', group: 'g1', title: 'S3', device: 'phone' },
    ],
  };
  const model = createSceneModel(canvas, { nodes: {} }, {});
  const noopHistory = { pending: false, saveBatch: async () => ({ ok: true }), removeBatch: async () => ({ ok: true }), report: () => {} };
  const noopMoves = { pending: false, position: () => null, moveBatch: async () => {}, etag: 'l-1' };

  const html2 = renderToStaticMarkup(React.createElement(BatchBoardProperties, {
    data: { canvas, devices: {} },
    selectedIds: ['s1', 's2'],
    boards: model.boards,
    history: noopHistory,
    boardMoves: noopMoves,
    canMoveBoards: true,
  }));
  assert.match(html2, /data-batch-arrange="left"/);
  assert.match(html2, /<button(?=[^>]*data-batch-arrange="horizontal")(?=[^>]*(?:disabled=""|aria-disabled="true"))[^>]*>/);
  assert.match(html2, /<button(?=[^>]*data-batch-arrange="vertical")(?=[^>]*(?:disabled=""|aria-disabled="true"))[^>]*>/);
  assert.equal(html2.includes('混合设备'), true);
  assert.match(html2, /placeholder="混合"/);
  assert.doesNotMatch(html2, /data-batch-delete/);
  assert.doesNotMatch(html2, /data-batch-group/);
  assert.doesNotMatch(html2, /ui-board-batch-actions/);

  const html3 = renderToStaticMarkup(React.createElement(BatchBoardProperties, {
    data: { canvas, devices: {} },
    selectedIds: ['s1', 's2', 's3'],
    boards: model.boards,
    history: noopHistory,
    boardMoves: noopMoves,
    canMoveBoards: true,
  }));
  assert.doesNotMatch(html3, /<button(?=[^>]*data-batch-arrange="horizontal")(?=[^>]*(?:disabled=""|aria-disabled="true"))[^>]*>/);
  assert.doesNotMatch(html3, /<button(?=[^>]*data-batch-arrange="vertical")(?=[^>]*(?:disabled=""|aria-disabled="true"))[^>]*>/);
});

test('固定间距纯算法识别排布形态、汇总统一/混合间距，并按锚点重排且不改画板尺寸', () => {
  const row = [
    { id: 'r1', x: 0, y: 0, w: 100, h: 200 },
    { id: 'r2', x: 150, y: 20, w: 100, h: 200 },
    { id: 'r3', x: 300, y: 0, w: 100, h: 200 },
  ];
  assert.equal(boardArrangement(row).kind, 'row');
  assert.deepEqual(boardSpacing(row), { kind: 'row', horizontal: { value: 50, mixed: false }, vertical: null });
  assert.deepEqual(spaceBoards(row, { horizontal: 80 }), {
    r1: { x: 0, y: 0 },
    r2: { x: 180, y: 20 },
    r3: { x: 360, y: 0 },
  });

  const mixed = [
    { id: 'm1', x: 0, y: 0, w: 100, h: 100 },
    { id: 'm2', x: 130, y: 0, w: 100, h: 100 },
    { id: 'm3', x: 300, y: 0, w: 100, h: 100 },
  ];
  assert.deepEqual(boardSpacing(mixed).horizontal, { value: 50, mixed: true });
  assert.equal(boardSpacing([
    { id: 't1', x: 0, y: 0, w: 100, h: 100 },
    { id: 't2', x: 180.5, y: 0, w: 100, h: 100 },
  ]).horizontal.mixed, false, '1px 浮点容差内视为统一');

  const column = [
    { id: 'c1', x: 40, y: 0, w: 100, h: 100 },
    { id: 'c2', x: 0, y: 300, w: 100, h: 100 },
    { id: 'c3', x: 60, y: 450, w: 100, h: 100 },
  ];
  assert.equal(boardArrangement(column).kind, 'column');
  assert.deepEqual(boardSpacing(column), { kind: 'column', horizontal: null, vertical: { value: 125, mixed: true } });
  assert.deepEqual(spaceBoards(column, { vertical: 100 }), {
    c1: { x: 40, y: 0 },
    c2: { x: 0, y: 200 },
    c3: { x: 60, y: 400 },
  });

  const grid = [
    { id: 'g11', x: 0, y: 0, w: 100, h: 100 },
    { id: 'g12', x: 150, y: 0, w: 100, h: 100 },
    { id: 'g21', x: 0, y: 160, w: 100, h: 100 },
    { id: 'g22', x: 150, y: 160, w: 100, h: 100 },
  ];
  assert.equal(boardArrangement(grid).kind, 'grid');
  assert.deepEqual(boardSpacing(grid), {
    kind: 'grid',
    horizontal: { value: 50, mixed: false },
    vertical: { value: 60, mixed: false },
  });
  const gridSpaced = spaceBoards(grid, { horizontal: 10, vertical: 30 });
  assert.deepEqual(gridSpaced, {
    g11: { x: 0, y: 0 },
    g12: { x: 110, y: 0 },
    g21: { x: 0, y: 130 },
    g22: { x: 110, y: 130 },
  });
  assert.deepEqual(spaceBoards(grid, { horizontal: -1, vertical: 1.5 }), Object.fromEntries(grid.map(board => [board.id, { x: board.x, y: board.y }])), '非法间距保持原坐标');
});

test('BatchBoardProperties 固定间距输入框随排布形态切换：单行/单列 1 框、网格 2 框，不一致显示混合', async () => {
  const { BatchBoardProperties } = await loadBundledModule('src/board/batch-board-properties.jsx', {
    shimReactDom: true,
    jsx: 'automatic',
  });
  const canvas = {
    groups: [{ id: 'g1', kind: 'flow', title: 'G' }],
    pages: [],
    scenes: [
      { id: 's1', group: 'g1', title: 'S1', device: 'phone' },
      { id: 's2', group: 'g1', title: 'S2', device: 'phone' },
      { id: 's3', group: 'g1', title: 'S3', device: 'phone' },
      { id: 's4', group: 'g1', title: 'S4', device: 'phone' },
    ],
  };
  const render = (layout, selectedIds) => {
    const model = createSceneModel(canvas, { nodes: layout }, {});
    return renderToStaticMarkup(React.createElement(BatchBoardProperties, {
      data: { canvas, devices: {} },
      selectedIds,
      boards: model.boards,
      history: { pending: false, saveBatch: async () => ({ ok: true }), removeBatch: async () => ({ ok: true }), report: () => {} },
      boardMoves: { pending: false, position: () => null, moveBatch: async () => {}, etag: 'l-1' },
      canMoveBoards: true,
    }));
  };
  const uniformRow = render({
    s1: { x: 0, y: 0 }, s2: { x: 500, y: 0 }, s3: { x: 1000, y: 0 },
  }, ['s1', 's2', 's3']);
  assert.match(uniformRow, /data-batch-spacing="row"/);
  assert.equal((uniformRow.match(/data-batch-gap=/g) ?? []).length, 1);
  const uniformInput = uniformRow.match(/<input[^>]*data-batch-gap="horizontal"[^>]*>/)?.[0] ?? '';
  assert.match(uniformInput, /aria-label="水平间距"/);
  assert.match(uniformInput, /value="110"/);
  assert.doesNotMatch(uniformInput, /placeholder=/);

  const mixedColumn = render({
    s1: { x: 0, y: 0 }, s2: { x: 0, y: 1000 }, s3: { x: 0, y: 2100 },
  }, ['s1', 's2', 's3']);
  assert.match(mixedColumn, /data-batch-spacing="column"/);
  assert.match(mixedColumn, /<input[^>]*aria-label="垂直间距"[^>]*placeholder="混合"/);
  assert.doesNotMatch(mixedColumn, /aria-label="水平间距"/);

  const grid = render({
    s1: { x: 0, y: 0 }, s2: { x: 500, y: 0 }, s3: { x: 0, y: 1000 }, s4: { x: 500, y: 1000 },
  }, ['s1', 's2', 's3', 's4']);
  assert.match(grid, /data-batch-spacing="grid"/);
  assert.equal((grid.match(/data-batch-gap=/g) ?? []).length, 2);
  assert.match(grid, /aria-label="水平间距"/);
  assert.match(grid, /aria-label="垂直间距"/);
  assert.match(grid, /aria-label="画板圆角"/);
  assert.doesNotMatch(grid, />保存</);
  assert.doesNotMatch(grid, />取消</);
  assert.doesNotMatch(grid, /role="alert"/);
});

test('[业务] 画板交互开关：未选/多选/分组禁用，单选激活，评论保留已桥接单选与未选直落，Esc 穿透取消选中', async () => {
  const { resolveBoardInteractive, shouldDeselectOnBridgeEscape } = await import('../../src/canvas/board-selection.mjs');
  const base = { active: true, liveSurface: true, singlePressed: false, inspecting: false, bridgedComment: false, unbridgedElementAttempt: false };

  // preview / edit：未选或多选一律禁用
  assert.equal(resolveBoardInteractive({ ...base, mode: 'preview', singlePressed: false }), false);
  assert.equal(resolveBoardInteractive({ ...base, mode: 'edit', singlePressed: false }), false);
  assert.equal(resolveBoardInteractive({ ...base, mode: 'preview', singlePressed: true }), true);
  assert.equal(resolveBoardInteractive({ ...base, mode: 'edit', singlePressed: true }), true);
  assert.equal(resolveBoardInteractive({ ...base, mode: 'preview', singlePressed: true, liveSurface: false }), false);
  assert.equal(resolveBoardInteractive({ ...base, mode: 'edit', singlePressed: true, unbridgedElementAttempt: true }), false);

  // section 全程禁用；comment 未选禁用（走击中层直落），单选已桥接保留桥内打点
  assert.equal(resolveBoardInteractive({ ...base, mode: 'section', singlePressed: true }), false);
  assert.equal(resolveBoardInteractive({ ...base, mode: 'comment', singlePressed: false }), false);
  assert.equal(resolveBoardInteractive({ ...base, mode: 'comment', singlePressed: true, bridgedComment: true }), true);
  assert.equal(resolveBoardInteractive({ ...base, mode: 'comment', singlePressed: true, bridgedComment: false }), false);

  // iframe Esc 穿透取消选中判定
  assert.equal(shouldDeselectOnBridgeEscape({ mode: 'preview', inspectedBoardId: null, hasOpenDialog: false, selectedCount: 1 }), true);
  assert.equal(shouldDeselectOnBridgeEscape({ mode: 'preview', inspectedBoardId: 'b1', hasOpenDialog: false, selectedCount: 1 }), false);
  assert.equal(shouldDeselectOnBridgeEscape({ mode: 'preview', inspectedBoardId: null, hasOpenDialog: true, selectedCount: 1 }), false);
  assert.equal(shouldDeselectOnBridgeEscape({ mode: 'edit', inspectedBoardId: null, hasOpenDialog: false, selectedCount: 1 }), false);
  assert.equal(shouldDeselectOnBridgeEscape({ mode: 'preview', inspectedBoardId: null, hasOpenDialog: false, selectedCount: 0 }), false);
});

test('[业务] 框选收尾：极速拉框、iframe lostpointercapture 回退、按住重捕与短距冒泡 click 抑制（#222）', async () => {
  const {
    finishMarqueeGesture,
    resolveMarqueeEndPoint,
    resolveMarqueeRelease,
    shouldRecaptureMarquee,
  } = await import('../../src/canvas/board-selection.mjs');
  const rect = { left: 10, top: 20 };

  // 1. 极速框选：无中间 pointermove（previous.moved === false）直接 pointerup 且位移 >= 4px → 提交选中并抑制冒泡 click
  const suppressFast = { current: false };
  const committed = [];
  let cleared = 0;
  const fastResult = finishMarqueeGesture({
    previous: { id: 1, kind: 'marquee', additive: false, baseSelection: [], start: { x: 100, y: 100 }, current: { x: 100, y: 100 }, moved: false },
    event: { pointerId: 1, clientX: 120, clientY: 130 },
    rect,
    marqueeHits: (start, end) => ({ hits: start.x === 100 && end.x === 110 && end.y === 110 ? ['b1', 'txt-1'] : [] }),
    suppressBoardClick: suppressFast,
    onCommit: sel => committed.push(sel),
    onClear: () => { cleared += 1; },
  });
  assert.equal(fastResult.committed, true);
  assert.deepEqual(committed, [['b1', 'txt-1']]);
  assert.equal(cleared, 0);
  assert.equal(suppressFast.current, true, '有效框选提交后必须抑制松手冒泡 click');

  // 模拟短距框选后紧随的冒泡 click（onClickCapture 语义：消费 suppressBoardClick 不清空选区）
  const clickConsumed = suppressFast.current;
  if (clickConsumed) suppressFast.current = false;
  assert.equal(clickConsumed, true);
  assert.equal(suppressFast.current, false);

  // 普通空白点击（位移 < 4px）：清空选区且不设 suppressBoardClick
  const suppressBlank = { current: false };
  const blankResult = finishMarqueeGesture({
    previous: { id: 2, kind: 'marquee', additive: false, baseSelection: ['b1'], start: { x: 100, y: 100 }, current: { x: 100, y: 100 }, moved: false },
    event: { pointerId: 2, clientX: 112, clientY: 121 },
    rect,
    marqueeHits: () => ({ hits: ['b1'] }),
    suppressBoardClick: suppressBlank,
    onCommit: () => assert.fail('小于 4px 不应提交框选'),
    onClear: () => { cleared += 1; },
  });
  assert.equal(blankResult.committed, false);
  assert.equal(cleared, 1);
  assert.equal(suppressBlank.current, false);

  // 2. 松手落在画板 iframe 触发 lostpointercapture（clientX/Y 为 0,0 或 NaN）→ 回退 previous.current 不拉回左上角
  const prevIframe = { id: 3, kind: 'marquee', additive: false, baseSelection: [], start: { x: 50, y: 60 }, current: { x: 260, y: 220 }, moved: true };
  assert.deepEqual(resolveMarqueeEndPoint(prevIframe, { clientX: 0, clientY: 0 }, rect, { lostCapture: true }), { x: 260, y: 220 });
  assert.deepEqual(resolveMarqueeEndPoint(prevIframe, { clientX: Number.NaN, clientY: 10 }, rect, { lostCapture: true }), { x: 260, y: 220 });
  // 若 lostpointercapture 携带真实非零坐标（且快扫跳过 pointermove），按真实终点提交
  const fastLost = resolveMarqueeRelease(
    { id: 4, kind: 'marquee', start: { x: 50, y: 60 }, current: { x: 50, y: 60 }, moved: false },
    { clientX: 190, clientY: 180 },
    rect,
    { lostCapture: true },
  );
  assert.deepEqual(fastLost, { current: { x: 180, y: 160 }, moved: true });

  // 正常 pointerup 在 (0, 0) 不回退，尊重真实坐标
  assert.deepEqual(resolveMarqueeEndPoint(prevIframe, { clientX: 0, clientY: 0 }, rect, { lostCapture: false }), { x: -10, y: -20 });

  // 3. 按住拉框期间触发 lostpointercapture（buttons !== 0）→ 尝试重捕且不丢框选；松手或不匹配指针不重捕
  assert.equal(shouldRecaptureMarquee(prevIframe, 3, 1), true);
  assert.equal(shouldRecaptureMarquee(prevIframe, 3, 0), false);
  assert.equal(shouldRecaptureMarquee(prevIframe, 9, 1), false);
  assert.equal(shouldRecaptureMarquee({ id: 3, kind: 'pan' }, 3, 1), false);
});
