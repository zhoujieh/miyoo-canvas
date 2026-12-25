import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { createSceneModel, overviewId } from '../../src/workspace/scene-model.mjs';
import {
  applyExtraPositionsPreview,
  applySelectAll,
  buildTopLevelMoveItems,
  computeTopLevelDragPosition,
  dispatchCanvasSelectAllKeydown,
  resolveSelectAllIds,
  resolveTopLevelDragMembers,
  resolveTopLevelIds,
} from '../../src/canvas/top-level-selection.mjs';
import { mergeSectionPreview } from '../../src/canvas/section-model.mjs';
import { createHistoryEngine } from '../../src/history/history-engine.mjs';
import { createBoardMoveCommand } from '../../src/history/canvas-commands.mjs';
import { createCapabilityGate, filterShortcutGroups } from '../../src/workspace/capabilities.mjs';
import { loadBundledModule } from '../helpers/esbuild-test-helper.mjs';

function makeTopLevelFixture() {
  const canvas = {
    defaults: { device: { w: 200, h: 300 } },
    groups: [
      { id: 'sec-a', title: '分组 A', kind: 'section', nav: false },
      { id: 'sec-b', title: '分组 B', kind: 'section', nav: false },
    ],
    pages: [{ id: 'page-b', title: 'B 子页', parent: 'sec-b' }],
    scenes: [
      { id: 'a1', parent: 'sec-a' },
      { id: 'a2', parent: 'sec-a' },
      { id: 'b1', parent: 'page-b' },
      { id: 'free-1' },
    ],
    elements: [
      { id: 'txt-auto', kind: 'text', text: '批注' },
      { id: 'img-1', kind: 'image', src: 'assets/demo.png', naturalWidth: 200, naturalHeight: 100 },
    ],
  };
  const layout = {
    nodes: {
      'sec-a': { x: 100, y: 100, w: 700, h: 500 },
      a1: { x: 100, y: 100 },
      a2: { x: 400, y: 100 },
      'sec-b': { x: 1000, y: 100, w: 500, h: 500 },
      'page-b': { x: 100, y: 100 },
      b1: { x: 0, y: 0 },
      'free-1': { x: 100, y: 800 },
      'txt-auto': { x: 450, y: 820, h: 32 },
      'img-1': { x: 700, y: 820, w: 200, h: 100 },
    },
  };
  const model = createSceneModel(canvas, layout, {});
  const scene = {
    ...model.scene(overviewId),
    elements: [
      { id: 'txt-auto', kind: 'text', text: '批注', fixedWidth: false, x: 450, y: 820, w: 80, h: 32 },
      { id: 'img-1', kind: 'image', src: 'assets/demo.png', x: 700, y: 820, w: 200, h: 100 },
    ],
  };
  return { canvas, layout, model, scene };
}

function makeKeyEvent(key = 'a', overrides = {}) {
  let prevented = false;
  return {
    key,
    metaKey: true,
    ctrlKey: false,
    shiftKey: false,
    altKey: false,
    repeat: false,
    defaultPrevented: false,
    preventDefault() { prevented = true; },
    get prevented() { return prevented; },
    ...overrides,
  };
}

describe('两段式上下文全选与防混选', () => {
  test('[业务] top-level-selection：顶层全选仅含 Section、未归组画板与自由元素，不混选子画板', () => {
    const { model, scene } = makeTopLevelFixture();
    const topIds = resolveTopLevelIds({ scene, model });
    assert.deepEqual(topIds, ['sec-a', 'sec-b', 'free-1', 'txt-auto', 'img-1']);
    assert.ok(!topIds.includes('a1'));
    assert.ok(!topIds.includes('a2'));
    assert.ok(!topIds.includes('b1'));
  });

  test('[业务] top-level-selection：单分组内画板第 1 次全选本组，已选满再按升级全选顶层', () => {
    const { model, scene } = makeTopLevelFixture();
    // 1) 选中 sec-a 内 1 个画板 → 第 1 次全选 sec-a 全部画板
    assert.deepEqual(resolveSelectAllIds({ selectedList: ['a1'], scene, model }), ['a1', 'a2']);
    // 2) 已选满 sec-a 全部画板 → 再按升级为全选顶层对象
    assert.deepEqual(
      resolveSelectAllIds({ selectedList: ['a1', 'a2'], scene, model }),
      ['sec-a', 'sec-b', 'free-1', 'txt-auto', 'img-1'],
    );
    // 3) 嵌套 page 内的单板 b1 已选满 sec-b → 直接升级顶层
    assert.deepEqual(
      resolveSelectAllIds({ selectedList: ['b1'], scene, model }),
      ['sec-a', 'sec-b', 'free-1', 'txt-auto', 'img-1'],
    );
  });

  test('[业务] top-level-selection：空白、选中 Section、跨分组或混选自由对象直接全选顶层', () => {
    const { model, scene } = makeTopLevelFixture();
    const expected = ['sec-a', 'sec-b', 'free-1', 'txt-auto', 'img-1'];
    for (const selectedList of [[], ['sec-a'], ['a1', 'b1'], ['a1', 'free-1'], ['a1', 'txt-auto'], ['free-1']]) {
      assert.deepEqual(resolveSelectAllIds({ selectedList, scene, model }), expected);
    }
  });
});

describe('焦点、浮层、模式与空画布保护', () => {
  test('[业务] dispatchCanvasSelectAllKeydown：输入态、自由文本编辑、组词、浮层与非 preview 模式放行原生全选', () => {
    const { model, scene } = makeTopLevelFixture();
    const called = [];
    const base = { active: true, mode: 'preview', scene, model, onSelectAll: ids => called.push(ids) };

    const blockedCases = [
      [{ key: 'a' }, { isEditing: true }],
      [{ key: 'a' }, { isFreeTextEditing: true }],
      [{ key: 'a' }, { isComposing: true }],
      [{ key: 'a' }, { hasOpenLayer: true }],
      [{ key: 'a' }, { mode: 'edit' }],
      [{ key: 'a' }, { mode: 'comment' }],
      [{ key: 'a' }, { mode: 'text' }],
      [{ key: 'a' }, { mode: 'section' }],
      [{ key: 'a' }, { active: false }],
      [{ key: 'a', altKey: true }, {}],
      [{ key: 'a', shiftKey: true }, {}],
      [{ key: 'a', metaKey: true, ctrlKey: true }, {}],
      [{ key: 'a', defaultPrevented: true }, {}],
    ];
    for (const [evOpts, ctx] of blockedCases) {
      const ev = makeKeyEvent(evOpts.key, evOpts);
      assert.equal(dispatchCanvasSelectAllKeydown(ev, { ...base, ...ctx }), false);
      assert.equal(ev.prevented, false);
    }
    assert.equal(called.length, 0);
  });

  test('[业务] dispatchCanvasSelectAllKeydown：空画布与长按 repeat 仍拦截默认全选防刷蓝，且支持 Ctrl+A', () => {
    const emptyScene = { captions: [], boards: [], elements: [] };
    const called = [];
    const emptyEvent = makeKeyEvent('a', { metaKey: false, ctrlKey: true });
    assert.equal(dispatchCanvasSelectAllKeydown(emptyEvent, {
      active: true,
      mode: 'preview',
      scene: emptyScene,
      model: null,
      selectedList: [],
      onSelectAll: ids => called.push(ids),
    }), true);
    assert.equal(emptyEvent.prevented, true);
    assert.deepEqual(called, [[]]);

    const repeatEvent = makeKeyEvent('a', { repeat: true });
    assert.equal(dispatchCanvasSelectAllKeydown(repeatEvent, {
      active: true,
      mode: 'preview',
      scene: emptyScene,
      model: null,
      onSelectAll: ids => called.push(ids),
    }), true);
    assert.equal(repeatEvent.prevented, true);
    assert.equal(called.length, 1);
  });
});

describe('顶层混选整体拖动与统一撤销栈', () => {
  test('[撤销] 顶层混选从任意句柄起拖均同步预览、防父子双移并支持单步撤销/重做（#205）', async () => {
    const { canvas, layout, model, scene } = makeTopLevelFixture();
    // 故意混入子画板 a1 验证成员解析会自动排除它，防止双重位移
    const selectedList = ['sec-a', 'sec-b', 'a1', 'free-1', 'txt-auto', 'img-1'];
    const selectedSet = new Set(selectedList);

    for (const triggerId of ['sec-a', 'free-1', 'txt-auto']) {
      const members = resolveTopLevelDragMembers({ selectedList, selectedSet, triggerId, model, scene });
      assert.equal(members.hasSections, true);
      assert.equal(members.hasMixedTopLevel, true);
      assert.deepEqual(members.sections.map(s => s.id), ['sec-a', 'sec-b']);
      assert.deepEqual(members.boards.map(b => b.id), ['free-1']);
      assert.deepEqual(members.elements.map(e => e.id), ['txt-auto', 'img-1']);
      assert.deepEqual(members.peers, []);
    }

    const members = resolveTopLevelDragMembers({ selectedList, selectedSet, triggerId: 'sec-a', model, scene });
    const drag = computeTopLevelDragPosition({
      items: members.items,
      sections: members.sections,
      originFrames: members.originFrames,
      extraItems: members.extraItems,
      primary: members.sections[0],
      origin: { x: 0, y: 0 },
      point: { x: 80, y: 40 },
      peers: members.peers,
      zoom: 1,
      snap: true,
    });
    assert.deepEqual(drag.delta, { x: 80, y: 40 });

    const painted = applyExtraPositionsPreview(mergeSectionPreview(scene, drag.sectionPreview, model), drag.extraPositionsById);
    assert.equal(painted.captions.find(c => c.id === 'sec-a').frame.x, 180);
    assert.equal(painted.captions.find(c => c.id === 'sec-b').frame.x, 1080);
    assert.equal(painted.boards.find(b => b.id === 'a1').x, 280);
    assert.equal(painted.boards.find(b => b.id === 'free-1').x, 180);
    assert.equal(painted.elements.find(e => e.id === 'txt-auto').x, 530);
    assert.equal(painted.elements.find(e => e.id === 'img-1').x, 780);

    const beforeById = Object.fromEntries(members.extraItems.map(item => [item.id, layout.nodes[item.id]]));
    const items = buildTopLevelMoveItems({
      sections: members.sections,
      originFrames: members.originFrames,
      boards: members.boards,
      elements: members.elements,
      delta: drag.delta,
      beforeById,
      model,
      existingNodes: layout.nodes,
    });
    assert.deepEqual(items.map(i => i.id), ['sec-a', 'sec-b', 'free-1', 'txt-auto', 'img-1']);
    assert.deepEqual(items.find(i => i.id === 'txt-auto').after, { x: 530, y: 860, h: 32 });
    assert.deepEqual(items.find(i => i.id === 'img-1').after, { x: 780, y: 860, w: 200, h: 100 });

    // 接入 #200 统一单时间线撤销栈：执行 → 撤销 → 重做
    const liveLayout = structuredClone(layout);
    let etagCounter = 1;
    const patchDocument = async (name, body) => {
      assert.equal(name, 'layout');
      for (const [id, patch] of Object.entries(body.nodes ?? {})) {
        if (patch === null) delete liveLayout.nodes[id];
        else {
          const merged = { ...liveLayout.nodes[id], ...patch };
          for (const key of Object.keys(merged)) if (merged[key] === null) delete merged[key];
          liveLayout.nodes[id] = merged;
        }
      }
      etagCounter += 1;
      return { ok: true, status: 200, etag: `l-${etagCounter}`, data: structuredClone(liveLayout) };
    };
    const engine = createHistoryEngine({
      getSnapshot: () => ({ data: { canvas, layout: liveLayout }, etags: { layout: `l-${etagCounter}` } }),
    });
    await patchDocument('layout', { nodes: Object.fromEntries(items.map(i => [i.id, i.after])) });
    engine.push(createBoardMoveCommand({
      entry: { kind: 'nodes', items },
      patchDocument,
      getModel: () => model,
    }));

    assert.equal(liveLayout.nodes['sec-a'].x, 180);
    assert.equal(liveLayout.nodes['free-1'].x, 180);
    assert.equal(liveLayout.nodes['txt-auto'].x, 530);

    const undone = await engine.undo();
    assert.equal(undone.ok, true);
    assert.deepEqual(liveLayout.nodes, layout.nodes);

    const redone = await engine.redo();
    assert.equal(redone.ok, true);
    assert.equal(liveLayout.nodes['sec-a'].x, 180);
    assert.equal(liveLayout.nodes['sec-b'].x, 1080);
    assert.equal(liveLayout.nodes['free-1'].x, 180);
    assert.equal(liveLayout.nodes['txt-auto'].x, 530);
    assert.equal(liveLayout.nodes['img-1'].x, 780);
  });

  test('[业务] top-level-selection：纯自由画板与自由元素混选保持 #218 行为（hasSections=false）', () => {
    const { model, scene } = makeTopLevelFixture();
    const members = resolveTopLevelDragMembers({
      selectedList: ['free-1', 'txt-auto'],
      selectedSet: new Set(['free-1', 'txt-auto']),
      triggerId: 'free-1',
      model,
      scene,
    });
    assert.equal(members.hasSections, false);
    assert.equal(members.hasBoards, true);
    assert.equal(members.hasElements, true);
    assert.deepEqual(members.items.map(i => i.id), ['free-1', 'txt-auto']);
  });
});

describe('连线清除与快捷键一览', () => {
  test('[业务] applySelectAll：全选时清除草稿、评论、辅助线与连线选中态，选区未变时不重复调用 select', () => {
    const events = [];
    const base = {
      clearDraftSelection: () => events.push('draft'),
      leaveReview: () => events.push('review'),
      clearGuideSelection: () => events.push('guide'),
      clearLinkSelection: () => events.push('link'),
      select: (ids, user) => events.push(['select', ids, user]),
    };

    applySelectAll({ ...base, currentIds: ['a1'], nextIds: ['a1', 'a2'] });
    assert.deepEqual(events, ['draft', 'review', 'guide', 'link', ['select', ['a1', 'a2'], true]]);

    events.length = 0;
    applySelectAll({ ...base, currentIds: ['a1', 'a2'], nextIds: ['a1', 'a2'] });
    assert.deepEqual(events, ['draft', 'review', 'guide', 'link']);
  });

  test('[业务] ShortcutGuide 按平台区分 ⌘A / Ctrl A 全选、右键菜单与 交给 AI，并在只读能力下保留全选展示', async () => {
    const { SHORTCUT_GROUPS, resolvePlatformShortcutGroups } = await loadBundledModule('src/review/review-tools.jsx', {
      shimReactDom: true,
      jsx: 'automatic',
    });
    const macShortcuts = resolvePlatformShortcutGroups(true).flatMap(([, items]) => items);
    const winShortcuts = resolvePlatformShortcutGroups(false).flatMap(([, items]) => items);

    assert.deepEqual(macShortcuts.find(item => item.label === '全选')?.keys, ['⌘', 'A']);
    assert.deepEqual(macShortcuts.find(item => item.label === '重做')?.keys, ['⌘', '⇧', 'Z']);
    assert.deepEqual(macShortcuts.find(item => item.label === '删除选中')?.keys, ['⌫']);
    assert.deepEqual(macShortcuts.find(item => item.label === '画板菜单')?.keys, ['右键菜单']);
    assert.ok(macShortcuts.some(item => item.label === '交给 AI'));
    assert.ok(!macShortcuts.some(item => item.label === '交给 Agent'));

    assert.deepEqual(winShortcuts.find(item => item.label === '全选')?.keys, ['Ctrl', 'A']);
    assert.deepEqual(winShortcuts.find(item => item.label === '重做')?.keys, ['Ctrl', 'Y']);
    assert.deepEqual(winShortcuts.find(item => item.label === '删除选中')?.keys, ['Delete']);
    assert.deepEqual(winShortcuts.find(item => item.label === '画板菜单')?.keys, [['右键菜单'], ['⇧', 'F10']]);

    const viewerFiltered = filterShortcutGroups(SHORTCUT_GROUPS, createCapabilityGate({ capabilities: ['canvas:view'] }));
    assert.ok(viewerFiltered.flatMap(([, items]) => items).some(item => item.label === '全选'));
    assert.ok(!viewerFiltered.flatMap(([, items]) => items).some(item => item.label === '交给 AI'));
  });
});
