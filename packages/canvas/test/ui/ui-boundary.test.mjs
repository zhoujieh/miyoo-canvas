import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { apiPathBaseline } from '../../audit/layering-boundary.mjs';
import { tokensMissingDesignTokensBaseline } from '../../audit/css-token-boundary.mjs';
import {
  astryxSelectorBaseline,
  darkThemePatchBaseline,
  dualTokenBaseline,
  fontTokenBaseline,
  importantBaseline,
  rawPortalBaseline,
  uiBoundaryViolations,
  uiStyleBaseline,
  visibleBorderBaseline,
} from '../../audit/ui-boundary.mjs';

async function withTempSrc(files, run) {
  const dir = await mkdtemp(path.join(tmpdir(), 'miyoo-ui-boundary-'));
  try {
    for (const [rel, content] of Object.entries(files)) {
      const full = path.join(dir, rel);
      await mkdir(path.dirname(full), { recursive: true });
      await writeFile(full, content, 'utf8');
    }
    return await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test('实测 仓库当前 packages/canvas/src 通过全部 UI 与第三方库边界检查', async () => {
  assert.deepEqual(await uiBoundaryViolations(), []);
});

test('[业务] L2 ui-boundary：拦截裸字号、calc(--ui-font-scale) 绕过、裸数字 font-weight 与硬编码字体族，放行语义令牌与设备仿真', async () => {
  const errors = await withTempSrc({
    'tokens.css': ':root { --typography-body: 400 13px/20px var(--typography-family); }',
    'panel/bad-font.css': [
      '.bm-item { font-size: 14px; font-family: Arial; font-weight: 600; }',
      '.bm-scaled { font-size: calc(10px * var(--ui-font-scale, 1)); }',
      '.bm-rem { font-size: 0.875rem; }',
      '.bm-em { font-size: 1.1em; }',
      '.bm-head { font: 600 15px/20px sans-serif; }',
    ].join('\n'),
    'panel/good-font.css': [
      '.ok { font: var(--typography-body); font-family: inherit; }',
      '.ok-tokens { font-size: var(--text-body-size); font-weight: var(--text-body-weight); }',
      '.ok-inherit { font-weight: inherit; }',
      '.device-status { font: 600 12px system-ui, sans-serif; font-weight: 600; }',
    ].join('\n'),
  }, uiBoundaryViolations);
  assert.deepEqual(errors, [
    'panel/bad-font.css 禁止新增 字阶违规（裸字号/calc()/裸数字 font-weight/硬编码字体族）（发现 7 处）',
  ]);
});

test('拦截 业务层直接引入基础组件库、图标库与受限第三方库', async () => {
  const errors = await withTempSrc({
    'ui/controls.jsx': "import { Button } from '@astryxdesign/core';\nimport { SegmentedControl } from '@zhoujieh/miyoo-design';\nexport { Button, SegmentedControl };\n",
    'flow/flow-adapter.jsx': "import '@xyflow/react/dist/style.css';\n",
    'flow/link-anchors.jsx': "import { useViewportStore } from '@xyflow/react';\n",
    'workspace/scene-nav.jsx': "import { DndContext } from '@dnd-kit/core';\n",
    'agents/agent-cursors.jsx': "import { PerfectCursor } from 'perfect-cursors';\n",
    'inspector/bad-astryx.jsx': "import { Button } from '@astryxdesign/core';\n",
    'inspector/bad-miyoo.jsx': "import { SegmentedControl } from '@zhoujieh/miyoo-design';\n",
    'inspector/bad-icon.jsx': "import { Check } from 'lucide-react';\n",
    'inspector/bad-morph.jsx': "import 'morphicons';\n",
    'inspector/bad-flow.jsx': "import { ReactFlow } from '@xyflow/react';\n",
    'inspector/bad-dnd.jsx': "import { useSortable } from '@dnd-kit/sortable';\n",
    'inspector/bad-cursor.jsx': "import { PerfectCursor } from 'perfect-cursors';\n",
  }, uiBoundaryViolations);

  assert.deepEqual(errors, [
    'inspector/bad-astryx.jsx 直接引入基础组件库 @astryxdesign',
    'inspector/bad-cursor.jsx 在 agents/agent-cursors.jsx 之外直接引入 perfect-cursors',
    'inspector/bad-dnd.jsx 在 workspace/scene-nav.jsx 之外直接引入 @dnd-kit',
    'inspector/bad-flow.jsx 在白名单模块之外直接引入 @xyflow/react',
    'inspector/bad-icon.jsx 直接引入图标库 lucide/morphicons',
    'inspector/bad-miyoo.jsx 直接引入设计系统扩展包 @zhoujieh/miyoo-design',
    'inspector/bad-morph.jsx 直接引入图标库 lucide/morphicons',
  ]);
});

test('L1 拦截 业务与新 ui/ CSS 使用圆角、阴影、过渡、keyframes 与颜色字面量，修正后通过', async () => {
  const badErrors = await withTempSrc({
    'ui/new-bad.css': '.ui-btn { border-radius: 8px; transition: opacity 120ms; color: #fff; }\n',
    'inspector/bad.css': '.panel { border-radius: 8px; transition: all 120ms; color: #18181b; }\n.card { box-shadow: 0 2px 4px rgba(0,0,0,.1); }\n@keyframes spin { to { transform: rotate(360deg); } }\n',
    'board/allowed.css': '.board-heading { border-radius: 4px; color: white; }\n',
  }, uiBoundaryViolations);

  assert.ok(badErrors.some(e => e.includes('ui/new-bad.css 禁止新增 ui/ 样式外观/颜色字面量/过渡与 keyframes 违例（发现 3 处）')));
  assert.ok(badErrors.some(e => e.includes('inspector/bad.css 使用 transition')));
  assert.ok(badErrors.some(e => e.includes('inspector/bad.css 使用 @keyframes')));
  assert.ok(badErrors.some(e => e.includes('border-radius')));
  assert.ok(badErrors.some(e => e.includes('box-shadow')));
  assert.ok(badErrors.some(e => e.includes('使用颜色字面量')));

  const fixedErrors = await withTempSrc({
    'ui/new-clean.css': '.ui-btn { color: var(--color-text-primary); background: var(--surface-card-bg); }\n',
    'inspector/bad.css': '.panel { color: var(--colors-text); background: var(--colors-surface); }\n',
  }, uiBoundaryViolations);
  assert.deepEqual(fixedErrors, []);
});

test('CSS 的 @import 和 url() 同样遵守基础库边界', async () => {
  const sheet = '@import "@astryxdesign/core/reset.css";\n@import url(lucide/style.css);';
  assert.deepEqual(await withTempSrc({ 'ui/reset.css': sheet, 'panel.css': sheet }, uiBoundaryViolations),
    ['panel.css 直接引入图标库 lucide/morphicons', 'panel.css 直接引入基础组件库 @astryxdesign']);
});

test('紧凑导入、再导出与字面量动态加载均不能绕过组件边界', async () => {
  const forbidden = [
    "import{X}from 'lucide-react'",
    "import X from'morphicons'",
    "export{X}from 'lucide'",
    "export*from'@astryxdesign/core'",
    "import*as X from'lucide-react/icons'",
    "export * as X from'@xyflow/react'",
    "export { default as Y } /* gap */ from'@dnd-kit/core'",
    "import'perfect-cursors'",
    "const lib = import(\u0060lucide\u0060)",
    "const x=require('morphicons/react')",
    "import { X } from '@astryxdesign/core/Button'",
    "import type{X}from'lucide'",
  ];
  const files = Object.fromEntries(forbidden.map((text, index) => ['panel/' + index + '.tsx', text]));
  const errors = await withTempSrc(files, uiBoundaryViolations);
  assert.deepEqual(errors.map(e => e.split(' ')[0]), Object.keys(files).sort());
  assert.deepEqual(await withTempSrc({
    'ui/icons.jsx': "export{X}from'lucide-react';import'@astryxdesign/core'",
    'flow/link-anchors.jsx': "export*from'@xyflow/react'",
    'workspace/scene-nav.jsx': "import{X}from'@dnd-kit/core'",
    'agents/agent-cursors.jsx': "import'perfect-cursors'",
    'panel/ok.jsx': "/* export*from'lucide' */ const text = \"import{X}from 'lucide-react'\"; import 'lucide-local';",
  }, uiBoundaryViolations), []);
});

test('拦截 业务层直接引入 motion 与 @paper-design/shaders-react，放行 ui/ 与白名单模块', async () => {
  const errors = await withTempSrc({
    'ui/motion/index.jsx': "import { animate } from 'motion/mini';\nexport { animate };\n",
    'ui/glow.jsx': "import { PulsingBorder } from '@paper-design/shaders-react';\nexport { PulsingBorder };\n",
    'agents/agent-cursors.jsx': "import { motion } from 'motion/react';\nexport { motion };\n",
    'agents/agent-aurora-glow.jsx': "import { PulsingBorder } from '@paper-design/shaders-react';\nexport { PulsingBorder };\n",
    'inspector/bad-motion.jsx': "import { motion } from 'motion/react';\nexport { motion };\n",
    'inspector/bad-motion-root.tsx': "import { animate } from 'motion';\nexport { animate };\n",
    'inspector/bad-shader.jsx': "import { PulsingBorder } from '@paper-design/shaders-react';\nexport { PulsingBorder };\n",
  }, uiBoundaryViolations);

  assert.deepEqual(errors, [
    'inspector/bad-motion-root.tsx 在 ui/ 与白名单模块之外直接引入 motion',
    'inspector/bad-motion.jsx 在 ui/ 与白名单模块之外直接引入 motion',
    'inspector/bad-shader.jsx 在 ui/ 与白名单模块之外直接引入 @paper-design/shaders-react',
  ]);
});

test('L1 拦截 全仓（含 src/ui/）JSX 内联 style 的硬编码颜色、圆角、阴影与过渡，放行几何/变量与白名单', async () => {
  const errors = await withTempSrc({
    'ui/bad-inline.jsx': 'export const A = () => <div style={{ color: "#18181b", borderRadius: 8, boxShadow: "0 1px 2px #000", transition: "opacity 120ms" }} />;\n',
    'ui/ok-inline.jsx': 'export const A2 = ({ x }) => <div style={{ transform: `translate3d(${x}px, 0, 0)` }} />;\n',
    'board/device-frame.jsx': 'export const B = () => <div style={{ width: "100%", borderRadius: "var(--spacing-1)" }} />;\n',
    'inspector/ok-geom.jsx': 'export const C = ({ x, y, color }) => <div style={{ left: x, top: y, width: 120, transform: `translate3d(${x}px, ${y}px, 0)`, "--agent-color": color }} />;\n',
    'inspector/bad-hex.jsx': 'export const D = () => <div style={{ color: "#18181B" }} />;\n',
    'inspector/bad-rgb.tsx': 'export const E = () => <div style={{ backgroundColor: "rgb(255, 0, 0)" }} />;\n',
    'inspector/bad-hsl.jsx': 'export const F = () => <div style={{ borderColor: `hsl(210 100% 50%)` }} />;\n',
    'inspector/bad-oklch.jsx': 'export const G = () => <div style={{ background: "oklch(0.6 0.15 240)" }} />;\n',
    'inspector/bad-radius.jsx': 'export const H = () => <div style={{ borderRadius: "8px" }} />;\n',
    'inspector/bad-shadow.jsx': 'export const I = () => <div style={{ boxShadow: "0 2px 6px var(--edge-weak)" }} />;\n',
    'inspector/bad-transition.jsx': 'export const J = () => <div style={{ transition: "opacity 120ms ease-out" }} />;\n',
  }, uiBoundaryViolations);

  assert.deepEqual(errors, [
    'inspector/bad-hex.jsx 内联 style 使用颜色字面量',
    'inspector/bad-hsl.jsx 内联 style 使用颜色字面量',
    'inspector/bad-oklch.jsx 内联 style 使用颜色字面量',
    'inspector/bad-radius.jsx 内联 style 使用 borderRadius',
    'inspector/bad-rgb.tsx 内联 style 使用颜色字面量',
    'inspector/bad-shadow.jsx 内联 style 使用 boxShadow',
    'inspector/bad-transition.jsx 内联 style 使用 transition',
    'ui/bad-inline.jsx 内联 style 使用 borderRadius',
    'ui/bad-inline.jsx 内联 style 使用 boxShadow',
    'ui/bad-inline.jsx 内联 style 使用 transition',
    'ui/bad-inline.jsx 内联 style 使用颜色字面量',
  ]);
});

test('棘轮门禁：存量已清零，全仓 CSS 禁止任何 .astryx-* 覆盖且忽略注释', async () => {
  assert.deepEqual(astryxSelectorBaseline, {});
  const okErrors = await withTempSrc({
    'inspector/comment-only.css': '/* .astryx-button { opacity: 1; } */\n.panel { color: var(--colors-text); }\n',
    'ui/new-clean.css': '/* .astryx-popover */\n.ui-clean { color: var(--colors-text); }\n',
    'flow/flow-links.css': '.flow-link { color: var(--colors-text); }\n',
    'review/review-inline.css': '.review-box { color: var(--colors-text); }\n',
  }, uiBoundaryViolations);
  assert.deepEqual(okErrors, []);

  const badErrors = await withTempSrc({
    'inspector/new-override.css': '.panel .astryx-button { padding: 0; }\n',
    'ui/new-override.css': '.astryx-dialog, .astryx-popover { padding: 0; }\n',
    'flow/flow-links.css': '.flow-link .astryx-badge { color: var(--colors-text); }\n',
    'ui/icons.css': '.astryx-icon { display: inline-flex; }\n',
  }, uiBoundaryViolations);

  assert.deepEqual(badErrors, [
    'flow/flow-links.css 禁止新增 .astryx-* 内部类名覆盖（发现 1 处）',
    'inspector/new-override.css 禁止新增 .astryx-* 内部类名覆盖（发现 1 处）',
    'ui/icons.css 禁止新增 .astryx-* 内部类名覆盖（发现 1 处）',
    'ui/new-override.css 禁止新增 .astryx-* 内部类名覆盖（发现 2 处）',
  ]);
});

test('拦截 胶囊或顶栏内嵌套 .workspace-pill 与二次毛玻璃/阴影，放行无壳写法与归零重置', async () => {
  const okErrors = await withTempSrc({
    'workspace/ok-header.jsx': 'export const Header = () => <ToolCapsule groups={[{ id: "t", actions: <ThemeToggle inCapsule /> }]} />;\n',
    'ui/primitives.css': ':is(.ui-tool-capsule, .workspace-topbar, .workspace-pill) :is(.workspace-pill, .workspace-connection) { background-color: transparent; backdrop-filter: none; box-shadow: none; }\n',
  }, uiBoundaryViolations);
  assert.deepEqual(okErrors, []);

  const badErrors = await withTempSrc({
    'workspace/bad-header.jsx': 'export const Header = () => <ToolCapsule groups={[{ id: "t", actions: <ThemeToggle /> }]} />;\n',
    'ui/primitives.css': '.ui-tool-capsule .workspace-pill { box-shadow: var(--elevation-float); }\n.workspace-topbar .ui-glass { backdrop-filter: blur(12px); }\n',
  }, uiBoundaryViolations);

  assert.deepEqual(badErrors, [
    'ui/primitives.css .ui-tool-capsule .workspace-pill 禁止在胶囊或顶栏内叠加毛玻璃或阴影',
    'ui/primitives.css .workspace-topbar .ui-glass 禁止在胶囊或顶栏内叠加毛玻璃或阴影',
    'workspace/bad-header.jsx 胶囊内 ThemeToggle 须传入 inCapsule 以避免嵌套 .workspace-pill',
  ]);
});

test('ui-boundary：拦截高特异性 .ui-input 黑名单排除链与散落局部透明补丁，放行单一源头契约', async () => {
  const okErrors = await withTempSrc({
    'ui/shell-overlays.css': ':is([data-astryx-theme="canvas"], .ui-anchored-panel, :root) :is(.ui-field, .canvas-comment-input) :is(.ui-input, input, textarea, [role="combobox"]):not(:disabled):not([data-disabled="true"]):not([aria-disabled="true"]) { background-color: transparent; background-image: none; border: 0; }\n',
    'ui/shell-controls.css': '.ui-board-properties .ui-board-select .ui-input { flex: 1; min-inline-size: 0; padding: 0; }\n',
  }, uiBoundaryViolations);
  assert.deepEqual(okErrors, []);

  const badErrors = await withTempSrc({
    'ui/shell-overlays.css': [
      '.ui-input:not(:has([role="spinbutton"])):not(:is(.canvas-inspector-field, .canvas-annotation-overlay) .ui-input) { background-color: var(--fill-input); }',
      '.ui-panel-grid .ui-board-select .ui-input { background-color: transparent; }',
    ].join('\n'),
    'ui/shell-workbench.css': '.change-sheet-popover .canvas-comment-input .ui-input { background-color: transparent; }\n',
    'ui/shell-controls.css': '.ui-board-properties .ui-board-select .ui-input { background: transparent; }\n',
  }, uiBoundaryViolations);
  assert.deepEqual(badErrors, [
    'ui/shell-controls.css .ui-board-properties .ui-board-select .ui-input 禁止散落局部透明 .ui-input 补丁（复合输入壳清零须收敛至 ui/shell-overlays.css 单一源头契约）',
    'ui/shell-overlays.css .ui-input:not(:has([role="spinbutton"])):not(:is(.canvas-inspector-field, .canvas-annotation-overlay) .ui-input) 禁止重新引入高特异性 .ui-input 黑名单排除链（请走 :where(.ui-input) 与单一源头契约）',
    'ui/shell-overlays.css .ui-panel-grid .ui-board-select .ui-input 禁止散落局部透明 .ui-input 补丁（复合输入壳清零须收敛至 ui/shell-overlays.css 单一源头契约）',
    'ui/shell-workbench.css .change-sheet-popover .canvas-comment-input .ui-input 禁止散落局部透明 .ui-input 补丁（复合输入壳清零须收敛至 ui/shell-overlays.css 单一源头契约）',
  ]);
});

test('ui-boundary：拦截 JS/JSX/TS 内 .astryx-* 规则覆写与 Object.assign 违规内联样式，放行查询与 className 复用', async () => {
  const okErrors = await withTempSrc({
    'inspector/ok-query.jsx': 'export const A = () => <span className="astryx-icon" />;\nexport const q = () => document.querySelector(".astryx-context-menu");\n',
    'canvas/ok-geom.mjs': 'export function pin(el, x) { Object.assign(el.style, { left: `${x}px`, top: "0px" }); }\n',
  }, uiBoundaryViolations);
  assert.deepEqual(okErrors, []);

  const badErrors = await withTempSrc({
    'inspector/bad-rule.jsx': 'export const S = () => <style>{".astryx-button { padding: 0; }"}</style>;\n',
    'inspector/bad-insert.mjs': 'export const add = sheet => sheet.insertRule(".astryx-popover { opacity: 0 }");\n',
    'inspector/bad-assign.ts': 'export function paint(el: HTMLElement) { Object.assign(el.style, { borderRadius: "8px", color: "#fff" }); }\n',
  }, uiBoundaryViolations);
  assert.deepEqual(badErrors, [
    'inspector/bad-assign.ts 内联 style 使用 borderRadius',
    'inspector/bad-assign.ts 内联 style 使用颜色字面量',
    'inspector/bad-insert.mjs 禁止在脚本内通过样式规则覆写 .astryx-* 内部类名',
    'inspector/bad-insert.mjs 禁止通过 insertRule 覆写 .astryx-* 内部类名',
    'inspector/bad-rule.jsx 禁止在脚本内通过样式规则覆写 .astryx-* 内部类名',
  ]);
});

test('L1 棘轮与选择器/属性级白名单：存量已清零，motion.css 仅白名单动效，primitives/*.css 仅白名单外轮廓，其余 ui/ 零容忍', async () => {
  assert.deepEqual(uiStyleBaseline, {});
  const okErrors = await withTempSrc({
    'ui/motion/motion.css': '@keyframes ui-pop { to { opacity: 1; } }\n.ui-card { transition: opacity 120ms; }\n',
    'ui/primitives/core.css': '.ui-card { border-radius: var(--rounded-md); box-shadow: none; }\n',
    'ui/clean.css': '.c { color: var(--colors-text); }\n',
  }, uiBoundaryViolations);
  assert.deepEqual(okErrors, []);

  const badErrors = await withTempSrc({
    'ui/motion/motion.css': '@keyframes rogue-pop { to { opacity: 1; } }\n.ui-card { transition: all 120ms; }\n.rogue-m { transition: opacity 120ms; }\n.ui-m { border-radius: 4px; }\n',
    'ui/primitives/core.css': '.ui-p { transition: opacity 120ms; }\n.rogue-card { border-radius: var(--rounded-md); }\n',
    'ui/new-leak.css': '.leak { color: #123456; }\n',
  }, uiBoundaryViolations);
  assert.deepEqual(badErrors, [
    'ui/motion/motion.css 禁止新增 ui/ 样式外观/颜色字面量/过渡与 keyframes 违例（发现 4 处）',
    'ui/new-leak.css 禁止新增 ui/ 样式外观/颜色字面量/过渡与 keyframes 违例（发现 1 处）',
    'ui/primitives/core.css 禁止新增 ui/ 样式外观/颜色字面量/过渡与 keyframes 违例（发现 2 处）',
  ]);
});

test('L2 棘轮：存量已清零，全仓零容忍字阶违规', async () => {
  assert.deepEqual(fontTokenBaseline, {});
  const badErrors = await withTempSrc({
    'review/review-inline.css': '.r-0 { font-weight: 600; }\n',
  }, uiBoundaryViolations);
  assert.deepEqual(badErrors, [
    'review/review-inline.css 禁止新增 字阶违规（裸字号/calc()/裸数字 font-weight/硬编码字体族）（发现 1 处）',
  ]);
});

test('L3 拦截局部暗色主题补丁与双套 Token 混用，放行统一新 Token 与 tokens.css', async () => {
  assert.deepEqual(darkThemePatchBaseline, {});
  assert.deepEqual(dualTokenBaseline, {});
  const okErrors = await withTempSrc({
    'tokens.css': ':root[data-theme="dark"] { --colors-text: var(--color-text-primary); --canvas-bg: #141418; }\n',
    'panel/unified.css': '.p { color: var(--color-text-primary); background: var(--surface-card-bg); border-color: var(--status-info-fg); fill: var(--chart-series-1); font: var(--typography-body); }\n',
    'panel/legacy-only.css': '.p { color: var(--colors-text); --local-r: var(--rounded-md); font: var(--typography-body); }\n',
  }, uiBoundaryViolations);
  assert.deepEqual(okErrors, []);

  const badErrors = await withTempSrc({
    'panel/dark-attr.css': '[data-theme="dark"] .a { color: var(--colors-text); }\n[data-theme=\'dark\'] .b { color: var(--colors-text); }\n.dark .c { color: var(--colors-text); }\n',
    'panel/mix-color.css': '.x { color: var(--color-text-primary); background: var(--colors-surface); }\n',
    'panel/mix-radius.css': '.y { --a: var(--radius-element); --b: var(--rounded-sm); }\n',
    'panel/mix-font.css': '.z { font-size: var(--font-size-base); font: var(--typography-body); }\n',
    'ui/agent-presence.css': '[data-theme="dark"] .a-0 { color: var(--colors-text); }\n.m { color: var(--color-text-primary); background: var(--colors-surface); }\n',
  }, uiBoundaryViolations);
  assert.deepEqual(badErrors, [
    'panel/dark-attr.css 禁止新增 局部暗色主题补丁（发现 3 处）',
    'panel/mix-color.css 禁止新增 双套 Token 混用（发现 1 处）',
    'panel/mix-font.css 禁止新增 双套 Token 混用（发现 1 处）',
    'panel/mix-radius.css 禁止新增 双套 Token 混用（发现 1 处）',
    'ui/agent-presence.css 禁止新增 双套 Token 混用（发现 1 处）',
    'ui/agent-presence.css 禁止新增 局部暗色主题补丁（发现 1 处）',
  ]);
});

test('L4 拦截 !important 与可见 border 盒框/硬分割线，放行 0/none/transparent 与白名单选择器', async () => {
  assert.deepEqual(importantBaseline, {});
  const okErrors = await withTempSrc({
    'tokens.css': ':root { --colors-border: var(--color-border); }\n',
    'panel/borderless.css': [
      '.a { border: 0; border-top: none; border-bottom: transparent; border-block-start: 0 solid transparent; border-inline: 1px solid transparent; }',
      '.board-frame { border: 1px solid var(--colors-border); }',
      '.device-bezel { border-bottom: 1px solid var(--colors-border); }',
      '.canvas-screen-pin { border: 1px solid var(--colors-border); }',
      '.canvas-inspector-color-plane { border: 1px solid var(--colors-border); }',
      '.flow-link-card { border: 1px solid var(--colors-border); }',
    ].join('\n'),
  }, uiBoundaryViolations);
  assert.deepEqual(okErrors, []);

  const badErrors = await withTempSrc({
    'tokens.css': '.t { color: var(--colors-text) !important; }\n',
    'panel/bad-border.css': [
      '.box { border: 1px solid var(--colors-border); }',
      '.row { border-bottom: 1px solid var(--colors-border); }',
      '.sec { border-block-start: 1px solid var(--colors-border); }',
      '.imp { color: var(--colors-text) !important; }',
    ].join('\n'),
    'workspace.css': Array.from({ length: visibleBorderBaseline['workspace.css'] + 1 }, (_, i) => `.w-${i} { border: 1px solid var(--colors-border); }`).join('\n'),
    'ui/branched-menu.css': '.a { color: var(--colors-text) !important; }\n',
  }, uiBoundaryViolations);
  assert.deepEqual(badErrors, [
    'panel/bad-border.css 禁止新增 !important 声明（发现 1 处）',
    'panel/bad-border.css 禁止新增 可见 border 盒框/硬分割线（发现 3 处）',
    'tokens.css 禁止新增 !important 声明（发现 1 处）',
    'ui/branched-menu.css 禁止新增 !important 声明（发现 1 处）',
    `workspace.css 可见 border 盒框/硬分割线超出存量棘轮上限（当前 ${visibleBorderBaseline['workspace.css'] + 1} 处，上限 ${visibleBorderBaseline['workspace.css']} 处）`,
  ]);
});

test('L5 拦截未包裹 MiYooProvider/OverlayPortal 的裸 createPortal，存量已清零', async () => {
  assert.deepEqual(rawPortalBaseline, {});
  const okErrors = await withTempSrc({
    'panel/safe-provider.jsx': 'export const A = () => createPortal(<MiYooProvider><div /></MiYooProvider>, document.body);\n',
    'panel/safe-overlay.jsx': 'export const B = () => <OverlayPortal><div /></OverlayPortal>;\n',
    'panel/safe-anchored.jsx': 'export const C = () => <AnchoredPanel><div /></AnchoredPanel>;\n',
    'panel/comment-only.jsx': '// createPortal(<div />, document.body)\nexport const D = () => null;\n',
  }, uiBoundaryViolations);
  assert.deepEqual(okErrors, []);

  const badErrors = await withTempSrc({
    'panel/new-raw-portal.jsx': 'export const Bad = () => createPortal(<div />, document.body);\n',
    'panel/new-raw-target.tsx': 'export const Bad2 = ({ el }) => createPortal(<Modal />, el);\n',
    'workspace/scene-nav.jsx': 'export const A = () => createPortal(<div />, document.body);\n',
  }, uiBoundaryViolations);
  assert.deepEqual(badErrors, [
    'panel/new-raw-portal.jsx 禁止新增 未包裹 MiYooProvider 的裸 createPortal 调用（发现 1 处）',
    'panel/new-raw-target.tsx 禁止新增 未包裹 MiYooProvider 的裸 createPortal 调用（发现 1 处）',
    'workspace/scene-nav.jsx 禁止新增 未包裹 MiYooProvider 的裸 createPortal 调用（发现 1 处）',
  ]);
});

test('L6 拦截 lib/ 外部目录引用与 ui/ 反向引用业务域，放行 ui -> lib 与白名单三方库', async () => {
  const okErrors = await withTempSrc({
    'lib/pure.mjs': "import { useState } from 'react';\nimport { projectUrl } from './project-path.mjs';\nexport { useState, projectUrl };\n",
    'ui/widget.jsx': "import React from 'react';\nimport { Button } from '@astryxdesign/core/Button';\nimport { projectUrl } from '../lib/project-path.mjs';\nimport { clamp } from '@miyoo/schema/layout';\nexport { React, Button, projectUrl, clamp };\n",
  }, uiBoundaryViolations);
  assert.deepEqual(okErrors, []);

  const badErrors = await withTempSrc({
    'lib/bad-rel.mjs': "import { foo } from '../canvas/project-path.mjs';\nexport { foo };\n",
    'lib/bad-ui.mjs': "import { bar } from '../ui/icons.jsx';\nexport { bar };\n",
    'ui/bad-agent.jsx': "import { x } from '../agents/agent-launch-model.mjs';\nexport { x };\n",
    'ui/bad-review.jsx': "import { y } from '../review/voice-companion-model.mjs';\nexport { y };\n",
    'ui/bad-workspace.jsx': "import { z } from '../workspace/project-list-model.mjs';\nexport { z };\n",
    'ui/bad-css.css': "@import '../review/review-inline.css';\n",
  }, uiBoundaryViolations);
  assert.deepEqual(badErrors, [
    'lib/bad-rel.mjs 禁止 lib/ 引用外部目录：../canvas/project-path.mjs',
    'lib/bad-ui.mjs 禁止 lib/ 引用外部目录：../ui/icons.jsx',
    'ui/bad-agent.jsx 禁止 ui/ 反向引用业务域：../agents/agent-launch-model.mjs',
    'ui/bad-css.css 禁止 ui/ 反向引用业务域：../review/review-inline.css',
    'ui/bad-review.jsx 禁止 ui/ 反向引用业务域：../review/voice-companion-model.mjs',
    'ui/bad-workspace.jsx 禁止 ui/ 反向引用业务域：../workspace/project-list-model.mjs',
  ]);
});

test('L7 拦截 *-api.mjs / *-api-client.mjs 之外新增或超基线的 /api/ 字面量，放行领域 API 模块与注释', async () => {
  const okErrors = await withTempSrc({
    'review/demo-api.mjs': "export const URL = '/api/review/demo';\n",
    'figma/demo-api-client.mjs': "export const URL = `/api/figma/${'1'}`;\n",
    'review/comment-only.mjs': "// '/api/should-ignore'\nexport const ok = true;\n",
  }, uiBoundaryViolations);
  assert.deepEqual(okErrors, []);

  const cap = apiPathBaseline['canvas/canvas-data.jsx'];
  assert.ok(Number.isInteger(cap) && cap > 0, '基线应记录存量文件上限');
  const overLines = Array.from({ length: cap + 1 }, (_, i) => `export const u${i} = '/api/test/${i}';`).join('\n');
  const badErrors = await withTempSrc({
    'review/new-bad.mjs': "export const url = '/api/review/leak';\nexport const tpl = `/api/review/${1}`;\n",
    'canvas/canvas-data.jsx': overLines + '\n',
  }, uiBoundaryViolations);
  assert.deepEqual(badErrors, [
    `canvas/canvas-data.jsx 散落 '/api/' 路径字面量超出存量棘轮上限（当前 ${cap + 1} 处，上限 ${cap} 处）`,
    "review/new-bad.mjs 禁止在 *-api.mjs / *-api-client.mjs 之外新增 '/api/' 路径字面量（发现 2 处，请收口至所属领域 *-api.mjs）",
  ]);
});

test('L8 tokens.css 通用令牌裸色豁免已清零，仅允许白名单画布领域前缀使用裸色值', async () => {
  assert.deepEqual(tokensMissingDesignTokensBaseline, {}, 'tokensMissingDesignTokensBaseline 应保持空对象（0 裸色豁免）');

  const okErrors = await withTempSrc({
    'tokens.css': [
      ':root {',
      '  --colors-canvas: var(--color-background-body);',
      '  --colors-text: var(--color-text-primary);',
      '  --fill-thumb: var(--surface-thumb-bg);',
      '  --dialog-backdrop: color-mix(in srgb, var(--colors-black) 22%, transparent);',
      '  --canvas-bg: #FFFFFF;',
      '  --colors-device-dark: #1C2026;',
      '  --flow-link-color: #7C22CE;',
      '}',
    ].join('\n'),
  }, uiBoundaryViolations);
  assert.deepEqual(okErrors, []);

  const badErrors = await withTempSrc({
    'tokens.css': [
      ':root {',
      '  --colors-text: #18181B;',
      '  --fill-hover: rgb(120 120 128 / 7%);',
      '  --fill-thumb: #FFFFFF;',
      '}',
    ].join('\n'),
  }, uiBoundaryViolations);
  assert.deepEqual(badErrors, [
    'tokens.css --colors-text 禁止使用裸色值（请引用 @zhoujieh/miyoo-design 语义令牌，仅白名单画布领域前缀允许裸色）',
    'tokens.css --fill-hover 禁止使用裸色值（请引用 @zhoujieh/miyoo-design 语义令牌，仅白名单画布领域前缀允许裸色）',
    'tokens.css --fill-thumb 禁止使用裸色值（请引用 @zhoujieh/miyoo-design 语义令牌，仅白名单画布领域前缀允许裸色）',
  ]);
});
