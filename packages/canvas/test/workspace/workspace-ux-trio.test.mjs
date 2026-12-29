import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { loadBundledModule } from '../helpers/esbuild-test-helper.mjs';
import { deriveUnifiedAvatarPins } from '../../src/review/unified-avatar-pin-model.mjs';

const ROOT_DIR = path.resolve(fileURLToPath(new URL('../../../..', import.meta.url)));

test('[业务] #269 修改单悬浮浮层扣除左栏/工具条/Dock 宽度并支持长英文折行，内嵌态契约保持完整', async () => {
  const sheetCss = await readFile(
    path.join(ROOT_DIR, 'packages/canvas/src/inspector/unified-change-sheet.css'),
    'utf8',
  );
  const workspaceCss = await readFile(
    path.join(ROOT_DIR, 'packages/canvas/src/workspace-panels.css'),
    'utf8',
  );
  const layerBlock = sheetCss.match(/\.change-sheet-popover-layer\s*\{([^}]*)\}/)?.[1] ?? '';
  const popoverBlock = sheetCss.match(/\.change-sheet-popover\s*\{([^}]*)\}/)?.[1] ?? '';
  const embeddedBlock = workspaceCss.match(/\.change-sheet-popover--embedded\s*\{([^}]*)\}/)?.[1] ?? '';

  assert.match(layerBlock, /--workspace-left-width/);
  assert.match(layerBlock, /--workspace-toolbar-width/);
  assert.match(layerBlock, /--workspace-dock-width/);
  assert.match(layerBlock, /max-inline-size/);
  assert.match(layerBlock, /min-inline-size:\s*0/);
  assert.match(layerBlock, /left:\s*calc\(var\(--workspace-left-width/);

  assert.match(popoverBlock, /--workspace-left-width/);
  assert.match(popoverBlock, /inline-size:\s*min\(340px/);
  assert.match(popoverBlock, /max-inline-size:/);
  assert.match(popoverBlock, /min-inline-size:\s*0/);
  assert.match(popoverBlock, /overflow-wrap:\s*anywhere/);

  assert.match(sheetCss, /\.change-sheet-popover:not\(\.change-sheet-popover--embedded\)/);
  assert.match(embeddedBlock, /position:\s*static/);
  assert.match(embeddedBlock, /translate:\s*none/);
  assert.match(embeddedBlock, /inline-size:\s*100%/);
  assert.match(embeddedBlock, /max-inline-size:\s*none/);
});

test('[业务] #270 SpotlightGuide 按象限智能选择弹出方向并对四边做视口安全钳位（含展开/收起/窄屏）', async () => {
  const { computeSpotlightBubblePosition } = await loadBundledModule('src/ui/spotlight-guide.jsx');
  const margin = 12;
  const bubbleWidth = 216;
  const bubbleHeight = 36;

  const cases = [
    {
      label: 'left-nav-expanded-bottom-left',
      rect: { left: 16, top: 672, right: 44, bottom: 700, width: 28, height: 28, vw: 1280, vh: 720 },
      expectedPlacement: 'right',
    },
    {
      label: 'left-nav-collapsed-bottom-left',
      rect: { left: 10, top: 672, right: 38, bottom: 700, width: 28, height: 28, vw: 1280, vh: 720 },
      expectedPlacement: 'right',
    },
    {
      label: 'narrow-viewport-bottom-left',
      rect: { left: 8, top: 520, right: 36, bottom: 548, width: 28, height: 28, vw: 240, vh: 568 },
      expectedPlacement: 'top',
    },
    {
      label: 'desktop-top-right',
      rect: { left: 1220, top: 12, right: 1260, bottom: 44, width: 40, height: 32, vw: 1280, vh: 720 },
      expectedPlacement: 'bottom',
    },
  ];

  for (const item of cases) {
    const pos = computeSpotlightBubblePosition(item.rect, {
      bubbleWidth,
      bubbleHeight,
      viewportWidth: item.rect.vw,
      viewportHeight: item.rect.vh,
      margin,
    });
    assert.ok(pos, item.label);
    assert.equal(pos.placement, item.expectedPlacement, item.label);
    assert.ok(pos.left >= margin, `${item.label} left=${pos.left}`);
    assert.ok(pos.left + bubbleWidth <= item.rect.vw - margin + 1, `${item.label} right overflow`);
    assert.ok(pos.top >= margin, `${item.label} top=${pos.top}`);
    assert.ok(pos.top + bubbleHeight <= item.rect.vh - margin + 1, `${item.label} bottom overflow`);
  }
});

test('[业务] #271 孤儿僵尸项不派生空白头像钉，ChangeItemActionRow 仅待验态提示验收且具备清除出口', async () => {
  const pins = deriveUnifiedAvatarPins({
    changeItems: [
      { id: 'orphan-no-target', kind: 'prompt', status: 'pending', text: '' },
      { id: 'orphan-empty-comment', kind: 'comment', annotationId: 'gone', sceneId: 'b-1', status: 'pending' },
      { id: 'orphan-resolved', kind: 'prompt', sceneId: 'b-1', status: 'resolved', text: '已解决旧项' },
      { id: 'orphan-superseded', kind: 'prompt', sceneId: 'b-1', status: 'superseded', text: '已替代旧项' },
      { id: 'active-item', kind: 'prompt', sceneId: 'b-1', targetType: 'board', status: 'notified', text: '真实活跃待办' },
    ],
    annotations: [],
    boardIds: new Set(['b-1']),
  });
  assert.equal(pins.length, 1);
  assert.equal(pins[0].items[0]?.id, 'active-item');

  const { ChangeItemActionRow, resolveChangeItemActionCopy } = await loadBundledModule('src/agents/companion-inline-error.jsx');
  assert.equal(resolveChangeItemActionCopy({ status: 'pending' }, { canVerify: false }), '待发送修改');
  assert.equal(resolveChangeItemActionCopy({ status: 'notified' }, { canVerify: false }), '处理中，暂不可验收');
  assert.equal(resolveChangeItemActionCopy({ status: 'delivery_failed' }, { canVerify: false }), '处理未完成，可清除');
  assert.equal(resolveChangeItemActionCopy({ status: 'done' }, { canVerify: false }), '此改动项已孤立，可清除');
  assert.equal(resolveChangeItemActionCopy({ status: 'done' }, { canVerify: true }), '请确认此改动是否验收通过？');

  const pendingHtml = renderToStaticMarkup(React.createElement(ChangeItemActionRow, {
    item: { id: 'p1', status: 'pending' },
    onVerifyItem: () => true,
    onDismissItem: () => true,
  }));
  assert.ok(!pendingHtml.includes('请确认此改动是否验收通过？'));
  assert.ok(pendingHtml.includes('companion-dismiss-item'));

  const orphanDoneHtml = renderToStaticMarkup(React.createElement(ChangeItemActionRow, {
    item: { id: 'd1', status: 'done' },
    onVerifyItem: null,
    onDismissItem: () => true,
  }));
  assert.ok(!orphanDoneHtml.includes('请确认此改动是否验收通过？'));
  assert.ok(orphanDoneHtml.includes('companion-dismiss-item'));

  const verifiableHtml = renderToStaticMarkup(React.createElement(ChangeItemActionRow, {
    item: { id: 'd2', status: 'done' },
    onVerifyItem: () => true,
    onDismissItem: () => true,
  }));
  assert.ok(verifiableHtml.includes('请确认此改动是否验收通过？'));
  assert.ok(verifiableHtml.includes('companion-verify-item'));
});
