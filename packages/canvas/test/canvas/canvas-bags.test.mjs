import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { createRoot } from 'react-dom/client';
import { parseHTML } from 'linkedom';
import { loadBundledModule } from '../helpers/esbuild-test-helper.mjs';

test('[业务] useCanvasBags 按领域稳定记忆 6 个 Bag，跨领域更新不抖动其他 Bag 引用', async () => {
  const { useCanvasBags } = await loadBundledModule('src/canvas/canvas-bags.mjs');
  const { window, document } = parseHTML('<!doctype html><html><body><div id="root"></div></body></html>');
  const keys = ['window', 'document', 'HTMLElement', 'Element', 'Node', 'IS_REACT_ACT_ENVIRONMENT'];
  const prev = {};
  for (const k of keys) prev[k] = Object.getOwnPropertyDescriptor(globalThis, k);
  for (const [k, v] of [['window', window], ['document', document], ['HTMLElement', window.HTMLElement], ['Element', window.Element], ['Node', window.Node], ['IS_REACT_ACT_ENVIRONMENT', true]]) {
    Object.defineProperty(globalThis, k, { configurable: true, writable: true, value: v });
  }

  const captured = [];
  function Harness({ input }) {
    captured.push(useCanvasBags(input));
    return React.createElement('div');
  }

  const baseInput = {
    review: { id: 'r1' },
    overlays: true,
    toggleOverlays: () => {},
    suppressedAnnotationBoardIds: null,
    changeItemsByAnnotationId: new Map(),
    capabilities: {
      canEditCanvas: true,
      canWriteAnnotation: true,
      canManageAnnotation: true,
      canManageChanges: true,
      canCollaborateAgent: true,
      canManageScenarios: true,
    },
    isPublicReview: false,
    handleVerifyNote: () => {},
    handleCompleteNote: () => {},
    handleCanvasMarkHandled: () => {},
    companion: {
      worldPinLayer: null,
      parkedDraftHandlers: null,
      handleResumeInterruptedBoard: () => {},
      openFreeCanvasChat: () => {},
    },
    agents: [],
    connectedAgents: [],
    workspaceActivity: { effectiveAgents: [], activeGlowBoardIds: null, effectiveChangeBatches: [] },
    changeSheet: { state: { items: [] } },
    hasWakeableAgent: true,
    agentLaunch: { available: true },
    commentTargetAgent: null,
    commentNeedsAgentPick: false,
    directLaunchContext: null,
    mergedAgents: [],
    emptyAgents: Object.freeze([]),
    handleSelectTargetAgent: () => {},
    changeSheetTrigger: null,
    selectedList: ['b1'],
    inspectorOpen: true,
    showingBoard: true,
    selected: 'b1',
    selectedSection: null,
    handleCanvasSelect: () => {},
    handleUnbridgedEditAttempt: () => {},
    handleCanvasDeleteSelected: () => {},
    inspectBoard: () => {},
    styles: { inspecting: false, selectedNodeId: null, selectSurfaceNode: () => {}, element: null },
    boardMoves: {},
    restoreCanvas: () => {},
    history: { undo: () => {} },
    canvasHistory: { engine: { id: 'eng' }, notice: 'initial' },
    cameraSession: { id: 'cam' },
    current: { id: 'g1' },
    model: { initialGroup: 'g1' },
    data: { layout: { view: { x: 0, y: 0, z: 1 } } },
    cameraOrigin: null,
    cameraControlRef: { current: null },
    boardFocus: null,
    showEmptyCanvasChat: false,
    chooseScene: () => {},
    refreshCurrentScene: () => {},
    refreshingScene: false,
    refreshData: () => {},
    showOpenExternal: false,
    handleOpenExternal: () => {},
    expandBoard: { expandSelectedElement: () => {}, expandElementBranches: () => {}, expanding: false },
    frameCreation: { createFromRect: () => {} },
    figmaImport: { handleFigmaPaste: () => {} },
    openHelp: () => {},
    openCanvasSettings: () => {},
  };

  try {
    const root = createRoot(document.getElementById('root'));
    await React.act(async () => {
      root.render(React.createElement(Harness, { input: baseInput }));
    });
    const first = captured.at(-1);

    await React.act(async () => {
      root.render(React.createElement(Harness, {
        input: { ...baseInput, canvasHistory: { ...baseInput.canvasHistory, notice: 'updated' } },
      }));
    });
    const second = captured.at(-1);

    await React.act(async () => {
      root.unmount();
    });

    assert.notEqual(first.historyBag, second.historyBag, '变更 historyNotice 时 historyBag 应更新');
    assert.equal(second.historyBag.historyNotice, 'updated');
    assert.equal(first.reviewBag, second.reviewBag, 'reviewBag 应保持引用稳定');
    assert.equal(first.collabBag, second.collabBag, 'collabBag 应保持引用稳定');
    assert.equal(first.inspectorBag, second.inspectorBag, 'inspectorBag 应保持引用稳定');
    assert.equal(first.viewportBag, second.viewportBag, 'viewportBag 应保持引用稳定');
    assert.equal(first.actionsBag, second.actionsBag, 'actionsBag 应保持引用稳定');
  } finally {
    for (const k of keys) {
      if (prev[k]) Object.defineProperty(globalThis, k, prev[k]);
      else delete globalThis[k];
    }
  }
});

test('[业务] resolveCanvasProps 正确解包 6 个领域 Bag、应用默认值并兼容平铺 Props', async () => {
  const { resolveCanvasProps } = await loadBundledModule('src/canvas/canvas-bags.mjs');
  const noAgents = Object.freeze([]);
  const cameraStore = { tag: 'cam-store' };
  const anchorStore = { tag: 'anchor-store' };
  const hist = { tag: 'hist' };

  const fromBags = resolveCanvasProps({
    data: { scope: 's1' },
    reviewBag: { overlays: false, canWriteAnnotation: false },
    collabBag: { hasWakeableAgent: false, canCreateSession: true },
    inspectorBag: { selected: ['b1'], canMoveBoards: true },
    historyBag: { history: hist, historyNotice: '已撤销' },
    viewportBag: { suppressEmptyState: true },
    actionsBag: { refreshingScene: true },
  }, { noAgents, canvasCameraStore: cameraStore, canvasAnchorStore: anchorStore });

  assert.equal(fromBags.overlays, false);
  assert.equal(fromBags.canWriteAnnotation, false);
  assert.equal(fromBags.hasWakeableAgent, false);
  assert.equal(fromBags.canCreateSession, true);
  assert.deepEqual(fromBags.selected, ['b1']);
  assert.equal(fromBags.canMoveBoards, true);
  assert.equal(fromBags.history, hist);
  assert.equal(fromBags.propertyHistory, hist, 'propertyHistory 默认回落到 history');
  assert.equal(fromBags.historyNotice, '已撤销');
  assert.equal(fromBags.cameraStore, cameraStore);
  assert.equal(fromBags.anchorStore, anchorStore);
  assert.equal(fromBags.agents, noAgents);
  assert.equal(fromBags.suppressEmptyState, true);
  assert.equal(fromBags.refreshingScene, true);

  const fromFlat = resolveCanvasProps({
    selected: ['b2'],
    history: hist,
    canCollaborateAgent: false,
  }, { noAgents, canvasCameraStore: cameraStore, canvasAnchorStore: anchorStore });
  assert.deepEqual(fromFlat.selected, ['b2']);
  assert.equal(fromFlat.propertyHistory, hist);
  assert.equal(fromFlat.canCollaborateAgent, false);
});
