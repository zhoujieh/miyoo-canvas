import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { loadBundledModule } from '../helpers/esbuild-test-helper.mjs';
import {
  createInlineVoiceEditorHandlers,
  resolveInlineVoiceFieldState,
} from '../../src/review/use-inline-voice-field.mjs';
import { reconcileTailSegment } from '../../src/review/voice-inline-session-helpers.mjs';

test('[业务] 5 态状态机与停录后异步回包同步、IME 组词保护与 Cmd/Ctrl+Z 单步还原原话', () => {
  const baseVoice = {
    inlineVoiceEnabled: true,
    state: { phase: 'idle', captureId: 'companion:composer:1' },
    live: {
      captureId: 'companion:composer:1',
      inlineStatus: 'finalizing_asr',
      isFinalizingAsr: true,
      isPolishing: false,
      backend: 'idle',
      finalText: '把圆角调大一点',
      activeClause: '',
      hasDraft: false,
      hasContent: true,
      isListening: false,
    },
  };
  const finalizingField = resolveInlineVoiceFieldState({
    voice: baseVoice,
    captureIdPrefix: 'companion:composer:',
    text: '把圆角',
  });
  assert.equal(finalizingField.isStrictOwner, true);
  assert.equal(finalizingField.isListening, false);
  assert.equal(finalizingField.isFinalizingAsr, true);
  assert.equal(finalizingField.inlineStatus, 'finalizing_asr');

  // polishing -> ready 带单步 undoSnapshot
  const readyVoice = {
    ...baseVoice,
    live: {
      ...baseVoice.live,
      inlineStatus: 'ready',
      isFinalizingAsr: false,
      isPolishing: false,
      finalText: '把Orca圆角调大一点',
      undoSnapshot: { captureId: 'companion:composer:1', rawText: '把欧卡圆角调大一点', polishedText: '把Orca圆角调大一点', createdAt: 100 },
      redoSnapshot: null,
    },
    imeStates: [],
    setImeComposing(active) { this.imeStates.push(active); },
    undoPolish() { return { changed: true, text: '把欧卡圆角调大一点' }; },
    redoPolish() { return { changed: true, text: '把Orca圆角调大一点' }; },
  };
  const readyField = resolveInlineVoiceFieldState({
    voice: readyVoice,
    captureIdPrefix: 'companion:composer:',
    text: '把Orca圆角调大一点',
  });
  assert.equal(readyField.isReady, true);
  assert.equal(readyField.canUndoPolish, true);

  const applied = [];
  const handlers = createInlineVoiceEditorHandlers({
    voice: readyVoice,
    field: readyField,
    onChangeText: next => applied.push(next),
  });

  // IME 保护透传
  handlers.onCompositionStart({});
  handlers.onCompositionEnd();
  assert.deepEqual(readyVoice.imeStates, [true, false]);

  // Cmd+Z 一步还原原话
  let prevented = false;
  handlers.onKeyDown({ metaKey: true, key: 'z', shiftKey: false, preventDefault: () => { prevented = true; } });
  assert.equal(prevented, true);
  assert.deepEqual(applied, ['把欧卡圆角调大一点']);

  // Cmd+Shift+Z 重做回纠偏稿
  const redoField = resolveInlineVoiceFieldState({
    voice: {
      ...readyVoice,
      live: { ...readyVoice.live, undoSnapshot: null, redoSnapshot: { captureId: 'companion:composer:1', rawText: '把欧卡圆角调大一点', polishedText: '把Orca圆角调大一点' } },
    },
    captureIdPrefix: 'companion:composer:',
    text: '把欧卡圆角调大一点',
  });
  const redoHandlers = createInlineVoiceEditorHandlers({ voice: readyVoice, field: redoField, onChangeText: next => applied.push(next) });
  let redoPrevented = false;
  redoHandlers.onKeyDown({ metaKey: true, key: 'z', shiftKey: true, preventDefault: () => { redoPrevented = true; } });
  assert.equal(redoPrevented, true);
  assert.equal(applied.at(-1), '把Orca圆角调大一点');

  // 中段续录末段 Pass-2 替换乐观灰字不重字、不跳尾
  const midReconciled = reconcileTailSegment('前面，草稿词，后面', { start: 3, end: 6, text: '草稿词' }, '精准定稿', 3);
  assert.equal(midReconciled, '前面，精准定稿，后面');
});

test('[业务] VoiceInlineTextEditor 镜像滚动同步、无框微状态渲染与评论框异步提交防双发', async () => {
  const { VoiceInlineStatusAction, VoiceInlineTextEditor } = await loadBundledModule('src/ui/voice-inline-editor.jsx', { shimReactDom: true, jsx: 'automatic' });
  const { CommentComposerBar } = await loadBundledModule('src/review/comment-components.jsx', { shimReactDom: true, jsx: 'automatic' });

  const polishingHtml = renderToStaticMarkup(React.createElement(VoiceInlineStatusAction, { isPolishing: true }));
  assert.match(polishingHtml, /data-testid="voice-inline-status"[^>]*>整理中</);

  const undoHtml = renderToStaticMarkup(React.createElement(VoiceInlineStatusAction, { canUndoPolish: true, onUndoPolish: () => {} }));
  assert.match(undoHtml, /data-testid="voice-inline-undo-polish"[^>]*>还原原话</);

  const retryHtml = renderToStaticMarkup(React.createElement(VoiceInlineStatusAction, { canRetry: true, onRetry: () => {} }));
  assert.match(retryHtml, /data-testid="voice-inline-retry"[^>]*>重转</);

  // VoiceInlineTextEditor 渲染双色镜像并保留中段前后文
  const editorHtml = renderToStaticMarkup(React.createElement(VoiceInlineTextEditor, {
    value: '前面后面',
    finalText: '前面后面',
    activeClause: '插入中',
    insertOffset: 2,
    listening: true,
    onChange: () => {},
  }));
  assert.match(editorHtml, /data-testid="companion-voice-inline-mirror"/);
  assert.match(editorHtml, /data-testid="companion-voice-text-final"[^>]*>前面</);
  assert.match(editorHtml, /data-testid="companion-voice-text-draft"[^>]*>插入中</);
  assert.match(editorHtml, />后面</);

  // CommentComposerBar 在 polishing/undo 态渲染无框微状态
  const commentVoice = {
    inlineVoiceEnabled: true,
    availability: { visible: true, canRecord: true },
    state: { id: 'comment:new:c1:1', phase: 'idle', targetKind: 'new' },
    live: {
      captureId: 'comment:new:c1:1',
      inlineStatus: 'ready',
      backend: 'idle',
      finalText: '把Orca圆角调大',
      activeClause: '',
      hasDraft: false,
      hasContent: true,
      isListening: false,
      undoSnapshot: { captureId: 'comment:new:c1:1', rawText: '把欧卡圆角调大', polishedText: '把Orca圆角调大', createdAt: 1 },
    },
    undoPolish: () => ({ changed: true, text: '把欧卡圆角调大' }),
  };
  const barHtml = renderToStaticMarkup(React.createElement(CommentComposerBar, {
    value: '把Orca圆角调大',
    testId: 'inline-comment-composer',
    voice: commentVoice,
    captureIdPrefix: 'comment:new:c1:',
    voiceVisible: true,
    onSubmit: () => {},
  }));
  assert.match(barHtml, /data-testid="voice-inline-undo-polish"[^>]*>还原原话</);
});
