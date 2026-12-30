import assert from 'node:assert/strict';
import test from 'node:test';
import { COMPANION_ANCHOR_KINDS } from '../../src/agents/companion-entry-model.mjs';
import { filterAnchorByCompanionPillEnabled } from '../../src/agents/companion-workspace-model.mjs';

test('[业务] filterAnchorByCompanionPillEnabled：关闭时屏蔽自动随行悬浮球锚点，放行评论/头像钉/空场景/显式指令', () => {
  assert.equal(filterAnchorByCompanionPillEnabled(null, false), null);
  assert.equal(filterAnchorByCompanionPillEnabled(null, true), null);

  const blockedAnchors = [
    { kind: COMPANION_ANCHOR_KINDS.BOARD, boardId: 'b1' },
    { kind: COMPANION_ANCHOR_KINDS.BOARDS, boardIds: ['b1', 'b2'] },
    { kind: COMPANION_ANCHOR_KINDS.ELEMENT, boardId: 'b1', selector: '.btn' },
    { kind: COMPANION_ANCHOR_KINDS.SECTION, sectionId: 's1' },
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
    { kind: COMPANION_ANCHOR_KINDS.EMPTY_SCENE, sceneId: 's1' },
    { kind: COMPANION_ANCHOR_KINDS.SCENE_CREATED, sceneId: 's1' },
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
