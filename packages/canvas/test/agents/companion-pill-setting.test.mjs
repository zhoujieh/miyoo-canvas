import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { COMPANION_ANCHOR_KINDS, COMPANION_STATES, createCompanionEntryState } from '../../src/agents/companion-entry-model.mjs';
import { filterAnchorByCompanionPillEnabled } from '../../src/agents/companion-workspace-model.mjs';
import { canvasRoot, loadBundledModule } from '../helpers/esbuild-test-helper.mjs';

test('[业务] filterAnchorByCompanionPillEnabled：关闭时屏蔽全部随行球锚点（含场景左栏停靠球），仅放行评论/头像钉/显式指令', () => {
  assert.equal(filterAnchorByCompanionPillEnabled(null, false), null);
  assert.equal(filterAnchorByCompanionPillEnabled(null, true), null);

  const blockedAnchors = [
    { kind: COMPANION_ANCHOR_KINDS.BOARD, boardId: 'b1' },
    { kind: COMPANION_ANCHOR_KINDS.BOARDS, boardIds: ['b1', 'b2'] },
    { kind: COMPANION_ANCHOR_KINDS.ELEMENT, boardId: 'b1', selector: '.btn' },
    { kind: COMPANION_ANCHOR_KINDS.SECTION, sectionId: 's1' },
    { kind: COMPANION_ANCHOR_KINDS.EMPTY_SCENE, sceneId: 's1', preferSceneNavDock: true },
    { kind: COMPANION_ANCHOR_KINDS.SCENE_CREATED, sceneId: 's1', preferSceneNavDock: true },
  ];
  for (const anchor of blockedAnchors) {
    assert.equal(
      filterAnchorByCompanionPillEnabled(anchor, false),
      null,
      `关闭时应屏蔽 ${anchor.kind} 锚点`,
    );
    assert.equal(
      filterAnchorByCompanionPillEnabled(anchor, true),
      anchor,
      `开启时应放行 ${anchor.kind} 锚点`,
    );
  }

  const exemptAnchors = [
    { kind: COMPANION_ANCHOR_KINDS.COMMENT_DRAFT, boardId: 'b1' },
    { kind: COMPANION_ANCHOR_KINDS.PIN, pinId: 'p1' },
    { kind: COMPANION_ANCHOR_KINDS.BOARD, boardId: 'b1', expandIntentId: 'intent-1' },
  ];
  for (const anchor of exemptAnchors) {
    assert.equal(
      filterAnchorByCompanionPillEnabled(anchor, false),
      anchor,
      `关闭时应放行显式交互锚点 ${anchor.kind}${anchor.expandIntentId ? '+expandIntentId' : ''}`,
    );
    assert.equal(
      filterAnchorByCompanionPillEnabled(anchor, true),
      anchor,
      `开启时应放行 ${anchor.kind} 锚点`,
    );
  }
});

test('[SSR] CompanionEntrySurface：companionPillEnabled=false 且 phase=pill 时物理阻断渲染 companion-entry-pill', async () => {
  const mod = await loadBundledModule(`${canvasRoot}/src/agents/companion-entry.jsx`, {
    shimReactDom: true,
    jsx: 'automatic',
  });
  const baseState = {
    ...createCompanionEntryState(),
    phase: COMPANION_STATES.PILL,
    anchor: {
      kind: COMPANION_ANCHOR_KINDS.EMPTY_SCENE,
      sceneId: 'home',
      preferSceneNavDock: true,
      sceneNavItemRect: { left: 12, top: 80, width: 180, height: 32, right: 192, bottom: 112 },
    },
  };
  const disabledHtml = renderToStaticMarkup(React.createElement(mod.CompanionEntrySurface, {
    state: baseState,
    dispatch: () => {},
    sceneId: 'home',
    companionPillEnabled: false,
    viewportRect: { left: 0, top: 0, width: 1440, height: 900, right: 1440, bottom: 900 },
  }));
  assert.equal(disabledHtml.includes('data-testid="companion-entry-pill"'), false, '关闭态下绝不应渲染悬浮球');

  const enabledHtml = renderToStaticMarkup(React.createElement(mod.CompanionEntrySurface, {
    state: baseState,
    dispatch: () => {},
    sceneId: 'home',
    companionPillEnabled: true,
    viewportRect: { left: 0, top: 0, width: 1440, height: 900, right: 1440, bottom: 900 },
  }));
  assert.equal(enabledHtml.includes('data-testid="companion-entry-pill"'), true, '开启态下应正常渲染悬浮球');
});
