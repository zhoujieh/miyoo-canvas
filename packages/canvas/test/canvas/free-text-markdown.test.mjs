import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  hasMarkdownSyntax,
  htmlToMarkdown,
  looksLikeRichHtml,
  markdownToSafeHtml,
  matchMarkdownShortcut,
  parseMarkdownBlocks,
  renderMarkdownReact,
  resolveClipboardText,
  sanitizeSafeUrl,
} from '../../src/canvas/free-text-markdown.mjs';
import {
  applyPendingTextPatch,
  commitFreeTextDraft,
  extractClipboardPayload,
  isDraftPersisted,
  mergePaintedScene,
  resolveEffectiveSelection,
  shouldBlurEditorOnCanvasPointerDown,
  shouldClearPendingTextPatch,
} from '../../src/canvas/free-elements-model.mjs';
import { executeAddElement, executeUpdateElement } from '../../src/canvas/property-history.mjs';
import { loadBundledModule } from '../helpers/esbuild-test-helper.mjs';

const { editingEvent, isTextInputEvent, dispatchReviewKeydown, dispatchCanvasDeleteKeydown } = await loadBundledModule('src/review/review-tools.jsx');
const {
  FreeElementNode,
  dispatchFreeTextKeyDown,
  ensureEmptyEditorParagraph,
  insertMarkdownAtCaret,
  measureEditorMetrics,
  measureEditorNaturalWidth,
  shouldIgnoreEditorBlur,
} = await loadBundledModule('src/canvas/free-element-node.jsx', { shimReactDom: true, jsx: 'automatic' });
const { useFreeElements } = await loadBundledModule('src/canvas/use-free-elements.jsx', { shimReactDom: true, jsx: 'automatic' });
const { resolveFontSizeCommit } = await loadBundledModule('src/canvas/free-text-toolbar.jsx', { shimReactDom: true, jsx: 'automatic' });

test('[业务] free-text-markdown：GFM 全量语法解析、安全 HTML 与 React 节点树同构渲染（#221）', () => {
  const md = [
    '# 主标题',
    '',
    '这是 **加粗**、*斜体*、~~删除线~~、`inline()` 和 [官网](https://example.com)。',
    '',
    '> 引用内容',
    '',
    '- 无序 A',
    '  - 嵌套 B',
    '- [x] 已完成',
    '- [ ] 待办',
    '',
    '1. 第一步',
    '2. 第二步',
    '',
    '---',
    '',
    '```js',
    'const x = 1;',
    '```',
    '',
    '| 列一 | 列二 |',
    '| :--- | ---: |',
    '| 左 | 右 |',
  ].join('\n');

  const blocks = parseMarkdownBlocks(md);
  assert.ok(blocks.some(b => b.type === 'heading' && b.level === 1));
  assert.ok(blocks.some(b => b.type === 'blockquote'));
  assert.ok(blocks.some(b => b.type === 'hr'));
  assert.ok(blocks.some(b => b.type === 'code' && b.lang === 'js'));
  assert.ok(blocks.some(b => b.type === 'table'));

  const safeHtml = markdownToSafeHtml(md);
  assert.match(safeHtml, /<h1>主标题<\/h1>/);
  assert.match(safeHtml, /<strong>加粗<\/strong>/);
  assert.match(safeHtml, /<em>斜体<\/em>/);
  assert.match(safeHtml, /<del>删除线<\/del>/);
  assert.match(safeHtml, /<code>inline\(\)<\/code>/);
  assert.match(safeHtml, /<a href="https:\/\/example\.com" rel="noopener noreferrer" target="_blank">官网<\/a>/);
  assert.match(safeHtml, /<blockquote><p>引用内容<\/p><\/blockquote>/);
  assert.match(safeHtml, /data-task="true" data-checked="true"/);
  assert.match(safeHtml, /data-task="true" data-checked="false"/);
  assert.match(safeHtml, /<pre data-lang="js"><code class="language-js" data-lang="js">const x = 1;<\/code><\/pre>/);
  assert.match(safeHtml, /<th style="text-align:left">列一<\/th>/);
  assert.match(safeHtml, /<th style="text-align:right">列二<\/th>/);
  assert.match(safeHtml, /<hr>/);

  const ssrHtml = renderToStaticMarkup(React.createElement('div', null, renderMarkdownReact(md, React)));
  assert.match(ssrHtml, /<h1>主标题<\/h1>/);
  assert.match(ssrHtml, /<strong>加粗<\/strong>/);
  assert.match(ssrHtml, /<table>/);
  assert.doesNotMatch(ssrHtml, /##|# 主标题|\*\*加粗\*\*/, '渲染态不得暴露 Markdown 源码符号');
});

test('[业务] free-text-markdown：Markdown ↔ HTML 双向往返一致，普通纯文本与下划线标识符无噪音（#221）', () => {
  const plain = '第一行\n第二行\n\n第三行 foo_bar_baz\n\n\n第四行';
  const plainHtml = markdownToSafeHtml(plain);
  assert.equal(plainHtml, '<p>第一行<br>第二行</p><p>第三行 foo_bar_baz</p><p><br></p><p>第四行</p>');
  assert.equal(htmlToMarkdown(plainHtml), plain);

  const rich = [
    '## 小标题',
    '',
    '包含 **加粗** 与 *斜体* 与 ~~删除~~ 与 `code` 与 [文档](https://example.com/doc)',
    '',
    '> 引用行',
    '',
    '- 项 1',
    '  - 子项',
    '- [x] 完成',
    '- [ ] 未完成',
    '',
    '1. 有序一',
    '2. 有序二',
    '',
    '---',
    '',
    '```ts',
    'export const ok = true;',
    '```',
    '',
    '| 名称 | 数值 |',
    '| :---: | ---: |',
    '| A | 1 |',
  ].join('\n');

  assert.equal(htmlToMarkdown(markdownToSafeHtml(rich)), rich);

  // 真实 DOM checkbox 取消勾选状态优先于残留 HTML checked / data-checked 属性
  const fakeUncheckedLi = {
    nodeType: 1,
    tagName: 'LI',
    getAttribute: name => (name === 'data-task' ? 'true' : name === 'data-checked' ? 'true' : ''),
    childNodes: [
      { nodeType: 1, tagName: 'INPUT', checked: false, getAttribute: name => (name === 'type' ? 'checkbox' : name === 'checked' ? '' : '') },
      { nodeType: 3, nodeValue: '取消完成' },
    ],
  };
  const fakeUl = { nodeType: 1, tagName: 'UL', getAttribute: () => '', childNodes: [fakeUncheckedLi] };
  const fakeRoot = { nodeType: 1, tagName: 'DIV', getAttribute: () => '', childNodes: [fakeUl] };
  assert.equal(htmlToMarkdown(fakeRoot), '- [ ] 取消完成');
});

test('[业务] free-text-markdown：安全护栏拦截脚本标签、事件属性与危险链接协议（#221）', () => {
  assert.equal(sanitizeSafeUrl('https://example.com/a?b=1'), 'https://example.com/a?b=1');
  assert.equal(sanitizeSafeUrl('mailto:hi@example.com'), 'mailto:hi@example.com');
  assert.equal(sanitizeSafeUrl('/relative/path'), '/relative/path');
  assert.equal(sanitizeSafeUrl('#anchor'), '#anchor');
  assert.equal(sanitizeSafeUrl('javascript:alert(1)'), null);
  assert.equal(sanitizeSafeUrl('java\tscript:alert(1)'), null);
  assert.equal(sanitizeSafeUrl('data:text/html,<script>alert(1)</script>'), null);
  assert.equal(sanitizeSafeUrl('vbscript:msgbox(1)'), null);
  assert.equal(sanitizeSafeUrl('//evil.example/x'), null);

  const xssMd = '<script>alert(1)</script> <img src=x onerror=alert(1)> [bad](javascript:alert(1)) [data](data:text/html,hi)';
  const safeOut = markdownToSafeHtml(xssMd);
  assert.doesNotMatch(safeOut, /<script|<img|<a\b|<[^>]*onerror=/i);
  assert.match(safeOut, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.match(safeOut, /&lt;img src=x onerror=alert\(1\)&gt;/);

  const dirtyHtml = '<p>保留<script>evil()</script><style>.x{}</style><iframe src="x"></iframe><img src="x" onerror="boom()"><a href="javascript:alert(1)">点我</a></p>';
  assert.equal(htmlToMarkdown(dirtyHtml), '保留点我');
});

test('[业务] free-text-markdown：剪贴板决策保真飞书富文本与编辑器 Markdown 源码，图片仍优先（#221）', () => {
  const makeClipboard = (map, { files = [] } = {}) => ({
    items: [],
    files,
    getData: type => map[type] ?? '',
  });

  // 1. 飞书/网页富文本 HTML（含语义标签与 inline style 粗体）→ 转为标准 Markdown
  const richHtml = '<div><h2>方案概览</h2><p><span style="font-weight:700">关键点</span> 和 <a href="https://example.com">链接</a></p><ul><li>第一条</li></ul></div>';
  assert.equal(looksLikeRichHtml(richHtml, '方案概览\n关键点 和 链接\n第一条'), true);
  const richRes = resolveClipboardText(makeClipboard({ 'text/html': richHtml, 'text/plain': '方案概览\n关键点 和 链接\n第一条' }));
  assert.equal(richRes.source, 'html');
  assert.equal(richRes.text, '## 方案概览\n\n**关键点** 和 [链接](https://example.com)\n\n- 第一条');

  // 2. VS Code 等编辑器复制的 Markdown 源码（text/html 仅含彩色 span / div / pre，含 font-weight:bold 高亮）→ 保留 text/plain Markdown 源码
  const vscodePlain = '# 标题\n\n- **重点**\n- [链接](https://example.com)';
  const vscodeHtml = '<div style="color:#d4d4d4"><div><span style="color:#569cd6;font-weight:bold"># 标题</span></div><br><div><span style="color:#ce9178">- **重点**</span></div></div>';
  assert.equal(hasMarkdownSyntax(vscodePlain), true);
  assert.equal(looksLikeRichHtml(vscodeHtml, vscodePlain), false);
  const codeRes = resolveClipboardText(makeClipboard({ 'text/html': vscodeHtml, 'text/plain': vscodePlain }));
  assert.deepEqual(codeRes, { text: vscodePlain, source: 'plain' });

  // 3. 图片文件仍保持最高优先级
  const fakeImage = { type: 'image/png', name: 'shot.png' };
  const imgPayload = extractClipboardPayload(makeClipboard({ 'text/html': richHtml, 'text/plain': vscodePlain }, { files: [fakeImage] }));
  assert.deepEqual(imgPayload, { kind: 'image', file: fakeImage });
});

test('[业务] FreeElementNode & 快捷键：双击无感 contentEditable 编辑不露源码，画布快捷键不误抢（#221）', () => {
  assert.deepEqual(matchMarkdownShortcut('#'), { kind: 'heading', level: 1 });
  assert.deepEqual(matchMarkdownShortcut('###'), { kind: 'heading', level: 3 });
  assert.deepEqual(matchMarkdownShortcut('-'), { kind: 'bullet' });
  assert.deepEqual(matchMarkdownShortcut('1.'), { kind: 'ordered' });
  assert.deepEqual(matchMarkdownShortcut('>'), { kind: 'blockquote' });
  assert.deepEqual(matchMarkdownShortcut('[x]'), { kind: 'task', checked: true });
  assert.deepEqual(matchMarkdownShortcut('[ ]'), { kind: 'task', checked: false });
  assert.equal(matchMarkdownShortcut('hello'), null);

  const el = { id: 'txt-md', kind: 'text', text: '# 标题\n\n**加粗**', x: 0, y: 0, w: 200, h: 64, fontSize: 16 };
  const viewHtml = renderToStaticMarkup(React.createElement(FreeElementNode, {
    id: el.id, data: el, selected: true, editing: false,
  }));
  assert.match(viewHtml, /<h1>标题<\/h1>/);
  assert.match(viewHtml, /<strong>加粗<\/strong>/);
  assert.doesNotMatch(viewHtml, /<textarea|# 标题|\*\*加粗\*\*/);

  const editHtml = renderToStaticMarkup(React.createElement(FreeElementNode, {
    id: el.id, data: el, selected: true, editing: true,
  }));
  assert.match(editHtml, /data-testid="free-text-editor"/);
  assert.match(editHtml, /contenteditable="true"/i);
  assert.match(editHtml, /canvas-free-text-editor canvas-free-text-body nodrag/);
  assert.doesNotMatch(editHtml, /<textarea/i, '编辑态严禁退回 textarea');

  // contentEditable 编辑态下，画布删除/模式切换/Tab 等快捷键一律放行不误抢
  const ceNode = {
    tagName: 'DIV',
    isContentEditable: true,
    matches: sel => sel.includes('contenteditable'),
    closest: sel => (sel.includes('contenteditable') ? {} : null),
  };
  const makeKeyEvent = key => ({
    key,
    defaultPrevented: false,
    repeat: false,
    altKey: false,
    metaKey: false,
    ctrlKey: false,
    shiftKey: false,
    target: ceNode,
    composedPath: () => [ceNode],
    preventDefault() {},
  });
  assert.equal(editingEvent(makeKeyEvent('Backspace')), true);
  assert.equal(isTextInputEvent(makeKeyEvent('Tab')), true);
  let deleted = false;
  assert.equal(dispatchCanvasDeleteKeydown(makeKeyEvent('Backspace'), {
    active: true, mode: 'preview', hasGuideSelection: false, selectedCount: 1, canDeleteSingle: true, onDelete: () => { deleted = true; },
  }), false);
  assert.equal(deleted, false);
  let mode = 'preview';
  assert.equal(dispatchReviewKeydown(makeKeyEvent('t'), {
    active: true, mode, changeMode: next => { mode = next; }, togglePanels: () => {}, openHelp: () => {},
    dismissExpanded: () => false, dismissInspector: () => false, restore: () => false,
  }, () => false), false);
  assert.equal(mode, 'preview');
});

test('[业务] FreeElementNode：缩放态测宽不受 transform scale 影响，内部复选框聚焦不误触发失焦提交（#221）', () => {
  // 1. 缩放态（祖先 transform: scale(2) 时 getBoundingClientRect().width 为 400）：测宽仅读 scrollWidth/offsetWidth
  let rectCalled = false;
  const scaledNode = {
    style: { width: '120px' },
    scrollWidth: 200,
    offsetWidth: 180,
    getBoundingClientRect: () => { rectCalled = true; return { width: 400 }; },
  };
  assert.equal(measureEditorNaturalWidth(scaledNode), 200);
  assert.equal(rectCalled, false, '不得用受 transform: scale 影响的 getBoundingClientRect 测宽');
  assert.equal(scaledNode.style.width, '120px', '测宽后必须恢复原内联 width');

  const fallbackOffsetNode = {
    style: { width: '' },
    scrollWidth: 0,
    offsetWidth: 150,
    getBoundingClientRect: () => { rectCalled = true; return { width: 300 }; },
  };
  assert.equal(measureEditorNaturalWidth(fallbackOffsetNode), 150);
  assert.equal(rectCalled, false);

  // 2. 点击编辑器内部任务列表 checkbox 时 relatedTarget 在 editor 内：不触发失焦退出，后续勾选状态可正常序列化保存
  const checkbox = {
    nodeType: 1,
    tagName: 'INPUT',
    checked: true,
    getAttribute: name => (name === 'type' ? 'checkbox' : ''),
  };
  const taskLi = {
    nodeType: 1,
    tagName: 'LI',
    getAttribute: name => (name === 'data-task' ? 'true' : name === 'data-checked' ? 'true' : ''),
    childNodes: [checkbox, { nodeType: 3, nodeValue: '待办项' }],
  };
  const editor = {
    nodeType: 1,
    tagName: 'DIV',
    contains: target => target === checkbox,
    childNodes: [{ nodeType: 1, tagName: 'UL', getAttribute: () => '', childNodes: [taskLi] }],
  };
  assert.equal(shouldIgnoreEditorBlur(editor, { relatedTarget: checkbox }), true);
  assert.equal(shouldIgnoreEditorBlur(editor, { relatedTarget: { tagName: 'BODY' } }), false);
  assert.equal(shouldIgnoreEditorBlur(editor, { relatedTarget: null }), false);
  assert.equal(htmlToMarkdown(editor), '- [x] 待办项');

  // 3. 新建空文本立刻粘贴时若 selection 无有效 range 或 range 不在 editor 内，兜底追加到末尾并放置光标
  const makeNode = (tagName = 'DIV', nodeValue = '') => ({
    nodeType: tagName === '#text' ? 3 : 1,
    tagName,
    nodeValue,
    parentNode: null,
    childNodes: [],
    attrs: {},
    style: {},
    get firstChild() { return this.childNodes[0] ?? null; },
    get lastChild() { return this.childNodes.at(-1) ?? null; },
    appendChild(child) {
      if (child?.nodeType === 11) {
        const list = [...child.childNodes];
        child.childNodes = [];
        for (const item of list) this.appendChild(item);
        return child;
      }
      if (child?.parentNode) {
        const idx = child.parentNode.childNodes.indexOf(child);
        if (idx >= 0) child.parentNode.childNodes.splice(idx, 1);
      }
      if (child) child.parentNode = this;
      this.childNodes.push(child);
      return child;
    },
    setAttribute(k, v) { this.attrs[k] = v; },
    getAttribute(k) { return this.attrs[k] ?? ''; },
    contains() { return false; },
  });
  const docStub = {
    createElement: tag => makeNode(tag.toUpperCase()),
    createTextNode: text => makeNode('#text', text),
    createDocumentFragment: () => {
      const frag = makeNode('#frag');
      frag.nodeType = 11;
      return frag;
    },
    createRange: () => {
      const r = { startAfter: null, collapsed: false };
      return {
        setStartAfter(node) { r.startAfter = node; },
        collapse(flag) { r.collapsed = flag; },
        _state: r,
      };
    },
  };
  let addedRange = null;
  const winNoRange = {
    getSelection: () => ({
      rangeCount: 0,
      removeAllRanges() {},
      addRange(r) { addedRange = r; },
    }),
  };
  const emptyEditor = makeNode('DIV');
  assert.equal(insertMarkdownAtCaret(emptyEditor, '# 标题\n\n- 条目', 'plain', docStub, winNoRange), true);
  assert.equal(htmlToMarkdown(emptyEditor), '# 标题\n\n- 条目');
  assert.equal(addedRange?._state?.startAfter?.tagName, 'UL');
  assert.equal(addedRange?._state?.collapsed, true);

  // range 在 editor 外同样兜底追加
  const outsideEditor = makeNode('DIV');
  let addedOutside = null;
  const winOutside = {
    getSelection: () => ({
      rangeCount: 1,
      getRangeAt: () => ({ startContainer: makeNode('BODY'), deleteContents() {}, insertNode() { assert.fail('不得向 editor 外插入'); } }),
      removeAllRanges() {},
      addRange(r) { addedOutside = r; },
    }),
  };
  assert.equal(insertMarkdownAtCaret(outsideEditor, '**重点**', 'plain', docStub, winOutside), true);
  assert.equal(htmlToMarkdown(outsideEditor), '**重点**');
  assert.equal(addedOutside?._state?.startAfter?.tagName, 'STRONG');
});

test('[业务] FreeElementNode & useFreeElements：按 Esc 保存并保持选中且交回画布焦点，展示/编辑态 key 隔离防重复渲染（#221）', async t => {
  const prevDoc = globalThis.document;
  const activeEditor = { matches: sel => sel.includes('free-text-editor'), closest: () => null };
  globalThis.document = { activeElement: activeEditor };
  t.after(() => { globalThis.document = prevDoc; });

  // 1. 按 Esc 调用 onFinish(false) 保存而非清空；IME 组词期间不误触发
  const finishArgs = [];
  let prevented = false;
  let stopped = false;
  const escHandled = dispatchFreeTextKeyDown({
    key: 'Escape',
    metaKey: false,
    ctrlKey: false,
    altKey: false,
    nativeEvent: { isComposing: false },
    preventDefault: () => { prevented = true; },
    stopPropagation: () => { stopped = true; },
  }, { onFinish: cancelled => finishArgs.push(cancelled) });
  assert.equal(escHandled, true);
  assert.equal(prevented, true);
  assert.equal(stopped, true);
  assert.deepEqual(finishArgs, [false], '按 Esc 必须走保存分支而非取消清空');

  assert.equal(dispatchFreeTextKeyDown({
    key: 'Escape',
    nativeEvent: { isComposing: true },
    preventDefault: () => assert.fail('IME 组词期间不应拦截 Esc'),
    stopPropagation: () => {},
  }, { onFinish: () => assert.fail('IME 组词期间不应触发保存') }), false);

  // 2. useFreeElements 退出编辑态（提交修改 / 未改动取消）均保持选中该文本并交回画布焦点
  const selectCalls = [];
  const updateCalls = [];
  let focusCalls = 0;
  const el = { id: 'txt-keep', kind: 'text', text: '原有内容', x: 10, y: 20, w: 120, h: 32, fixedWidth: false };
  let free;
  renderToStaticMarkup(React.createElement(() => {
    free = useFreeElements({
      active: true,
      scene: { id: ':overview', boards: [], elements: [el] },
      mode: 'preview',
      area: { current: { focus: () => { focusCalls += 1; } } },
      adapter: { getCamera: () => ({ x: 0, y: 0, s: 1 }) },
      lastPointer: { current: null },
      history: {
        updateElement: async (...args) => { updateCalls.push(args); return { ok: true }; },
        deleteElements: async () => ({ ok: true }),
      },
      onSelect: (...args) => selectCalls.push(args),
    });
    return null;
  }));

  await free.flowProps.onCommitElementText('txt-keep', '修改后的内容');
  assert.equal(updateCalls.length, 1);
  assert.deepEqual(selectCalls[0], ['txt-keep', true]);
  assert.equal(focusCalls, 1);

  free.flowProps.onCancelElementEdit('txt-keep');
  assert.deepEqual(selectCalls[1], ['txt-keep', true]);
  assert.equal(focusCalls, 2);

  // 3. 展示态渲染单份内容无重复（真实 DOM 节点隔离由 key="editor" / key="display" 与 cleanup 保证）
  const displayHtml = renderToStaticMarkup(React.createElement(FreeElementNode, {
    id: el.id, data: { ...el, text: '# 标题' }, selected: true, editing: false,
  }));
  assert.equal((displayHtml.match(/<h1>标题<\/h1>/g) ?? []).length, 1);
});

test('[业务] 自由文本乐观提交：mergePaintedScene 去重、草稿提交不提前置空、失败清理与二次编辑防闪回（#221）', async () => {
  const draft = { id: 'txt-new', kind: 'text', text: '', x: 40, y: 60, w: 48, h: 32 };
  const persisted = { id: 'txt-new', kind: 'text', text: '新文本', x: 40, y: 60, w: 96, h: 36 };

  // 1. mergePaintedScene：未落盘时追加 draftElement，已落盘同 id 时自动去重
  const pendingScene = mergePaintedScene({ boards: [], elements: [] }, null, { ...draft, text: '新文本', w: 96, h: 36 }, null);
  assert.equal(pendingScene.elements.length, 1);
  assert.equal(pendingScene.elements[0].text, '新文本');

  const syncedScene = mergePaintedScene({ boards: [], elements: [persisted] }, null, { ...draft, text: '旧草稿' }, null);
  assert.equal(syncedScene.elements.length, 1);
  assert.equal(syncedScene.elements[0].text, '新文本');

  // 2. commitFreeTextDraft：非空草稿不提前置空；成功且未同步时继续保留；失败时清理并 report
  let currentDraft = draft;
  const draftStates = [];
  const modes = [];
  const selects = [];
  const reports = [];
  let refocusCount = 0;
  let resolveAdd;
  const addPromise = new Promise(resolve => { resolveAdd = resolve; });
  const commitPromise = commitFreeTextDraft({
    draft,
    nextText: '你好世界',
    measureLayout: () => ({ w: 120, h: 36 }),
    setDraftElement: updater => {
      currentDraft = typeof updater === 'function' ? updater(currentDraft) : updater;
      draftStates.push(currentDraft);
    },
    onMode: m => modes.push(m),
    onSelect: (...args) => selects.push(args),
    refocus: () => { refocusCount += 1; },
    history: {
      addElement: () => addPromise,
      report: outcome => reports.push(outcome),
    },
    getElements: () => [],
  });
  assert.deepEqual(modes, ['preview']);
  assert.deepEqual(selects, [['txt-new', true]]);
  assert.equal(refocusCount, 1);
  assert.deepEqual(draftStates, [{ ...draft, text: '你好世界', w: 120, h: 36 }], '落盘前必须乐观更新草稿而非置空');

  resolveAdd({ ok: true });
  await commitPromise;
  assert.equal(currentDraft.text, '你好世界', '落盘返回但 scene 尚未同步时继续保留草稿消除闪灭');

  // 失败路径清理草稿并 report
  let failDraft = draft;
  const failOutcome = { ok: false, status: 500 };
  await commitFreeTextDraft({
    draft,
    nextText: '失败文本',
    measureLayout: () => ({ w: 120, h: 36 }),
    setDraftElement: updater => { failDraft = typeof updater === 'function' ? updater(failDraft) : updater; },
    history: { addElement: async () => failOutcome, report: o => reports.push(o) },
    getElements: () => [],
  });
  assert.equal(failDraft, null);
  assert.deepEqual(reports, [failOutcome]);

  // 空白草稿立即清空并取消选中
  let emptyDraft = draft;
  const emptySelects = [];
  await commitFreeTextDraft({
    draft,
    nextText: '   ',
    setDraftElement: updater => { emptyDraft = typeof updater === 'function' ? updater(emptyDraft) : updater; },
    onSelect: (...args) => emptySelects.push(args),
    history: { addElement: async () => assert.fail('空白草稿不应写入服务端') },
  });
  assert.equal(emptyDraft, null);
  assert.deepEqual(emptySelects, [[null, true]]);

  // 3. 已有文本二次编辑乐观覆盖与清理判定
  const patch = { id: 'txt-old', text: '新内容', w: 140, h: 48, settled: false };
  const oldScene = { boards: [], elements: [{ id: 'txt-old', kind: 'text', text: '旧内容', w: 90, h: 32 }] };
  const patched = applyPendingTextPatch(oldScene, patch);
  assert.deepEqual(patched.elements[0], { id: 'txt-old', kind: 'text', text: '新内容', w: 140, h: 48 });
  assert.equal(shouldClearPendingTextPatch(patch, oldScene.elements), false);
  assert.equal(shouldClearPendingTextPatch(patch, [{ id: 'txt-old', text: '新内容', h: 48 }]), true);
  assert.equal(shouldClearPendingTextPatch({ ...patch, settled: true }, oldScene.elements), true);
});

test('[持久化] property-history：自由文本双写合并为单次刷新，避免 canvas 先落盘暴露未落位 (0,0) 闪烁（#221）', async () => {
  const calls = [];
  let deferredDepth = 0;
  let deferredRuns = 0;
  const patchDocument = async (name, body, _etag, options) => {
    calls.push({ name, op: body?.op, deferRefresh: Boolean(options?.deferRefresh), insideDeferred: deferredDepth > 0 });
    return { ok: true, etag: `${name}-2` };
  };
  patchDocument.withDeferredRefresh = async fn => {
    deferredRuns += 1;
    deferredDepth += 1;
    try { return await fn(); } finally { deferredDepth -= 1; }
  };

  const added = await executeAddElement({
    data: { canvas: { elements: [] }, layout: { nodes: {} }, etags: { canvas: 'c-1', layout: 'l-1' } },
    patchDocument,
    element: { id: 'txt-1', kind: 'text', text: '首条文本' },
    rect: { x: 240, y: 180, h: 32 },
    order: 1,
  });
  assert.equal(added.ok, true);
  assert.equal(deferredRuns, 1);
  assert.deepEqual(calls, [
    { name: 'canvas', op: 'addElement', deferRefresh: true, insideDeferred: true },
    { name: 'layout', op: undefined, deferRefresh: false, insideDeferred: true },
  ]);

  calls.length = 0;
  const updated = await executeUpdateElement({
    data: {
      canvas: { elements: [{ id: 'txt-1', kind: 'text', text: '旧' }] },
      layout: { nodes: { 'txt-1': { x: 240, y: 180, h: 32 } } },
      etags: { canvas: 'c-2', layout: 'l-2' },
    },
    patchDocument,
    id: 'txt-1',
    changes: { text: '新两行\n\n内容' },
    layoutPatch: { h: 64 },
    order: 2,
  });
  assert.equal(updated.ok, true);
  assert.equal(deferredRuns, 2);
  assert.deepEqual(calls, [
    { name: 'canvas', op: 'updateElement', deferRefresh: true, insideDeferred: true },
    { name: 'layout', op: undefined, deferRefresh: false, insideDeferred: true },
  ]);
});

test('[业务] 自由文本首次退出与失焦无闪烁：未落位草稿守卫、乐观选中连续性与画布空白失焦拦截（#221）', async () => {
  const draft = { id: 'txt-1', kind: 'text', text: '首次输入', x: 320, y: 240, w: 84, h: 32 };
  const unplaced = { id: 'txt-1', kind: 'text', text: '首次输入', placed: undefined, x: 0, y: 0, w: 200, h: 36 };
  const placed = { id: 'txt-1', kind: 'text', text: '首次输入', placed: { x: 320, y: 240, h: 32 }, x: 320, y: 240, w: 84, h: 32 };

  // 1. SSE 或中间刷新到达未落位元素（placed: undefined, x:0, y:0）时，必须保留草稿坐标与尺寸
  assert.equal(isDraftPersisted([unplaced], 'txt-1'), false);
  assert.equal(isDraftPersisted([placed], 'txt-1'), true);
  const guarded = mergePaintedScene({ boards: [], elements: [unplaced] }, null, draft, null);
  assert.equal(guarded.elements.length, 1);
  assert.deepEqual({ x: guarded.elements[0].x, y: guarded.elements[0].y, w: guarded.elements[0].w }, { x: 320, y: 240, w: 84 });

  // 2. 草稿尚未进入 model.elements（selectedList 暂空）时补齐乐观选中，避免选框/工具条晚一拍闪现
  assert.deepEqual(resolveEffectiveSelection({ selectedList: [], draftId: 'txt-1', draftSelected: true }), ['txt-1']);
  assert.deepEqual(resolveEffectiveSelection({ selectedList: [], draftId: 'txt-1', draftSelected: false }), []);
  assert.deepEqual(resolveEffectiveSelection({ selectedList: ['board-a'], draftId: 'txt-1', draftSelected: true }), ['board-a']);
  assert.deepEqual(resolveEffectiveSelection({ selectedList: ['txt-1'], marqueeSelection: ['board-a'] }), ['board-a']);

  // 3. 无论 text 模式还是 preview 双击编辑，点画布空白处拦截 beginPan 触发失焦提交，避免按下选中松手清选闪烁
  const makeTarget = matches => ({ closest: sel => (matches.some(token => sel.includes(token)) ? {} : null) });
  assert.equal(shouldBlurEditorOnCanvasPointerDown({ editingElementId: 'txt-1', mode: 'preview', target: makeTarget([]) }), true);
  assert.equal(shouldBlurEditorOnCanvasPointerDown({ editingElementId: 'txt-1', mode: 'text', target: makeTarget([]) }), true);
  assert.equal(shouldBlurEditorOnCanvasPointerDown({ editingElementId: 'txt-1', mode: 'preview', target: makeTarget(['[data-board]']) }), false);
  assert.equal(shouldBlurEditorOnCanvasPointerDown({ editingElementId: 'txt-1', mode: 'preview', target: makeTarget(['[data-canvas-controls]']) }), false);
  assert.equal(shouldBlurEditorOnCanvasPointerDown({ editingElementId: 'txt-1', mode: 'preview', space: true, target: makeTarget([]) }), false);
  assert.equal(shouldBlurEditorOnCanvasPointerDown({ editingElementId: null, mode: 'preview', target: makeTarget([]) }), false);

  // 4. commitFreeTextDraft 仅在持久化且已落位时才清除草稿与 draftSelected
  let curDraft = { ...draft, text: '' };
  let curSelected = true;
  await commitFreeTextDraft({
    draft: curDraft,
    nextText: '首次输入',
    measureLayout: () => ({ w: 84, h: 32 }),
    setDraftElement: u => { curDraft = typeof u === 'function' ? u(curDraft) : u; },
    setDraftSelected: v => { curSelected = v; },
    history: { addElement: async () => ({ ok: true }) },
    getElements: () => [unplaced],
  });
  assert.equal(curDraft?.x, 320, '未落位前不得提前清除草稿');
  assert.equal(curSelected, true);
});

test('[业务] 自由文本输入同构与测宽防抖：空编辑器初始化 <p><br></p>、同步目标宽测高与亚像素折行修正（#221）', () => {
  const makeNode = (tagName = 'DIV', nodeValue = '') => ({
    nodeType: tagName === '#text' ? 3 : 1,
    tagName,
    nodeValue,
    parentNode: null,
    childNodes: [],
    attrs: {},
    style: {},
    get firstChild() { return this.childNodes[0] ?? null; },
    get lastChild() { return this.childNodes.at(-1) ?? null; },
    appendChild(child) {
      if (child?.nodeType === 11) {
        const list = [...child.childNodes];
        child.childNodes = [];
        for (const item of list) this.appendChild(item);
        return child;
      }
      if (child?.parentNode) {
        const idx = child.parentNode.childNodes.indexOf(child);
        if (idx >= 0) child.parentNode.childNodes.splice(idx, 1);
      }
      if (child) child.parentNode = this;
      this.childNodes.push(child);
      return child;
    },
    removeChild(child) {
      const idx = this.childNodes.indexOf(child);
      if (idx >= 0) this.childNodes.splice(idx, 1);
      if (child) child.parentNode = null;
      return child;
    },
    setAttribute(k, v) { this.attrs[k] = v; },
    getAttribute(k) { return this.attrs[k] ?? ''; },
    contains() { return false; },
  });
  const docStub = {
    createElement: tag => makeNode(tag.toUpperCase()),
    createTextNode: text => makeNode('#text', text),
    createDocumentFragment: () => Object.assign(makeNode('#frag'), { nodeType: 11 }),
    createRange: () => ({ setStartAfter() {}, collapse() {} }),
  };
  const winStub = { getSelection: () => ({ rangeCount: 0, removeAllRanges() {}, addRange() {} }) };

  // 1. 空编辑器初始化为 <p><br></p> 且空态序列化回 ''；在其中粘贴块级内容直接替换空 <p> 无嵌套
  const editor = makeNode('DIV');
  const p = ensureEmptyEditorParagraph(editor, docStub);
  assert.equal(p?.tagName, 'P');
  assert.equal(p?.firstChild?.tagName, 'BR');
  assert.equal(htmlToMarkdown(editor), '');
  assert.equal(insertMarkdownAtCaret(editor, '# 标题\n\n正文', 'plain', docStub, winStub), true);
  assert.deepEqual(editor.childNodes.map(n => n.tagName), ['H1', 'P']);
  assert.equal(htmlToMarkdown(editor), '# 标题\n\n正文');

  // 2. 裸文本 + div 换行保持单换行不跳出额外段距
  assert.equal(htmlToMarkdown('第一行<div>第二行</div>'), '第一行\n第二行');

  // 3. measureEditorMetrics：按目标宽度同步测高，并在 scrollWidth 亚像素舍入引发非预期折行时补 1px（不调 getBoundingClientRect）
  let rectCalled = false;
  const subpixelNode = {
    style: { width: '48px', height: '32px' },
    get scrollWidth() { return this.style.width === 'max-content' ? 100 : Number.parseInt(this.style.width, 10) || 48; },
    get offsetWidth() { return this.scrollWidth; },
    get scrollHeight() {
      if (this.style.width === 'max-content') return 32;
      const w = Number.parseInt(this.style.width, 10) || 48;
      // 模拟真实内容宽 100.3px：48px 下折成 3 行，100px 下折成 2 行，101px 下恢复单行 32px
      return w >= 101 ? 32 : w >= 100 ? 55 : 78;
    },
    getBoundingClientRect: () => { rectCalled = true; return { width: 200 }; },
  };
  const metrics = measureEditorMetrics(subpixelNode, { fixedWidth: false, elementWidth: 48, fontSize: 16 });
  assert.deepEqual(metrics, { w: 101, h: 32 });
  assert.equal(rectCalled, false);
  assert.deepEqual(subpixelNode.style, { width: '48px', height: '32px' });
});

test('[业务] free-text-toolbar：shouldIgnoreEditorBlur 放行工具条与预设菜单且 resolveFontSizeCommit 规整数字草稿（#200）', () => {
  const editorEl = { contains: target => target?.inEditor === true };
  const toolbarInput = { closest: sel => (sel.includes('free-text-toolbar') ? {} : null) };
  const presetMenuItem = { closest: sel => (sel.includes('[role="menu"]') ? {} : null) };
  const canvasPlane = { closest: () => null };

  assert.equal(shouldIgnoreEditorBlur(editorEl, { relatedTarget: { inEditor: true } }), true);
  assert.equal(shouldIgnoreEditorBlur(editorEl, { relatedTarget: toolbarInput }), true);
  assert.equal(shouldIgnoreEditorBlur(editorEl, { relatedTarget: presetMenuItem }), true);
  assert.equal(shouldIgnoreEditorBlur(editorEl, { relatedTarget: canvasPlane }), false);
  assert.equal(shouldIgnoreEditorBlur(editorEl, { relatedTarget: null }), false);

  assert.equal(resolveFontSizeCommit('24', 16), 24);
  assert.equal(resolveFontSizeCommit('96', 16), 96);
  assert.equal(resolveFontSizeCommit('2', 16), 8);
  assert.equal(resolveFontSizeCommit('999', 16), 256);
  assert.equal(resolveFontSizeCommit('', 16), 16);
  assert.equal(resolveFontSizeCommit('abc', 20), 20);
});
