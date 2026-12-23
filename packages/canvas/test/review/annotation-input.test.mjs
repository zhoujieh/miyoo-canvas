import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { loadBundledModule } from '../helpers/esbuild-test-helper.mjs';

test('[业务] AnnotationInput：切多行变宽后同周期重测高度，后续输入不回缩且保持临界防抖（#206）', async t => {
  const { measureAnnotationTextarea } = await loadBundledModule('src/review/annotation-input.jsx', {
    shimReactDom: true,
    jsx: 'automatic',
  });
  const savedGetComputedStyle = globalThis.getComputedStyle;
  globalThis.getComputedStyle = () => ({
    lineHeight: '20px',
    fontSize: '14px',
    paddingTop: '4px',
    paddingBottom: '4px',
    borderTopWidth: '0px',
    borderBottomWidth: '0px',
  });
  t.after(() => { globalThis.getComputedStyle = savedGetComputedStyle; });

  let currentText = '';
  const node = {
    clientWidth: 140,
    scrollTop: 0,
    style: { height: '', width: '', overflowY: '' },
    get scrollHeight() {
      const effectiveWidth = parseFloat(this.style.width) || this.clientWidth;
      if (currentText.includes('\n')) return 48;
      if (effectiveWidth <= 150 && currentText.length >= 10) return 48;
      return 28;
    },
  };
  const state = { lastMultiline: null, singleLineWidth: 0, lastWidth: 0 };

  // 1. 初始窄宽单行态：记录 singleLineWidth = 140
  currentText = '12345';
  const r1 = measureAnnotationTextarea(node, currentText, state, { multiline: false });
  assert.deepEqual(r1, { height: 28, multiline: false, changed: true });
  assert.equal(state.singleLineWidth, 140);
  assert.equal(node.style.height, '28px');

  // 2. 窄宽输入到折行临界点（10 字符）：测出 48px 并通知切多行
  currentText = '1234567890';
  const r2 = measureAnnotationTextarea(node, currentText, state, { multiline: false });
  assert.deepEqual(r2, { height: 48, multiline: true, changed: true });
  assert.equal(node.style.height, '48px');

  // 3. 父表单切 data-multiline="true" 变宽至 280px 并同帧重测：高度直达 28px，且保持 multiline=true 防跳动
  node.clientWidth = 280;
  const r3 = measureAnnotationTextarea(node, currentText, state, { multiline: true });
  assert.deepEqual(r3, { height: 28, multiline: true, changed: false });
  assert.equal(state.singleLineWidth, 140, '多行宽宽态不得覆盖 singleLineWidth');
  assert.equal(node.style.height, '28px');

  // 4. 再输入一个字符：高度保持 28px，绝不回缩
  currentText = '12345678901';
  const r4 = measureAnnotationTextarea(node, currentText, state, { multiline: true });
  assert.deepEqual(r4, { height: 28, multiline: true, changed: false });
  assert.equal(node.style.height, '28px');

  // 5. 删字回到窄宽单行阈值以内：正常切回单行
  currentText = '12345';
  const r5 = measureAnnotationTextarea(node, currentText, state, { multiline: true });
  assert.deepEqual(r5, { height: 28, multiline: false, changed: true });
});

test('[业务] InlineCommentComposer：禁用内层 shape motion，避免与 ExpandingSurface 双层高度动画冲突（#206）', async () => {
  const { InlineCommentComposer } = await loadBundledModule('src/review/inline-review.jsx', {
    shimReactDom: true,
    jsx: 'automatic',
  });
  const html = renderToStaticMarkup(React.createElement(InlineCommentComposer, {
    text: '测试评论',
    authorProfile: { name: '我' },
    onChangeText: () => {},
    onSubmit: () => {},
    onDismiss: () => {},
  }));
  assert.match(html, /data-testid="inline-comment-composer"/);

  const inlineSrc = readFileSync(new URL('../../src/review/inline-review.jsx', import.meta.url), 'utf8');
  const composerSrc = readFileSync(new URL('../../src/review/comment-components.jsx', import.meta.url), 'utf8');
  assert.match(inlineSrc, /<CommentComposerBar[\s\S]*?animateShape=\{false\}/);
  assert.match(composerSrc, /useSurfaceShapeMotion\(internalFormRef,\s*\{\s*isMultiline,\s*enabled:\s*animateShape\s*\}\)/);
  assert.match(composerSrc, /<AnnotationInput[\s\S]*?multiline=\{isMultiline\}/);
});
