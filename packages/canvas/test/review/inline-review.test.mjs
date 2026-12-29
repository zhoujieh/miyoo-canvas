import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  CARD_WIDTH,
  COMPOSER_MIN_HEIGHT,
  COMPOSER_WIDTH,
  PIN_SIZE,
  computeInlineSurfacePosition,
  markerCameraShift,
  resolveDensePinLayouts,
} from '../../src/review/review-geometry.mjs';
import { canvasRoot, loadBundledModule } from '../helpers/esbuild-test-helper.mjs';

test('对齐虚线保留 CSS 透明度过渡，标记和共享提示由 Motion 驱动', async () => {
  const { useGuides } = await loadBundledModule('src/canvas/canvas-guides.jsx');
  function Guides() {
    return useGuides({ alignment: [{ id: 'horizontal' }], overlaysVisible: true }).guideLayer;
  }
  const guides = renderToStaticMarkup(React.createElement(Guides));
  assert.match(guides, /<g data-motion-presence="guide"[^>]*>.*data-board-alignment/);
  assert.doesNotMatch(guides, /data-motion-mini/);
  const { Presence } = await loadBundledModule('src/ui/motion/index.jsx');
  for (const motion of ['anchor', 'fast', 'notice', 'fade']) {
    const html = renderToStaticMarkup(React.createElement(Presence, { show: true, motion }));
    assert.match(html, /data-motion-mini="true"/);
  }
});

test('就地输入条按最小平移与翻转避开边界与目标元素', () => {
  const bounds = { left: 0, top: 0, right: 800, bottom: 600 };

  // 常规居中：优先停在落点右侧且不与 28px 头像重叠
  const normal = computeInlineSurfacePosition({
    point: { x: 200, y: 200 },
    bounds,
    surfaceWidth: COMPOSER_WIDTH,
    surfaceHeight: COMPOSER_MIN_HEIGHT,
  });
  assert.equal(normal.placement, 'right');
  assert.equal(normal.flipped, false);
  assert.ok(normal.left >= 200 + PIN_SIZE / 2);

  // 靠近右边界：自动向左侧翻转
  const nearRight = computeInlineSurfacePosition({
    point: { x: 740, y: 200 },
    bounds,
    surfaceWidth: COMPOSER_WIDTH,
    surfaceHeight: COMPOSER_MIN_HEIGHT,
  });
  assert.equal(nearRight.placement, 'left');
  assert.equal(nearRight.flipped, true);
  assert.ok(nearRight.left + nearRight.width <= bounds.right - 8);

  // 右侧存在目标按钮元素：避开目标区域翻转到左侧
  const avoidTarget = computeInlineSurfacePosition({
    point: { x: 400, y: 260 },
    bounds,
    surfaceWidth: CARD_WIDTH,
    surfaceHeight: 180,
    targetRect: { left: 420, top: 180, width: 240, height: 180 },
  });
  assert.equal(avoidTarget.placement, 'left');
});

test('密集气泡在正常缩放下自动避让不重叠，低缩放下聚合为簇', () => {
  const overlappingPins = [
    { id: 'p1', scene: 'cart', x: 100, y: 100 },
    { id: 'p2', scene: 'cart', x: 102, y: 102 },
    { id: 'p3', scene: 'cart', x: 104, y: 100 },
  ];

  const spread = resolveDensePinLayouts(overlappingPins, { zoom: 1, minSpacing: 32 });
  assert.equal(spread.length, 3);
  for (let i = 0; i < spread.length; i += 1) {
    for (let j = i + 1; j < spread.length; j += 1) {
      const dist = Math.hypot(spread[i].displayX - spread[j].displayX, spread[i].displayY - spread[j].displayY);
      assert.ok(dist >= 31.9, `pin ${i} 与 ${j} 距离 ${dist} 过近`);
    }
  }

  const clustered = resolveDensePinLayouts(overlappingPins, { zoom: 0.45 });
  assert.equal(clustered.length, 1);
  assert.equal(clustered[0].type, 'cluster');
  assert.equal(clustered[0].items.length, 3);
  const dense = Array.from({ length: 30 }, (_, i) => ({ id: 'note-' + i, scene: 'cart', x: 220, y: 140 + i % 3 * 48 }));
  assert.equal(resolveDensePinLayouts(dense, { zoom: 0.8 }).length, 3);
  for (const zoom of [0.8, 1]) {
    const positions = resolveDensePinLayouts(dense, { zoom, activeId: 'note-1' });
    assert.equal(positions.length, zoom < 1 ? 4 : 30);
    assert.equal(positions[0].lead.id, 'note-1');
    assert.deepEqual([positions[0].displayX, positions[0].displayY], [220, 188]);
    for (const [i, a] of positions.entries()) for (const b of positions.slice(i + 1)) {
      assert.ok(Math.hypot(a.displayX - b.displayX, a.displayY - b.displayY) >= 32, '密集头像及簇不可重叠');
    }
  }
});

test('评论输入框遵守 Enter 提交、Shift+Enter 换行、空白禁发及中文选词防误发', async () => {
  const { handleCommentTextareaKeyDown } = await loadBundledModule('src/review/annotation-input.jsx');

  let submitted = 0;
  let dismissed = 0;
  const makeEvent = (key, extra = {}) => {
    let prevented = false;
    let stopped = false;
    return {
      key,
      shiftKey: false,
      metaKey: false,
      ctrlKey: false,
      altKey: false,
      keyCode: key === 'Enter' ? 13 : 27,
      nativeEvent: { isComposing: false },
      target: { tagName: 'TEXTAREA' },
      preventDefault() { prevented = true; },
      stopPropagation() { stopped = true; },
      get prevented() { return prevented; },
      get stopped() { return stopped; },
      ...extra,
    };
  };

  // IME 选词期间绝不误提交或收起
  assert.equal(
    handleCommentTextareaKeyDown(
      makeEvent('Enter', { nativeEvent: { isComposing: true } }),
      { onSubmit: () => { submitted += 1; } },
    ),
    false,
  );
  assert.equal(
    handleCommentTextareaKeyDown(
      makeEvent('Enter', { keyCode: 229 }),
      { onSubmit: () => { submitted += 1; } },
    ),
    false,
  );
  assert.equal(submitted, 0);

  // Shift+Enter 换行不触发提交
  const shiftEnter = makeEvent('Enter', { shiftKey: true });
  assert.equal(
    handleCommentTextareaKeyDown(shiftEnter, { onSubmit: () => { submitted += 1; } }),
    false,
  );
  assert.equal(shiftEnter.prevented, false);
  assert.equal(submitted, 0);

  // 空白禁止发送（但阻止默认提交换行）
  const blankEnter = makeEvent('Enter');
  assert.equal(
    handleCommentTextareaKeyDown(blankEnter, { canSubmit: false, onSubmit: () => { submitted += 1; } }),
    false,
  );
  assert.equal(submitted, 0);

  // 非空白 Enter 提交
  const validEnter = makeEvent('Enter');
  assert.equal(
    handleCommentTextareaKeyDown(validEnter, { canSubmit: true, onSubmit: () => { submitted += 1; } }),
    true,
  );
  assert.equal(validEnter.prevented, true);
  assert.equal(submitted, 1);

  // Escape 就地收起
  const esc = makeEvent('Escape');
  assert.equal(
    handleCommentTextareaKeyDown(esc, { onDismiss: () => { dismissed += 1; } }),
    true,
  );
  assert.equal(esc.prevented, true);
  assert.equal(esc.stopped, true);
  assert.equal(dismissed, 1);
});

test('独立就地评论层渲染落点输入条（无新建标注标题/关闭栏）与原地展开讨论卡片', async () => {
  const { InlineReviewOverlay } = await loadBundledModule('src/review/inline-review.jsx');

  const authorProfile = { name: '阿杰', avatar: { kind: 'preset', id: 'miyoo-1' } };
  const bounds = { left: 0, top: 0, right: 1024, bottom: 720 };

  // 1. 落点输入态：展示圆形头像落点与磨砂圆角输入条，去掉「新建标注」与关闭栏，输入框内不再重复渲染头像设置触发器
  const addMarkup = renderToStaticMarkup(React.createElement(InlineReviewOverlay, {
    visible: true,
    commentMode: true,
    pointer: { x: 180, y: 120 },
    draft: { type: 'add', id: 'd-1', text: '' },
    draftPoint: { x: 300, y: 260 },
    bounds,
    authorProfile,
    onChangeAuthorName: () => {},
  }));
  assert.match(addMarkup, /data-testid="inline-draft-pin"/);
  assert.match(addMarkup, /data-testid="inline-comment-composer"/);
  assert.doesNotMatch(addMarkup, /设置评论头像与昵称/);
  assert.doesNotMatch(addMarkup, /新建标注/);
  assert.doesNotMatch(addMarkup, /关闭标注/);

  // 2. 提交后原地展开讨论卡片：姓名、头像、时间、原文、连续回复、编辑删除与可选标记已验证
  const note = {
    id: 'a-1',
    scene: 'cart',
    text: '按钮后面加上选中件数',
    author: '阿杰',
    'x-author-avatar': { kind: 'preset', id: 'miyoo-1' },
    createdAt: '2026-12-11T10:00:00.000Z',
    'x-replies': [
      {
        id: 'r-1',
        author: '阿杰',
        text: '选了两件，仍然没显示件数。',
        createdAt: '2026-12-11T10:05:00.000Z',
      },
    ],
  };
  const bubbleMarkup = renderToStaticMarkup(React.createElement(InlineReviewOverlay, {
    visible: true,
    pins: [{ id: 'a-1', scene: 'cart', x: 300, y: 260 }],
    itemsById: new Map([['a-1', note]]),
    activeNote: note, replying: true,
    activePoint: { x: 300, y: 260 },
    bounds,
    authorProfile,
    canVerify: true,
    replyDraft: { text: '', attachments: [], waiting: 0, error: '' },
  }));
  assert.match(bubbleMarkup, /data-testid="inline-comment-bubble"/);
  assert.match(bubbleMarkup, /按钮后面加上选中件数/);
  assert.match(bubbleMarkup, /选了两件，仍然没显示件数。/);
  assert.match(bubbleMarkup, /阿杰/);
  assert.match(bubbleMarkup, /data-testid="comment-complete-action"/);
  assert.match(bubbleMarkup, /data-annotation-status-action="标记已完结"/);
  assert.doesNotMatch(bubbleMarkup, /ui-verify-button/);

  // 2b. 返修中（deliveredRevision > 0 的 pending 态）与 done 态均渲染右上角 ✓ 一键完结按钮；执行中（notified/acked）与已完结不渲染
  const deliveredPendingBubble = renderToStaticMarkup(React.createElement(InlineReviewOverlay, {
    visible: true,
    pins: [{ id: 'a-1', scene: 'cart', x: 300, y: 260 }],
    itemsById: new Map([['a-1', note]]),
    changeItemsByAnnotationId: new Map([['a-1', {
      id: 'comment:a-1',
      kind: 'comment',
      status: 'pending',
      deliveredRevision: 1,
      revision: 2,
    }]]),
    activeNote: note,
    activePoint: { x: 300, y: 260 },
    bounds,
    authorProfile,
  }));
  assert.match(deliveredPendingBubble, /data-testid="comment-complete-action"/);
  assert.match(deliveredPendingBubble, /data-annotation-status-action="标记已完结"/);

  const doneBubble = renderToStaticMarkup(React.createElement(InlineReviewOverlay, {
    visible: true,
    pins: [{ id: 'a-1', scene: 'cart', x: 300, y: 260 }],
    itemsById: new Map([['a-1', note]]),
    changeItemsByAnnotationId: new Map([['a-1', {
      id: 'comment:a-1',
      kind: 'comment',
      status: 'done',
      deliveredRevision: 1,
      revision: 1,
      hasUnverifiedFollowUp: false,
    }]]),
    activeNote: note,
    activePoint: { x: 300, y: 260 },
    bounds,
    authorProfile,
    canVerify: true,
  }));
  assert.match(doneBubble, /data-testid="comment-complete-action"/);
  assert.match(doneBubble, /data-annotation-status-action="验收通过"/);
  assert.doesNotMatch(doneBubble, /data-unified-state=/);
  assert.doesNotMatch(doneBubble, /ui-verify-button/);

  const inFlightBubble = renderToStaticMarkup(React.createElement(InlineReviewOverlay, {
    visible: true,
    pins: [{ id: 'a-1', scene: 'cart', x: 300, y: 260 }],
    itemsById: new Map([['a-1', note]]),
    changeItemsByAnnotationId: new Map([['a-1', {
      id: 'comment:a-1',
      kind: 'comment',
      status: 'notified',
      deliveredRevision: 1,
      revision: 1,
    }]]),
    activeNote: note,
    activePoint: { x: 300, y: 260 },
    bounds,
    authorProfile,
  }));
  assert.doesNotMatch(inFlightBubble, /data-testid="comment-complete-action"/);
  assert.doesNotMatch(inFlightBubble, /data-unified-state=/);
  const reading = renderToStaticMarkup(React.createElement(InlineReviewOverlay, {
    visible: true, pins: [], itemsById: new Map([[note.id, note]]), activeNote: note,
    activePoint: { x: 300, y: 260 }, bounds, authorProfile,
  }));
  assert.match(reading, /选了两件，仍然没显示件数/);
  assert.doesNotMatch(reading, /inline-reply-form|textarea/);
  assert.match(bubbleMarkup, /placeholder="回复…"/);
  assert.match(bubbleMarkup, /更多操作/);

  // 3. overlays===false（showPassivePins=false）时隐藏被动图钉，保留评论模式指针头像；全局设置入口已常驻工作区右上角
  const hiddenPassiveMarkup = renderToStaticMarkup(React.createElement(InlineReviewOverlay, {
    visible: true,
    showPassivePins: false,
    commentMode: true,
    pointer: { x: 240, y: 180 },
    pins: [{ id: 'a-1', scene: 'cart', x: 300, y: 260 }],
    parked: [{ id: 'p-1', scene: 'cart', x: 120, y: 120 }],
    itemsById: new Map([['a-1', note]]),
    bounds,
    authorProfile,
    onChangeAuthorName: () => {},
  }));
  assert.doesNotMatch(hiddenPassiveMarkup, /data-testid="comment-author-chip"/);
  assert.doesNotMatch(hiddenPassiveMarkup, /查看历史/);
  assert.match(hiddenPassiveMarkup, /data-testid="comment-pointer-avatar"/);
  assert.doesNotMatch(hiddenPassiveMarkup, /data-testid="inline-screen-pin"/);
  assert.doesNotMatch(hiddenPassiveMarkup, /data-testid="inline-parked-pin"/);
});

test('右上角全局设置入口仅保留头像，点击直接打开统一右侧侧边栏并具备 dialog ARIA 属性', async () => {
  const { GlobalSettingsMenu } = await loadBundledModule('src/workspace/global-settings-menu.jsx');
  const triggerMarkup = renderToStaticMarkup(React.createElement(GlobalSettingsMenu, {
    profile: { name: '阿杰', avatar: { kind: 'preset', id: 'p1' } },
    sections: [{ id: 'a11y', label: '显示与无障碍', content: React.createElement('span', null, '无障碍模式') }],
  }));
  assert.match(triggerMarkup, /class="[^"]*global-settings-trigger[^"]*"/);
  assert.match(triggerMarkup, /aria-label="全局设置"/);
  assert.match(triggerMarkup, /aria-haspopup="dialog"/);
  assert.match(triggerMarkup, /aria-expanded="false"/);
  assert.doesNotMatch(triggerMarkup, />阿杰</);
  assert.doesNotMatch(triggerMarkup, /global-settings-profile-panel/);

  const menuSource = readFileSync(path.join(canvasRoot, 'src/workspace/global-settings-menu.jsx'), 'utf8');
  assert.doesNotMatch(menuSource, /<DropdownMenu/);
  assert.doesNotMatch(menuSource, /<(?:Drawer|Collapsible|Dialog)\b/);
  assert.doesNotMatch(menuSource, /createPortal\(/, '全局设置必须走底座 SettingsSheet/OverlayPortal，禁止裸调 createPortal');

  const workspaceSource = readFileSync(path.join(canvasRoot, 'src/workspace.jsx'), 'utf8');
  assert.match(workspaceSource, /data-testid="comment-author-chip"[\s\S]*<GlobalSettingsMenu[\s\S]*capabilities=\{capabilities\}/);
  assert.match(menuSource, /id:\s*'theme'[\s\S]*global-settings-theme/);
  assert.doesNotMatch(menuSource, /global-settings-a11y/);
  assert.match(menuSource, /id:\s*'font-size'[\s\S]*label:\s*'字体大小'[\s\S]*global-settings-font-size/);
  assert.match(menuSource, /<SettingsSheet[\s\S]*placement="top-start"[\s\S]*global-settings-panel/);

  const leftNavSource = readFileSync(path.join(canvasRoot, 'src/workspace/workspace-left-nav.jsx'), 'utf8');
  assert.match(leftNavSource, /<ThemeToggle\s*\/>/);

  const boardPropsSource = readFileSync(path.join(canvasRoot, 'src/board/board-properties.jsx'), 'utf8');
  assert.match(boardPropsSource, /画布全局[\s\S]*boardGlobal/);
  assert.doesNotMatch(boardPropsSource, /data-testid="board-global-set-default"/);
  assert.match(boardPropsSource, /label="设为当前场景默认"[\s\S]*data-testid="board-global-scene-scope"/);
  assert.match(boardPropsSource, /label="隐藏设备刘海"[\s\S]*data-testid="board-global-hide-device-notch"/);

  const workspaceCss = readFileSync(path.join(canvasRoot, 'src/workspace.css'), 'utf8');
  assert.match(workspaceCss, /:root\[data-hide-device-notch="true"\]\s*:is\(\.device-island,\s*\.device-duo-camera\)\s*\{\s*display:\s*none;\s*\}/);
  assert.match(workspaceCss, /:is\(\.device-status,\s*\.device-duo-status\)\s*\.ui-text\s*\{[^}]*font-weight:\s*var\(--font-weight-semibold\);/);

  const statusBarSource = readFileSync(path.join(canvasRoot, 'src/workspace/status-bar.jsx'), 'utf8');
  assert.doesNotMatch(statusBarSource, /ThemeToggle/);

  const shellCss = readFileSync(path.join(canvasRoot, 'src/ui/shell.css'), 'utf8');
  const motionCss = readFileSync(path.join(canvasRoot, 'src/ui/motion/motion.css'), 'utf8');
  assert.doesNotMatch(shellCss, /dialog\.ui-drawer\.global-settings-drawer/, '废弃的 Drawer 覆盖补丁已彻底清除');
  assert.doesNotMatch(motionCss, /dialog\.ui-drawer\.global-settings-drawer/, '废弃的 Drawer 动效补丁已彻底清除');
  assert.doesNotMatch(shellCss, /\.global-settings-panel\s*\{/, '旧全高全局设置私有样式已从 ui/shell.css 清删');

  const { ReviewAuthorEditor } = await loadBundledModule('src/review/review-author-popover.jsx');
  const editorMarkup = renderToStaticMarkup(React.createElement(ReviewAuthorEditor, {
    profile: { name: '阿杰', avatar: { kind: 'preset', id: 'p1' } },
  }));
  assert.match(editorMarkup, /class="review-portrait-grid"[\s\S]*data-testid="review-avatar-upload"[\s\S]*data-portrait-id="miyoo-1"/);
  assert.match(editorMarkup, /<button(?=[^>]*data-testid="review-avatar-upload")(?=[^>]*aria-label="上传头像")[^>]*>/);
  assert.doesNotMatch(editorMarkup, />上传头像</);
});

test('标记镜头居中范围，保留右展空间，纵向越界直接回中线', () => {
  const bounds = { left: 200, top: 50, right: 1200, bottom: 850 };
  const shift = (x, y) => markerCameraShift({ x, y }, bounds);
  assert.deepEqual(shift(700, 450), { dx: 0, dy: 0 });
  assert.deepEqual(shift(400, 330), { dx: 0, dy: 0 });
  assert.deepEqual(shift(399, 329), { dx: 301, dy: 121 });
  assert.deepEqual(shift(845, 570), { dx: 0, dy: 0 });
  assert.deepEqual(shift(846, 571), { dx: -146, dy: -121 });
  assert.deepEqual(shift(1190, 450), { dx: -490, dy: 0 });
  const narrow = { ...bounds, left: 0, right: 310 };
  assert.equal(markerCameraShift({ x: 180, y: 80 }, narrow).dx, 25 - 180);
});

test('#71 评论就地直发快捷键优先级（Enter 交给 Agent / Cmd+Enter 仅保存）及画布图钉干净头像、验证同步隐藏与编辑胶囊样式', async () => {
  const { handleCommentTextareaKeyDown } = await loadBundledModule('src/review/annotation-input.jsx');
  let savedCount = 0;
  let directCount = 0;
  const makeEvent = extra => ({
    key: 'Enter',
    shiftKey: false,
    metaKey: false,
    ctrlKey: false,
    altKey: false,
    target: { tagName: 'TEXTAREA' },
    preventDefault() {},
    stopPropagation() {},
    ...extra,
  });

  // IME 选词期间拦截 Enter 与 Cmd/Ctrl+Enter
  assert.equal(handleCommentTextareaKeyDown(makeEvent({ metaKey: true, isComposing: true }), {
    onSubmit: () => { savedCount += 1; },
    onDirectSubmit: () => { directCount += 1; },
  }), false);
  assert.equal(savedCount, 0);
  assert.equal(directCount, 0);

  // 有直发通道时：普通 Enter 直接交给 Agent；Cmd/Ctrl+Enter 仅保存
  assert.equal(handleCommentTextareaKeyDown(makeEvent({}), {
    onSubmit: () => { savedCount += 1; },
    onDirectSubmit: () => { directCount += 1; },
  }), true);
  assert.equal(savedCount, 0);
  assert.equal(directCount, 1);

  assert.equal(handleCommentTextareaKeyDown(makeEvent({ metaKey: true }), {
    onSubmit: () => { savedCount += 1; },
    onDirectSubmit: () => { directCount += 1; },
  }), true);
  assert.equal(handleCommentTextareaKeyDown(makeEvent({ ctrlKey: true }), {
    onSubmit: () => { savedCount += 1; },
    onDirectSubmit: () => { directCount += 1; },
  }), true);
  assert.equal(savedCount, 2);
  assert.equal(directCount, 1);

  // 无直发通道时：普通 Enter 回退为仅保存提交
  assert.equal(handleCommentTextareaKeyDown(makeEvent({}), {
    onSubmit: () => { savedCount += 1; },
  }), true);
  assert.equal(savedCount, 3);

  // InlineReviewOverlay：评论输入框旁「交给 Agent」（主操作 type=submit）与「仅保存评论」按钮
  const { InlineReviewOverlay } = await loadBundledModule('src/review/inline-review.jsx');
  const authorProfile = { name: '阿杰', avatar: { kind: 'preset', id: 'miyoo-1' } };
  const bounds = { left: 0, top: 0, right: 1024, bottom: 720 };

  const composerHtml = renderToStaticMarkup(React.createElement(InlineReviewOverlay, {
    visible: true,
    commentMode: true,
    draft: { type: 'add', id: 'd-direct', text: '把按钮改圆润' },
    draftPoint: { x: 240, y: 200 },
    bounds,
    authorProfile,
    hasWakeableAgent: true,
    onSubmitDirect: () => {},
  }));
  const directBtnMatch = composerHtml.match(/<button[^>]*data-testid="comment-direct-dispatch"[^>]*>/);
  const saveBtnMatch = composerHtml.match(/<button[^>]*data-testid="comment-save-only"[^>]*>/);
  assert.ok(directBtnMatch && /type="submit"/.test(directBtnMatch[0]));
  assert.ok(saveBtnMatch && /type="button"/.test(saveBtnMatch[0]));
  assert.match(composerHtml, /aria-label="交给 AI"/);
  assert.match(composerHtml, /aria-label="仅保存评论"/);
  assert.match(composerHtml, /placeholder="添加评论…"/);
  assert.doesNotMatch(composerHtml, /data-target-agent-brand=/);

  const brandedComposerHtml = renderToStaticMarkup(React.createElement(InlineReviewOverlay, {
    visible: true,
    commentMode: true,
    draft: { type: 'add', id: 'd-direct-brand', text: '把按钮改圆润' },
    draftPoint: { x: 240, y: 200 },
    bounds,
    authorProfile,
    hasWakeableAgent: true,
    targetAgent: { agentId: 'orca-claude', name: 'claude-code', brand: 'claude', brandLabel: 'Claude', displayName: 'Claude', canWake: true },
    onSubmitDirect: () => {},
  }));
  assert.match(brandedComposerHtml, /data-testid="comment-direct-dispatch"[^>]*data-target-agent-brand="claude"/);
  assert.match(brandedComposerHtml, /class="agent-target-icon"[^>]*data-agent-brand="claude"[^>]*><svg class="agent-brand-svg"/);

  const fallbackComposerHtml = renderToStaticMarkup(React.createElement(InlineReviewOverlay, {
    visible: true,
    commentMode: true,
    draft: { type: 'add', id: 'd-direct-fallback', text: '把按钮改圆润' },
    draftPoint: { x: 240, y: 200 },
    bounds,
    authorProfile,
    hasWakeableAgent: true,
    targetAgent: { agentId: 'custom-bot', name: 'DesignBot', canWake: true },
    onSubmitDirect: () => {},
  }));
  assert.match(fallbackComposerHtml, /data-testid="comment-direct-dispatch"[^>]*data-target-agent-brand="fallback"/);
  assert.match(fallbackComposerHtml, /agent-target-icon--initial[^>]*data-agent-initial="D"/);

  const composerSource = readFileSync(path.join(canvasRoot, 'src/review/comment-components.jsx'), 'utf8');
  assert.match(composerSource, /'交给 AI（Enter）'/);
  assert.match(composerSource, /'新建 AI 会话并发送（Enter）'/);
  assert.match(composerSource, /'暂未连接 AI，先存到修改单'/);

  // 追加评论回复同样复用 CommentComposerBar 并具备直发 Agent 能力
  const replyDirectHtml = renderToStaticMarkup(React.createElement(InlineReviewOverlay, {
    visible: true,
    itemsById: new Map([['n-reply', { id: 'n-reply', scene: 'cart', text: '把按钮改圆润', author: '阿杰', createdAt: '2026-12-15T00:00:00Z' }]]),
    activeNote: { id: 'n-reply', scene: 'cart', text: '把按钮改圆润', author: '阿杰', createdAt: '2026-12-15T00:00:00Z' },
    activePoint: { x: 240, y: 200 },
    replying: true,
    replyDraft: { text: '顺便把阴影减弱', attachments: [], waiting: 0, error: '' },
    bounds,
    authorProfile,
    hasWakeableAgent: true,
    targetAgent: { agentId: 'claude-1', name: 'claude-code', brand: 'claude', brandLabel: 'Claude', displayName: 'Claude', canWake: true },
    onSendReply: () => {},
    onSendReplyDirect: () => {},
  }));
  assert.match(replyDirectHtml, /data-testid="inline-reply-form"/);
  assert.match(replyDirectHtml, /comment-composer-bar/);
  assert.match(replyDirectHtml, /data-testid="comment-direct-dispatch"[^>]*data-target-agent-brand="claude"/);
  assert.match(replyDirectHtml, /data-testid="comment-save-only"/);

  const notes = [
    { id: 'n-q', scene: 'cart', text: '排队项', author: '阿杰' },
    { id: 'n-p', scene: 'cart', text: '处理项', author: '阿杰' },
    { id: 'n-v', scene: 'cart', text: '待验项', author: '阿杰' },
  ];
  const changeItemsByAnnotationId = new Map([
    ['n-q', {
      id: 'comment:n-q',
      unifiedState: 'queued',
      batch: { batchId: 'b1', status: 'notified', recallable: true },
      agent: { agentId: 'codex-1', label: 'Codex', brand: 'codex', color: '#4F7CFF' },
    }],
    ['n-p', {
      id: 'comment:n-p',
      unifiedState: 'processing',
      batch: { batchId: 'b2', status: 'acked', recallable: false },
      agent: { agentId: 'claude-1', label: 'Claude', brand: 'claude', color: '#147E72' },
    }],
    ['n-v', {
      id: 'comment:n-v',
      unifiedState: 'awaiting_verify',
      batch: { batchId: 'b3', status: 'done', recallable: false },
      agent: { agentId: 'gemini-1', label: 'Gemini', brand: 'gemini', color: '#10B981' },
    }],
  ]);

  const pinsHtml = renderToStaticMarkup(React.createElement(InlineReviewOverlay, {
    visible: true,
    pins: [
      { id: 'n-q', scene: 'cart', x: 100, y: 120 },
      { id: 'n-p', scene: 'cart', x: 200, y: 120 },
      { id: 'n-v', scene: 'cart', x: 300, y: 120 },
    ],
    itemsById: new Map(notes.map(n => [n.id, n])),
    changeItemsByAnnotationId,
    bounds,
    authorProfile,
  }));
  assert.doesNotMatch(pinsHtml, /data-unified-state=/);
  assert.doesNotMatch(pinsHtml, /canvas-screen-pin-status/);
  assert.doesNotMatch(pinsHtml, /--agent-color/);
  assert.doesNotMatch(pinsHtml, /agent-brand-svg/);
  assert.equal(pinsHtml.replace(/<[^>]+>/g, '').trim(), '');

  // 验证编辑态表单样式类名与胶囊固定大圆角 token（防止多行椭圆变形）
  const editBubbleHtml = renderToStaticMarkup(React.createElement(InlineReviewOverlay, {
    visible: true,
    pins: [{ id: 'n-q', scene: 'cart', x: 100, y: 120 }],
    itemsById: new Map(notes.map(n => [n.id, n])),
    activeNote: notes[0],
    activePoint: { x: 100, y: 120 },
    draft: { type: 'edit', id: 'n-q', text: '第一行\n第二行' },
    bounds,
    authorProfile,
  }));
  assert.match(editBubbleHtml, /class="canvas-comment-composer annotation-edit-form"/);
  const tokensCss = readFileSync(path.join(canvasRoot, 'src/tokens.css'), 'utf8');
  const shellCss = readFileSync(path.join(canvasRoot, 'src/ui/shell.css'), 'utf8');
  const motionCss = readFileSync(path.join(canvasRoot, 'src/ui/motion/motion.css'), 'utf8');
  const reviewInlineCss = readFileSync(path.join(canvasRoot, 'src/review/review-inline.css'), 'utf8');
  assert.match(tokensCss, /--rounded-capsule:\s*22px/);
  assert.match(shellCss, /\.annotation-edit-form[\s\S]*var\(--rounded-capsule\)/);
  assert.doesNotMatch(shellCss, /\.canvas-inline-reply-bar\s*\{\s*border-radius:\s*var\(--rounded-full\)/);
  assert.match(motionCss, /\.canvas-inline-stage \.canvas-inline-composer[\s\S]*var\(--rounded-capsule\)/);
  assert.match(reviewInlineCss, /\.canvas-inline-reply-bar,\s*\.annotation-edit-form\s*\{[^}]*background:\s*var\(--fill-hover\)/);

  const recallBubbleHtml = renderToStaticMarkup(React.createElement(InlineReviewOverlay, {
    visible: true,
    pins: [{ id: 'n-q', scene: 'cart', x: 100, y: 120 }],
    itemsById: new Map(notes.map(n => [n.id, n])),
    changeItemsByAnnotationId,
    activeNote: notes[0],
    activePoint: { x: 100, y: 120 },
    bounds,
    authorProfile,
    onRecallItem: () => {},
  }));
  assert.match(recallBubbleHtml, /data-testid="comment-recall-action"/);

  const ackedBubbleHtml = renderToStaticMarkup(React.createElement(InlineReviewOverlay, {
    visible: true,
    pins: [{ id: 'n-p', scene: 'cart', x: 200, y: 120 }],
    itemsById: new Map(notes.map(n => [n.id, n])),
    changeItemsByAnnotationId,
    activeNote: notes[1],
    activePoint: { x: 200, y: 120 },
    bounds,
    authorProfile,
    onRecallItem: () => {},
  }));
  assert.doesNotMatch(ackedBubbleHtml, /data-testid="comment-recall-action"/);

  // 返修 #3：已验证/已解决评论从画布可见标注中过滤，隐藏标点与弹窗
  const { filterVisibleReviewItems } = await loadBundledModule('src/review/canvas-review.jsx');
  const rawNotes = [
    { id: 'n-open', scene: 'cart', text: '仍未处理', status: 'open' },
    { id: 'n-verified-note', scene: 'cart', text: '标注已标验证', status: 'resolved', 'x-verified': true },
    { id: 'n-verified-sheet', scene: 'cart', text: '修改单刚核验', status: 'open' },
  ];
  const visibleNotes = filterVisibleReviewItems(rawNotes, new Map([
    ['n-verified-sheet', { id: 'comment:n-verified-sheet', status: 'verified' }],
  ]));
  assert.deepEqual(visibleNotes.map(n => n.id), ['n-open']);

  // #130 拔除旧锁：AI 干活期间不再隐藏评论气泡或禁止 Hover 展开，仅隐藏正由活跃光标占位的目标图钉
  const activeAgentUnlockedHtml = renderToStaticMarkup(React.createElement(InlineReviewOverlay, {
    visible: true,
    pins: [
      { id: 'n-q', scene: 'cart', x: 100, y: 120 },
      { id: 'n-p', scene: 'cart', x: 200, y: 120 },
    ],
    itemsById: new Map(notes.map(n => [n.id, n])),
    agents: [{ agentId: 'orca-1', boardId: 'cart', itemId: 'comment:n-p', action: 'editing' }],
    activeNote: notes[0],
    activePoint: { x: 100, y: 120 },
    bounds,
    authorProfile,
  }));
  assert.match(activeAgentUnlockedHtml, /data-testid="inline-comment-bubble"/);
  assert.match(activeAgentUnlockedHtml, /data-annotation-pin-id="n-q"/);
  assert.doesNotMatch(activeAgentUnlockedHtml, /data-annotation-pin-id="n-p"/);

  // #105 阶段3：仅 notified 且无 Agent 正在工作时，不再把评论气泡死锁隐藏，保留「标记已处理」出口
  const itemNotifiedUnlockedHtml = renderToStaticMarkup(React.createElement(InlineReviewOverlay, {
    visible: true,
    pins: [{ id: 'n-q', scene: 'cart', x: 100, y: 120 }],
    itemsById: new Map(notes.map(n => [n.id, n])),
    changeItemsByAnnotationId: new Map([['n-q', { id: 'comment:n-q', status: 'notified' }]]),
    onMarkHandled: () => {},
    activeNote: notes[0],
    activePoint: { x: 100, y: 120 },
    bounds,
    authorProfile,
  }));
  assert.match(itemNotifiedUnlockedHtml, /data-testid="inline-comment-bubble"/);
  assert.match(itemNotifiedUnlockedHtml, /data-testid="comment-mark-handled-action"/);

  const workspaceSrc = readFileSync(path.join(canvasRoot, 'src/workspace.jsx'), 'utf8');
  assert.match(workspaceSrc, /function handleDirectDispatchComment[\s\S]*dispatchWorkspaceComment/);
  assert.match(readFileSync(path.join(canvasRoot, 'src/workspace/use-workspace-bus-wiring.jsx'), 'utf8'), /async function dispatchWorkspaceComment[\s\S]*if \(ok\)[\s\S]*review\.closeActive\(\)/); assert.match(workspaceSrc, /suppressedBoardIds=\{suppressedAnnotationBoardIds\}/);

  // #130 拔除 isViewingBusy：suppressedBoardIds 仍暂隐刷新中的被动图钉，但不再强制隐藏已打开气泡
  const homeNote = { id: 'n-home', scene: 'home', text: '首页正常展示', status: 'open', author: '阿杰', createdAt: 3 };
  const multiBoardItems = new Map([
    ...notes.map(n => [n.id, n]),
    [homeNote.id, homeNote],
  ]);
  const multiBoardPins = [
    { id: 'n-q', scene: 'cart', x: 100, y: 120 },
    { id: 'n-home', scene: 'home', x: 180, y: 160 },
  ];
  const suppressedCartHtml = renderToStaticMarkup(React.createElement(InlineReviewOverlay, {
    visible: true,
    suppressedBoardIds: new Set(['cart']),
    pins: multiBoardPins,
    itemsById: multiBoardItems,
    activeNote: notes[0],
    activePoint: { x: 100, y: 120 },
    bounds,
    authorProfile,
  }));
  assert.doesNotMatch(suppressedCartHtml, /data-annotation-pin-id="n-q"/);
  assert.match(suppressedCartHtml, /data-testid="inline-comment-bubble"/);
  assert.match(suppressedCartHtml, /data-annotation-pin-id="n-home"/);

  const restoredCartHtml = renderToStaticMarkup(React.createElement(InlineReviewOverlay, {
    visible: true,
    suppressedBoardIds: new Set(),
    pins: multiBoardPins,
    itemsById: multiBoardItems,
    activeNote: notes[0],
    activePoint: { x: 100, y: 120 },
    bounds,
    authorProfile,
  }));
  assert.match(restoredCartHtml, /data-annotation-pin-id="n-q"/);
  assert.match(restoredCartHtml, /data-annotation-pin-id="n-home"/);
  assert.match(restoredCartHtml, /data-testid="inline-comment-bubble"/);
});

test('删除评论与删除回复确认弹窗在 pointer-events: none 舞台内仍可恢复点击响应（Refs #90）', async () => {
  const { InlineReviewOverlay } = await loadBundledModule('src/review/inline-review.jsx');
  const note = { id: 'n-del', scene: 'cart', text: '待删除评论', status: 'open', author: '阿杰', createdAt: 1 };
  const baseProps = {
    visible: true,
    pins: [{ id: 'n-del', scene: 'cart', x: 100, y: 120 }],
    itemsById: new Map([[note.id, note]]),
    activeNote: note,
    activePoint: { x: 100, y: 120 },
    bounds: { left: 0, top: 0, right: 900, bottom: 700 },
    authorProfile: { name: '阿杰', avatarId: 'avatar-1', avatarUrl: '' },
  };

  const commentDialogHtml = renderToStaticMarkup(React.createElement(InlineReviewOverlay, {
    ...baseProps,
    removeTarget: { id: 'n-del' },
  }));
  assert.match(commentDialogHtml, /role="alertdialog"/);
  assert.match(commentDialogHtml, /删除评论？/);
  assert.match(commentDialogHtml, /取消/);
  assert.match(commentDialogHtml, /删除/);

  const replyDialogHtml = renderToStaticMarkup(React.createElement(InlineReviewOverlay, {
    ...baseProps,
    removeTarget: { id: 'n-del', replyId: 'r-1' },
  }));
  assert.match(replyDialogHtml, /role="alertdialog"/);
  assert.match(replyDialogHtml, /删除回复？/);

  const motionCss = readFileSync(path.join(canvasRoot, 'src/ui/motion/motion.css'), 'utf8');
  assert.match(
    motionCss,
    /:is\(\[popover\]:popover-open,\s*dialog\.ui-dialog\[open\],\s*dialog\.ui-drawer\[open\]\)\s*\{[^}]*pointer-events:\s*auto;/,
  );
});

test('[业务] inline-review：评论/回复框精简占位去头像、多行换布局与 VoicePill 紧凑录音态（#174）', async () => {
  const { InlineReviewOverlay } = await loadBundledModule('src/review/inline-review.jsx');
  const { VoicePill } = await loadBundledModule('src/ui/voice-pill.jsx');
  const { COMPOSER_WIDTH, VOICE_COMPOSER_WIDTH } = await loadBundledModule('src/review/review-geometry.mjs');

  assert.ok(VOICE_COMPOSER_WIDTH > 0 && VOICE_COMPOSER_WIDTH < COMPOSER_WIDTH);

  const bounds = { left: 0, top: 0, right: 1024, bottom: 720 };
  const authorProfile = { name: '阿杰', avatar: { kind: 'preset', id: 'miyoo-1' } };
  const composerHtml = renderToStaticMarkup(React.createElement(InlineReviewOverlay, {
    visible: true,
    commentMode: true,
    draft: { type: 'add', id: 'd-174', text: '' },
    draftPoint: { x: 240, y: 200 },
    bounds,
    authorProfile,
    onChangeAuthorName: () => {},
    onSubmitDirect: () => {},
  }));
  assert.doesNotMatch(composerHtml, /review-author-trigger|设置评论头像与昵称/);
  assert.match(composerHtml, /placeholder="添加评论…"/);
  assert.doesNotMatch(composerHtml, /data-multiline="true"/);
  assert.match(composerHtml, /class="canvas-inline-composer-footer"/);

  const multilineComposerHtml = renderToStaticMarkup(React.createElement(InlineReviewOverlay, {
    visible: true,
    commentMode: true,
    draft: { type: 'add', id: 'd-174-ml', text: '第一行\n第二行' },
    draftPoint: { x: 240, y: 200 },
    bounds,
    authorProfile,
    onSubmitDirect: () => {},
  }));
  assert.match(multilineComposerHtml, /data-multiline="true"/);
  assert.match(multilineComposerHtml, /class="canvas-inline-composer-footer"/);

  const voiceOverlayHtml = renderToStaticMarkup(React.createElement(InlineReviewOverlay, {
    visible: true,
    bounds,
    authorProfile,
    voicePoint: { x: 240, y: 200 },
    voice: {
      state: { phase: 'recording', targetKind: 'new', expanded: true, elapsedMs: 12000, warned: false, confirmCancel: false },
      levels: [0.2, 0.4, 0.6],
    },
  }));
  assert.match(voiceOverlayHtml, new RegExp(`width:${VOICE_COMPOSER_WIDTH}px`));
  assert.match(voiceOverlayHtml, /data-voice-recording="true"/);
  assert.match(voiceOverlayHtml, /data-testid="voice-pill"/);
  assert.match(voiceOverlayHtml, /data-testid="voice-pill-timer"/);
  assert.match(voiceOverlayHtml, /data-testid="voice-pill-cancel"/);
  assert.match(voiceOverlayHtml, /data-testid="voice-pill-stop"/);
  assert.match(voiceOverlayHtml, /<canvas[^>]*class="ui-voice-pill-wave"/);
  assert.doesNotMatch(voiceOverlayHtml, /ui-voice-pill-dot/);

  const confirmHtml = renderToStaticMarkup(React.createElement(VoicePill, { confirmCancel: true, elapsedMs: 5000 }));
  assert.match(confirmHtml, /data-testid="voice-pill-confirm-cancel"/);

  const annotationInputSrc = readFileSync(path.join(canvasRoot, 'src/review/annotation-input.jsx'), 'utf8');
  assert.match(annotationInputSrc, /singleLineWidth/);
  assert.match(annotationInputSrc, /narrowContent\s*>\s*singleLineHeight\s*\+\s*2/);

  const { AttachmentChips } = await loadBundledModule('src/review/review-attachments.jsx');
  const chipsHtml = renderToStaticMarkup(React.createElement(AttachmentChips, {
    attachments: [
      { id: 'img-1', kind: 'image', name: '截图.png', dataUrl: 'data:image/png;base64,AA==' },
      { id: 'vid-1', kind: 'video', name: '录屏.mp4' },
    ],
    onPreview: () => {},
    onRemove: () => {},
  }));
  assert.match(chipsHtml, /class="[^"]*annotation-attachment-thumb[^"]*"[^>]*><img src="data:image\/png;base64,AA==" alt="截图\.png"\/>/);
  assert.match(chipsHtml, /annotation-attachment-remove/);
  assert.match(chipsHtml, /aria-label="移除附件 截图\.png"/);
  assert.match(chipsHtml, /class="annotation-attachment-name">录屏\.mp4<\/span>/);

  const shellCss = readFileSync(path.join(canvasRoot, 'src/ui/shell.css'), 'utf8');
  const workspaceCss = readFileSync(path.join(canvasRoot, 'src/workspace.css'), 'utf8');
  assert.match(shellCss, /\.canvas-comment-input textarea[\s\S]*font:\s*var\(--typography-body\)/);
  assert.match(workspaceCss, /\.canvas-annotation-message[\s\S]*font:\s*var\(--typography-body\)/);
});

