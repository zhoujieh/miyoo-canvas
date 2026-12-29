import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { distCssDeclarations, distCssHasRule } from '../helpers/dist-css-contract.mjs';
import { loadBundledModule } from '../helpers/esbuild-test-helper.mjs';
import { deriveUnifiedAvatarPins } from '../../src/review/unified-avatar-pin-model.mjs';

test('[业务] #269 修改单悬浮浮层扣除左栏/工具条/Dock 宽度并支持长英文折行，内嵌态层叠不被反向覆盖', () => {
  const basePopoverDecls = distCssDeclarations('.change-sheet-popover');
  const embeddedDecls = distCssDeclarations('.change-sheet-popover--embedded');

  assert.ok(distCssHasRule(
    /^\.change-sheet-popover-layer$/,
    /--workspace-left-width[\s\S]*--workspace-toolbar-width[\s\S]*--workspace-dock-width[\s\S]*left:calc\(var\(--workspace-left-width[\s\S]*min-inline-size:0[\s\S]*max-inline-size:/,
  ));

  assert.equal(basePopoverDecls.get('min-inline-size'), '0');
  assert.equal(basePopoverDecls.get('overflow-wrap'), 'anywhere');
  assert.equal(basePopoverDecls.get('position'), undefined, '基础 .change-sheet-popover 不得声明 position: fixed 以免反向覆盖先加载的 .change-sheet-popover--embedded');
  assert.equal(basePopoverDecls.get('translate'), undefined, '基础 .change-sheet-popover 不得声明 translate 以免反向覆盖内嵌态');
  assert.equal(basePopoverDecls.get('inline-size'), undefined, '基础 .change-sheet-popover 不得声明固定宽度以免反向覆盖内嵌态');

  assert.ok(distCssHasRule(
    /^\.change-sheet-popover:not\(\.change-sheet-popover--embedded\)$/,
    /--workspace-left-width[\s\S]*position:fixed[\s\S]*inline-size:min\(340px/,
  ));
  assert.ok(distCssHasRule(
    /^\.change-sheet-popover:not\(\.change-sheet-popover--embedded\)$/,
    /max-inline-size:/,
  ));

  assert.equal(embeddedDecls.get('position'), 'static');
  assert.equal(embeddedDecls.get('translate'), 'none');
  assert.equal(embeddedDecls.get('inline-size'), '100%');
  assert.equal(embeddedDecls.get('max-inline-size'), 'none');

  // 内嵌修改单须被浮层阴影与毛玻璃规则从源头排除，且右栏容器禁止双滚动条
  assert.ok(distCssHasRule(
    /\.ui-panel:not\(dialog \.ui-panel,\.desktop-panel \.ui-panel,\.change-sheet-popover--embedded\)/,
    /box-shadow:var\(--elevation-float\)/,
  ), '浮层阴影选择器必须排除 .change-sheet-popover--embedded');
  assert.ok(distCssHasRule(
    /\.ui-panel:not\(dialog \.ui-panel,\.desktop-panel \.ui-panel,\.change-sheet-popover--embedded\)/,
    /background-color:var\(--glass-surface\)/,
  ), '浮层毛玻璃选择器必须排除 .change-sheet-popover--embedded');
  assert.ok(distCssHasRule(
    /\.workspace-right-tabpanel\[data-tab-kind="?changes"?\]/,
    /overflow:hidden/,
  ), 'changes 右栏容器须设置 overflow:hidden 避免双滚动条');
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
  assert.ok(verifiableHtml.includes('ui-card csc-change-row'), 'ChangeItemActionRow 须使用标准 Card');
  assert.ok(verifiableHtml.includes('ui-button'), 'ChangeItemActionRow 须使用标准 Button');
});
