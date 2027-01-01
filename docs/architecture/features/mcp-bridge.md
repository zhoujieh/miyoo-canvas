# MCP 工具、页面内桥与热会话

> 所属总览：[`docs/architecture/架构与功能地图.md`](../架构与功能地图.md)

## 有什么
- MCP 2.0 服务（渐进摘要 `scope: summary`、批处理 `miyoo_batch_mutate`、修改单回执与多端采集/体检）。
- `mcp-fastpath` 内存直通总线，降低 MCP 与服务端间高频往返延迟。
- `postMessage` 页面内桥消息目录（`@miyoo/schema` 唯一真源）与原生热会话管理。

## 核心入口
- MCP 服务与工具：`packages/mcp/src/server.mjs`、`packages/mcp/src/tools/get-state.mjs`、`packages/mcp/src/tools/batch.mjs`、`packages/mcp/src/tools/changes.mjs`
- 内存直通：`packages/mcp/src/fastpath-client.mjs`、`packages/server/src/domains/kernel/mcp-fastpath.mjs`
- 内桥与热会话：`packages/schema/src/bridge-messages.mjs`、`packages/server/src/bridge/index.js`、`packages/canvas/src/board/board-bridge.jsx`、`packages/server/src/domains/surfaces/native-live-session.mjs`

## 怎么验
- `node --test packages/mcp/test/server.test.mjs packages/mcp/test/batch-and-state.test.mjs packages/server/test/mcp-fastpath.test.mjs`
- `node --test packages/schema/test/bridge-messages.test.mjs packages/server/test/bridge.test.mjs packages/server/test/native-live-session.test.mjs`

## 常见坑
- 新增内桥消息/命令必须先在 `packages/schema/src/bridge-messages.mjs` 登记再消费。
- 新增 MCP 工具须符合 `miyoo_<snake_case>` 并在 `packages/mcp/guide.md` 同步（运行 `node scripts/mcp-guide.mjs --write`）。
- 跨包引用严禁走相对路径深链，须通过 `@miyoo/*` 包导出（`scripts/check-code-rules.mjs` 硬控）。

## UI 验收卡
- 状态：待挂接（预留给 Jee 后续挂接 ≤ 30 行 UI 验收卡）。
