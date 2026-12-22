import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { astryxSelectorBaseline, uiBoundaryViolations } from '../../audit/ui-boundary.mjs';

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

test('[业务] ui-boundary：拦截裸像素字号与硬编码字体族，放行语义令牌、缩放 calc 与设备仿真豁免（#159）', async () => {
  const errors = await withTempSrc({
    'tokens.css': ':root { --typography-body: 400 13px/20px var(--typography-family); }',
    'ui/bad-font.css': '.bm-item { font-size: 14px; font-family: Arial; }\n.bm-head { font: 600 15px/20px sans-serif; }\n',
    'ui/good-font.css': '.ok { font: var(--typography-body); font-family: inherit; }\n.scaled { font-size: calc(10px * var(--ui-font-scale, 1)); }\n.device-status { font: 600 12px system-ui, sans-serif; }\n',
  }, uiBoundaryViolations);
  assert.deepEqual(errors, [
    'ui/bad-font.css .bm-head 在 font 简写中使用裸像素字号',
    'ui/bad-font.css .bm-item 使用未缩放的裸像素字号',
    'ui/bad-font.css .bm-item 硬编码 font-family',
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

test('拦截 业务 CSS 使用圆角、阴影、过渡、keyframes 与颜色字面量，修正后通过', async () => {
  const badErrors = await withTempSrc({
    'ui/shell.css': '.ui-btn { border-radius: 8px; transition: opacity 120ms; color: #fff; }\n',
    'inspector/bad.css': '.panel { border-radius: 8px; transition: all 120ms; color: #18181b; }\n.card { box-shadow: 0 2px 4px rgba(0,0,0,.1); }\n@keyframes spin { to { transform: rotate(360deg); } }\n',
    'board/allowed.css': '.board-heading { border-radius: 4px; color: white; }\n',
  }, uiBoundaryViolations);

  assert.equal(badErrors.length, 6);
  assert.ok(badErrors.some(e => e.includes('inspector/bad.css 使用 transition')));
  assert.ok(badErrors.some(e => e.includes('inspector/bad.css 使用 @keyframes')));
  assert.ok(badErrors.some(e => e.includes('border-radius')));
  assert.ok(badErrors.some(e => e.includes('box-shadow')));
  assert.ok(badErrors.some(e => e.includes('使用颜色字面量')));

  const fixedErrors = await withTempSrc({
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

test('拦截 src/ui/ 外 JSX 内联 style 的硬编码颜色、圆角、阴影与过渡，放行几何/变量与白名单', async () => {
  const errors = await withTempSrc({
    'ui/ok.jsx': 'export const A = () => <div style={{ color: "#18181b", borderRadius: 8, boxShadow: "0 1px 2px #000", transition: "opacity 120ms" }} />;\n',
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
  ]);
});

test('棘轮门禁：未登记 CSS 禁止任何 .astryx-* 覆盖，存量基线文件只减不增且忽略注释', async () => {
  const okErrors = await withTempSrc({
    'inspector/comment-only.css': '/* .astryx-button { opacity: 1; } */\n.panel { color: var(--colors-text); }\n',
    'ui/new-clean.css': '/* .astryx-popover */\n.ui-clean { color: var(--colors-text); }\n',
    'flow/flow-links.css': '.flow-link .astryx-badge { color: var(--colors-text); }\n',
    'review/review-inline.css': '.review-box { color: var(--colors-text); }\n',
    'ui/icons.css': Array.from({ length: astryxSelectorBaseline['ui/icons.css'] }, (_, i) => `.astryx-icon-${i} { display: inline-flex; }`).join('\n'),
  }, uiBoundaryViolations);
  assert.deepEqual(okErrors, []);

  const badErrors = await withTempSrc({
    'inspector/new-override.css': '.panel .astryx-button { padding: 0; }\n',
    'ui/new-override.css': '.astryx-dialog, .astryx-popover { padding: 0; }\n',
    'flow/flow-links.css': '.flow-link .astryx-badge, .flow-link .astryx-tag { color: var(--colors-text); }\n',
    'ui/icons.css': Array.from({ length: astryxSelectorBaseline['ui/icons.css'] + 1 }, (_, i) => `.astryx-icon-${i} { display: inline-flex; }`).join('\n'),
  }, uiBoundaryViolations);

  assert.deepEqual(badErrors, [
    'flow/flow-links.css .astryx-* 内部类名覆盖超出存量棘轮上限（当前 2 处，上限 1 处）',
    'inspector/new-override.css 禁止新增 .astryx-* 内部类名覆盖（发现 1 处）',
    'ui/icons.css .astryx-* 内部类名覆盖超出存量棘轮上限（当前 6 处，上限 5 处）',
    'ui/new-override.css 禁止新增 .astryx-* 内部类名覆盖（发现 2 处）',
  ]);
});

test('拦截 胶囊或顶栏内嵌套 .workspace-pill 与二次毛玻璃/阴影，放行无壳写法与归零重置', async () => {
  const okErrors = await withTempSrc({
    'workspace/ok-header.jsx': 'export const Header = () => <ToolCapsule groups={[{ id: "t", actions: <ThemeToggle inCapsule /> }]} />;\n',
    'ui/shell.css': ':is(.ui-tool-capsule, .workspace-topbar, .workspace-pill) :is(.workspace-pill, .workspace-connection) { background-color: transparent; backdrop-filter: none; box-shadow: none; }\n',
  }, uiBoundaryViolations);
  assert.deepEqual(okErrors, []);

  const badErrors = await withTempSrc({
    'workspace/bad-header.jsx': 'export const Header = () => <ToolCapsule groups={[{ id: "t", actions: <ThemeToggle /> }]} />;\n',
    'ui/shell.css': '.ui-tool-capsule .workspace-pill { box-shadow: var(--elevation-float); }\n.workspace-topbar .ui-glass { backdrop-filter: blur(12px); }\n',
  }, uiBoundaryViolations);

  assert.deepEqual(badErrors, [
    'ui/shell.css .ui-tool-capsule .workspace-pill 禁止在胶囊或顶栏内叠加毛玻璃或阴影',
    'ui/shell.css .workspace-topbar .ui-glass 禁止在胶囊或顶栏内叠加毛玻璃或阴影',
    'workspace/bad-header.jsx 胶囊内 ThemeToggle 须传入 inCapsule 以避免嵌套 .workspace-pill',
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
