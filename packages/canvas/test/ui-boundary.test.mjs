import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { uiBoundaryViolations } from '../audit/ui-boundary.mjs';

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

test('拦截 业务层直接引入基础组件库、图标库与受限第三方库', async () => {
  const errors = await withTempSrc({
    'ui/controls.jsx': "import { Button } from '@astryxdesign/core';\nexport { Button };\n",
    'flow/flow-adapter.jsx': "import '@xyflow/react/dist/style.css';\n",
    'flow/link-anchors.jsx': "import { useViewportStore } from '@xyflow/react';\n",
    'workspace/scene-nav.jsx': "import { DndContext } from '@dnd-kit/core';\n",
    'agents/agent-cursors.jsx': "import { PerfectCursor } from 'perfect-cursors';\n",
    'inspector/bad-astryx.jsx': "import { Button } from '@astryxdesign/core';\n",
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
