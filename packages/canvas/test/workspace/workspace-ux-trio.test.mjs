import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { distCssDeclarations, distCssHasRule, loadDistCss } from '../helpers/dist-css-contract.mjs';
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

test('[业务] 修改单正文按钮不挂载 ui-list-row 且 hover/active 无多余背景色块', async () => {
  const { CommentEntryCard } = await loadBundledModule('src/review/comment-components.jsx', {
    shimReactDom: true,
    jsx: 'automatic',
  });
  const html = renderToStaticMarkup(React.createElement(CommentEntryCard, {
    authorName: 'Jee',
    onBodyClick: () => {},
    body: React.createElement('span', null, '修改按钮间距'),
  }));
  const btnMatch = html.match(/<button[^>]*comment-entry-body-button[^>]*>/);
  assert.ok(btnMatch, '应当渲染 .comment-entry-body-button');
  assert.doesNotMatch(btnMatch[0], /\bui-list-row\b/, '正文定位按钮不得挂载 ui-list-row 类');

  const baseDecls = distCssDeclarations('.comment-entry-body-button');
  assert.equal(baseDecls.get('display'), 'flex');
  assert.equal(baseDecls.get('inline-size'), '100%');
  assert.equal(baseDecls.get('background'), 'transparent');
  assert.equal(baseDecls.get('border'), '0');
  assert.equal(baseDecls.get('padding'), '0');

  assert.equal(distCssDeclarations('.comment-entry-body-button:hover').get('background'), 'transparent');
  assert.equal(distCssDeclarations('.comment-entry-body-button:active').get('background'), 'transparent');
});

test('[业务] 组件库宽屏居中限宽并按容器宽度切换 3 列 / 4 列网格', () => {
  const headerInner = distCssDeclarations('.comp-lib-header-inner');
  assert.equal(headerInner.get('max-inline-size'), '1160px');
  assert.equal(headerInner.get('margin-inline'), 'auto');

  const stack = distCssDeclarations('.comp-lib-stack');
  assert.equal(stack.get('max-inline-size'), '1160px');
  assert.equal(stack.get('margin-inline'), 'auto');

  const detail = distCssDeclarations('.comp-lib-detail');
  assert.equal(detail.get('max-inline-size'), '920px');
  assert.equal(detail.get('margin-inline'), 'auto');

  const css = loadDistCss();
  assert.match(css, /@container\s+comp-lib\s*\(\s*min-width:\s*860px\s*\)\s*\{[^}]*\.comp-lib-grid\{[^}]*repeat\(3,\s*minmax\(0,\s*1fr\)\)/);
  assert.match(css, /@container\s+comp-lib\s*\(\s*min-width:\s*1160px\s*\)\s*\{[^}]*\.comp-lib-grid\{[^}]*repeat\(4,\s*minmax\(0,\s*1fr\)\)/);
});

test('[业务] 内嵌修改单开启容器查询并在宽屏居中限宽列表与底部发送栏', () => {
  const embedded = distCssDeclarations('.change-sheet-popover--embedded');
  assert.equal(embedded.get('container-type'), 'inline-size');
  assert.equal(embedded.get('container-name'), 'change-sheet');

  const css = loadDistCss();
  const blockMatch = css.match(/@container\s+change-sheet\s*\(\s*min-width:\s*720px\s*\)\s*\{([\s\S]*?\}\})/);
  assert.ok(blockMatch, 'workspace.css 必须包含 @container change-sheet (min-width: 720px)');
  const block = blockMatch[1];
  assert.match(block, /\.change-sheet-header--embedded[\s\S]*\.change-sheet-extra-inner[\s\S]*\.change-sheet-scroll-inner/);
  assert.match(block, /max-inline-size:calc\(760px \+ 2 \* var\(--spacing-xl\)\)/);
  assert.match(block, /\.change-sheet-footer>\.change-sheet-dispatch-bar/);
  assert.match(block, /max-inline-size:760px/);
});
