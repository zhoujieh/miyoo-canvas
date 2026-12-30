import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { loadBundledModule } from '../helpers/esbuild-test-helper.mjs';

function findElementInTree(node, predicate) {
  if (!node || typeof node !== 'object') return null;
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = findElementInTree(child, predicate);
      if (found) return found;
    }
    return null;
  }
  if (predicate(node)) return node;
  if (node.props && 'children' in node.props) {
    return findElementInTree(node.props.children, predicate);
  }
  return null;
}

test('[业务] measureComposerTextareaHeight：空文本与单行有字在亚像素与中大号字阶下严格 0px 跳变', async t => {
  const {
    measureComposerTextareaHeight,
    resolveEffectiveSingleLineHeight,
  } = await loadBundledModule('src/ui/companion-composer.jsx', {
    shimReactDom: true,
    jsx: 'automatic',
  });
  const savedGetComputedStyle = globalThis.getComputedStyle;
  t.after(() => { globalThis.getComputedStyle = savedGetComputedStyle; });

  const cases = [
    { name: '亚像素行高 20.0005px', lineHeight: '20.0005px', fontSize: '14px', scrollH: 21, expected: 20 },
    { name: '中号字阶 23px', lineHeight: '23px', fontSize: '15px', scrollH: 24, expected: 23 },
    { name: '大号字阶 26px', lineHeight: '26px', fontSize: '17px', scrollH: 27, expected: 26 },
  ];

  for (const item of cases) {
    globalThis.getComputedStyle = () => ({
      lineHeight: item.lineHeight,
      fontSize: item.fontSize,
      paddingTop: '0px',
      paddingBottom: '0px',
      borderTopWidth: '0px',
      borderBottomWidth: '0px',
    });
    const el = {
      scrollTop: 0,
      style: { height: '', overflowY: '' },
      get scrollHeight() { return item.scrollH; },
    };
    assert.equal(resolveEffectiveSingleLineHeight(el), item.expected, `${item.name} 应取整真实行高`);
    const emptyRes = measureComposerTextareaHeight(el, '');
    const oneCharRes = measureComposerTextareaHeight(el, 'a');
    assert.equal(emptyRes.height, item.expected, `${item.name} 空文本高度`);
    assert.equal(oneCharRes.height, item.expected, `${item.name} 单字高度`);
    assert.equal(oneCharRes.height - emptyRes.height, 0, `${item.name} 空→有字必须 0px 跳变`);
    assert.equal(oneCharRes.multiline, false, `${item.name} 单字不得误判多行`);
  }
});

test('[业务] CompanionCapsule：多行态 leading 与 actions 不再挂 layout="position" 弹簧且移除中层高度补间', async () => {
  const { CompanionCapsule } = await loadBundledModule('src/agents/companion-capsule.jsx', {
    shimReactDom: true,
    jsx: 'automatic',
  });
  let capturedFrame = null;
  let capturedLeading = null;
  let capturedActions = null;
  function MultilineProbe(props) {
    const tree = CompanionCapsule(props);
    capturedFrame = findElementInTree(tree, el => el?.props?.className === 'companion-capsule-frame');
    capturedLeading = findElementInTree(tree, el => el?.props?.className === 'companion-capsule-leading');
    capturedActions = findElementInTree(tree, el => el?.props?.className === 'companion-capsule-actions');
    return tree;
  }
  renderToStaticMarkup(React.createElement(MultilineProbe, {
    text: '第一行\n第二行',
    alwaysMultiline: true,
    onExpandSession: () => {},
  }));
  assert.equal(capturedFrame?.type, 'div', 'companion-capsule-frame 应为普通 div 容器');
  assert.equal(capturedFrame?.props?.animate, undefined, 'companion-capsule-frame 不得挂 height 补间动画');
  assert.ok(capturedLeading, 'expected leading container in multiline capsule');
  assert.ok(capturedActions, 'expected actions container in multiline capsule');
  assert.equal(capturedLeading.props.layout, undefined, 'leading 不再挂 layout="position" 弹簧');
  assert.equal(capturedActions.props.layout, undefined, 'actions 不再挂 layout="position" 弹簧');
});
