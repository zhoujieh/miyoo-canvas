# 多端体验、动态组件库与需求看板

> 所属总览：[`docs/architecture/架构与功能地图.md`](../架构与功能地图.md)

## 有什么
- 多端体验覆盖层（`runner`）与右侧 `@pane:*` 面板伴随聊天
- 跨技术栈动态组件库与零依赖确定性展示舞台 `stage-kit`（`mountMiyooStage`）
- 4 列需求/项目看板（左栏工作台扩展槽挂载）与官网/公网管理台

## 核心入口
- 多端体验：`packages/canvas/src/runner/runner-overlay.jsx`、`packages/canvas/src/runner/use-runner-session.jsx`、`packages/canvas/src/runner/runner-chat-pane.jsx`
- 面板 Chat：`packages/canvas/src/agents/pane-companion-dock.jsx`、`packages/canvas/src/agents/agent-picker-popover.jsx`
- 动态组件库与舞台：`packages/canvas/src/component-library/register-component-library.jsx`、`packages/server/src/domains/collab/component-library-store.mjs`、`packages/mcp/stage-kit/miyoo-stage-kit.js`
- 需求看板：`packages/canvas/src/requirement-board/register-requirement-board.jsx`、`packages/server/src/domains/collab/requirement-board-api.mjs`

## 怎么验
- `node --test --import ./scripts/test-guard-miyoo-home.mjs packages/mcp/test/stage-kit.test.mjs`
- `node --test --import ../../scripts/test-guard-miyoo-home.mjs test/component-library/component-library.test.mjs test/requirement-board/requirement-board.test.mjs`

## 常见坑
- `mountMiyooStage` 建议最多 5 个旋钮，`?embed=1` 时通过去重 `miyoo-stage:resize` 上报高度
- 新面板优先复用 `defineWorkspaceExtension` 扩展槽与共享 `PaneCompanionDock` 聊天契约
- `apps/site` 独立维护 lockfile，由 CI 与 `release:publish` 校验 `typecheck`、`build` 与根仓品牌/版本同步

## UI 验收卡
- 状态：待挂接（预留给后续挂接 ≤ 30 行 UI 验收卡）
