# 任务书 refactor：画布源码分层、验收脚本归类与 S0a 残留清理

选用：antigravity / gemini-4-hydrogen / high / 理由：涉及 `packages/canvas/src/` 54 个平铺业务文件按 7 个业务域分目录重构、`e2e/` 与 `audit/` 分层、`PROVENANCE.md` 与 `check-verbatim.json` 同步及全量导入路径修正，需保证行为零变化且全量测试与来源检查通过。

## 目标与为什么

当前 `packages/canvas/src/` 除 `ui/` 外有 57 个文件直接平铺在根目录（含 3 个入口/样式根文件与 54 个业务文件），`packages/canvas/e2e/` 混放常驻功能回归与设计普查/画廊脚本，且根目录仍残留 S0-a 打包实验的 4 处无效测试文件，同时 `check-provenance.mjs` 因旧图标字体标记为 `已移除` 与新增自建文件未补录而处于报错状态。本任务在不改变任何产品行为、视觉样式与测试断言的前提下，一次性把目录边界与来源检查理顺。

## 范围

起点：本任务书提交后的 `main`。新建子工作树，分支 `refactor-canvas-structure`，用 `new-child` 挂在主检出目录下。

允许改：
- `packages/canvas/src/`（移动平铺文件到 7 个领域子目录并更新相对导入路径；`packages/canvas/src/ui/`、`tokens.css`、`workspace.css`、`workspace.jsx` 保持在原位）
- `packages/canvas/e2e/` 与新增 `packages/canvas/audit/`（将设计普查、静态守卫、状态画廊与历史截图脚本迁入 `audit/`，更新导入路径）
- `packages/canvas/test/`（更新相对导入路径，**不得改断言或放宽测试**）
- `packages/canvas/package.json`（更新 `test` 脚本中 `audit/icon-source.mjs` 与 `audit/ui-boundary.mjs` 路径）
- `packages/canvas/build.mjs`（仅当需要调整路径时）
- `packages/canvas/check-provenance.mjs`、`packages/canvas/check-verbatim.json`、`PROVENANCE.md`
- 删除 4 处已证实零引用的 S0-a 打包实验文件：`.hidden/dotfolder.txt`、`examples/ignored-by-gitattributes.txt`、`examples/included.txt`、`probes/subdir-demo/`
- 新增结果文档：`docs/results/canvas/refactor-画布目录分层与S0a残留清理结果.md`

不许碰：
- `packages/server/`、`packages/schema/`、`packages/mcp/`、`worker/`、`orca-plugin.json`、`examples/schema-v0/`、`examples/dense-v0/`、`scripts/`、根 `package.json`（保持 `npm run test:e2e` 中 9 条常驻 E2E 路径完全不变）
- `docs/local/`、`docs/README.md`、`docs/plan/`、`docs/conventions/`、`docs/tasks/`、`docs/results/*` 既有文档
- 任何业务逻辑、DOM 结构、CSS 规则、Token 取值或测试断言

## 具体要求

### 1. `packages/canvas/src/` 按 7 个业务域分目录（零行为改动）

保持根文件：`tokens.css`、`workspace.css`、`workspace.jsx` 与已有目录 `ui/` 不动；将其余 54 个文件用 `git mv` 迁入以下 7 个目录（全小写 `kebab-case`）：

- `src/workspace/`（18 个）：
  `workspace-header.jsx`、`workspace-registry.mjs`、`workspace-slots.jsx`、`workspace-tabs.jsx`、`workspace-visibility.mjs`、`scene-nav.jsx`、`scene-nav-icons.mjs`、`scene-model.mjs`、`scene-order.mjs`、`status-bar.jsx`、`theme.mjs`、`theme-toggle.jsx`、`preview-dialog.jsx`、`shortcut-tooltip.jsx`、`floating-panel.jsx`、`floating-panel.mjs`、`viewport-insets.mjs`、`color-contrast.mjs`
- `src/canvas/`（7 个）：
  `canvas.jsx`、`canvas-data.jsx`、`canvas-guides.jsx`、`canvas-guides.mjs`、`canvas-toolbar.jsx`、`canvas-zoom-input.mjs`、`camera-session.mjs`
- `src/flow/`（5 个）：
  `flow-adapter.jsx`、`flow-layout.mjs`、`flow-links.jsx`、`flow-links.css`、`edge-routing.mjs`
- `src/board/`（7 个）：
  `device-frame.jsx`、`devices.mjs`、`live-budget.mjs`、`board-bridge.jsx`、`board-context.jsx`、`board-properties.jsx`、`board-status.mjs`
- `src/inspector/`（7 个）：
  `inspector-panel.jsx`、`style-inspector.jsx`、`canvas-inspector-controls.jsx`、`style-change-sheet.jsx`、`style-drafts.jsx`、`style-handoff-model.mjs`、`token-picker.jsx`
- `src/review/`（6 个）：
  `canvas-review.jsx`、`review-tools.jsx`、`review-position.jsx`、`review-attachments.jsx`、`annotation-input.jsx`、`annotation-time.mjs`
- `src/agents/`（4 个）：
  `agent-cursors.jsx`、`agent-palette.mjs`、`agent-presence.jsx`、`agent-status-pill.jsx`

同步更新：
- 所有 `src/`、`test/`、`e2e/`、`audit/` 中的相对导入路径与资产路径（如 `../assets/...` 变为 `../../assets/...`）。
- `ui-boundary.mjs` 第 27 行对 `flow-links.css` 的相对路径白名单改为 `flow/flow-links.css`（兼容 Windows/POSIX 统一用 `/` 比较）。

### 2. `packages/canvas/e2e/` 与 `packages/canvas/audit/` 分层

- `packages/canvas/e2e/` 保留：挂在根 `package.json` `test:e2e` 的 9 个常驻功能 E2E（`edit.mjs`、`bridge.mjs`、`style-handoff.mjs`、`annotations.mjs`、`inspect-bridge.mjs`、`agent-presence.mjs`、`icon-motion.mjs`、`drag-boards.mjs`、`motion-census.mjs`）以及公共底座 `cdp.mjs`、`fixtures/`、`live-boards-perf.mjs`。
- 新增 `packages/canvas/audit/` 迁入设计系统守卫、普查与画廊脚本（9 个）：
  `icon-source.mjs`、`ui-boundary.mjs`、`design-census.mjs`、`design-states.mjs`、`design-screens.mjs`、`gallery.mjs`、`gallery-entry.jsx`、`p20-screens.mjs`、`p21b-screens.mjs`。
- 同步更新 `packages/canvas/package.json` 的 `test` 脚本（`node audit/icon-source.mjs && node audit/ui-boundary.mjs && node --test test/*.test.mjs`），以及 `e2e/`、`audit/`、`test/` 彼此之间的相对导入路径（例如 `drag-boards.mjs`、`motion-census.mjs` 导入 `../audit/design-states.mjs`，`audit/` 中对 `../e2e/cdp.mjs`、`../e2e/fixtures/...`、`../../../.artifacts/shots/...` 的路径）。

### 3. 同步来源登记与修复 `check-provenance.mjs`

- 更新 `PROVENANCE.md` 中所有已迁移 `packages/canvas/src/...` 文件的落地路径，并在自建前端文件清单中补齐此前新增但未登记的 `packages/canvas/src/...` 文件。
- 更新 `packages/canvas/check-provenance.mjs`：允许来源表中 `处理` 列为 `已移除`（与 `未拷` 一样要求目标为 `—` 并跳过本地文件哈希校验），使 `node packages/canvas/check-provenance.mjs` 完整通过。
- 更新 `packages/canvas/check-verbatim.json` 中所有 `packages/canvas/src/...` 路径到新位置（含 `flow-links.jsx` / `flow-links.css` 的 `source` 与 `target` 路径，**不得改行号或剔除区间**）。

### 4. 清理 4 处 S0-a 打包实验垃圾

使用 `git rm` 删除：
- `.hidden/dotfolder.txt`
- `examples/ignored-by-gitattributes.txt`
- `examples/included.txt`
- `probes/subdir-demo/`

## 约束

- 沿用 `AGENTS.md` 全部共同约束；中文提交说明，末尾加 `Co-Authored-By: <你的真实模型名> <对应邮箱>`；只提交并推送 `refactor-canvas-structure` 分支，不在 `main` 上提交，不强推。
- 禁止人名前缀分支名（若自动带上前缀，首次推送前 `git branch -m refactor-canvas-structure`）。
- 跑 E2E 一律使用临时端口与独立 `MIYOO_HOME`，**禁止关闭 `MiYoo Preview` 或占用 `47631`**。

## 验收标准

结论必须分 **实测** 与 **推测** 写进结果文档：

1. `npm run build`：exit 0。
2. `npm test`：exit 0（含 `audit/icon-source.mjs`、`audit/ui-boundary.mjs` 与全部 4 个 workspace 单测）。
3. `node packages/canvas/check-provenance.mjs`：exit 0，确认全部 `src/` 与 `assets/` 文件 100% 登记且原样文件哈希一致。
4. `npm run test:e2e`：全量 9 套端到端执行并记录每套真实退出码与结论（若个别如历史已知偶发项失败，如实记录并复跑确认非本次迁移引起）。
5. 静态核查：
   - `packages/canvas/src/` 根目录只剩 `tokens.css`、`workspace.css`、`workspace.jsx` 和 8 个子目录（`ui/` + 7 个业务域目录）。
   - `.hidden/`、`examples/ignored-by-gitattributes.txt`、`examples/included.txt`、`probes/subdir-demo/` 均已不存在。
   - `git status` 干净。

## 产出位置

- 分支：`refactor-canvas-structure`（提交并推送 `origin`）
- 结果文档：`docs/results/canvas/refactor-画布目录分层与S0a残留清理结果.md`（四段式：任务 → 结果 → 证据 → 未解决问题）
