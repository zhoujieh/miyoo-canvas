# 任务书：P5-b 写代码同步生成画板与多 Agent 协作光标（执行者：Codex）

**选用**：codex / gpt-6.2-sol / high / 理由：涉及服务端纯内存 Presence SSE 协议、自动光标合成、正式 stdio MCP 画布写入工具、引入 MIT 依赖 `perfect-cursors` 与 React Flow 视口光标投影渲染，跨前后端模块且需确保零污染项目文件与高帧率平滑体验。

## 目标与原因

实现用户提出的「**在写代码的过程中同步生成画板内容，并带有 Figma 那种多光标一起干活的协作感（多 Agent 干活标识）**」：
- 复用本仓现有本地服务、SSE `/api/events` 与 `@miyoo/schema` 原子读写，不引入重型云端 CRDT；
- 服务端新增纯内存 Presence 通道与自动光标兜底合成；
- 提供正式的 stdio MCP 工具集，让 Coding Agent（Claude / Codex / Gemini / Antigravity）在写代码过程中一边增量写入/更新画板，一边广播光标与干活状态；
- 前端引入已核验的 **`perfect-cursors@1.0.5`（MIT 许可，82 KB）**，在 React Flow 画布上渲染平滑的多 Agent 彩色光标、画板工作态微光描边，并提供可插拔的「多 Agent 干活标识」胶囊（点击可飞到对应 Agent 正在操作的画板）。

## 范围与环境

- **起点提交**：`9a8a373`（当前 `main` 尖端）。进入新工作树后第一时间检查 `git rev-parse HEAD` 是否为 `9a8a373`；如起点不符先停下汇报。
- **分支与工作树规则**：
  - 本工作树挂在主检出 `id:11bf316a-aeaa-40ed-a54e-6e6e3ecdb952::/Users/vikes/Documents/code/miyoo-ux-canvas` 下作为子项。
  - 若 Orca 默认生成了带人名前缀的分支（如 `Jee/...`），首次提交/推送前用 `git branch -m p5b-agents` 改为 `p5b-agents`，推送 `git push -u origin p5b-agents`；**不动 `main`，不强推**。
- **依赖核验（已预先 `npm view` 核对）**：
  - 允许在 `packages/canvas/package.json` 新增 `perfect-cursors`（`^1.0.5` / `1.0.5`，MIT 许可，`dist.unpackedSize = 82319`）并更新根 `package-lock.json`。
  - MCP 服务使用纯 Node 内置模块 + 仓库内 `@miyoo/schema`（不额外引入未审批依赖）。
- **允许改**：
  - `packages/server/presence.mjs`（新建）、`packages/server/server.mjs`、`packages/server/edits.mjs`（仅如有需要放行 `x-agent-status` 等扩展字段与写入触发 Presence 钩子）、`packages/server/test/`
  - `packages/mcp/`（新建正式 stdio MCP 画布操作与 Presence 工具 + 单测）及根 `package.json`（仅在需要把 `packages/mcp` 加入 `workspaces` 或 `test:e2e` 时做最小必要改动）
  - `packages/canvas/package.json`、根 `package-lock.json`
  - `packages/canvas/src/agent-presence.jsx`（新建）、`packages/canvas/src/agent-cursors.jsx`（新建）、`packages/canvas/src/agent-status-pill.jsx`（新建）、`packages/canvas/src/agent-presence.css`（新建）
  - **以下既有前端文件只做最小挂载（2~15 行级别，严禁重构布局/样式，避免与并行分支 `p5a-shell` 冲突！）**：
    - `packages/canvas/src/canvas-data.jsx`（订阅 SSE `event: presence` 并透传）
    - `packages/canvas/src/flow-adapter.jsx`（给处于活跃 Agent 操作或 `x-agent-status: 'building'` 的 `BoardNode` 透传工作态属性/角标）
    - `packages/canvas/src/canvas.jsx`（在画布容器内挂载 `<AgentCursorsLayer />`）
    - `packages/canvas/src/workspace.jsx`（仅挂载状态订阅与可插拔 `<AgentStatusPill />` 组件，方便后续合并时一步移入 `p5a-shell` 的 `status-agents` 槽位）
  - `packages/canvas/dist/`（构建产物）
  - `packages/canvas/e2e/agent-presence.mjs`（新建专属 CDP 端到端测试）
  - `packages/canvas/test/`（新增光标/Presence 状态逻辑单测）
- **明确不许碰**（由并行分支 `p5a-shell` 独享，碰了必冲突）：
  - `packages/canvas/src/workspace.css`（所有新样式全部写在新建的 `packages/canvas/src/agent-presence.css` 中，由 `agent-cursors.jsx` / `agent-status-pill.jsx` 引入）
  - `packages/canvas/src/workspace-header.jsx`、`packages/canvas/src/scene-nav.jsx`、`packages/canvas/src/canvas-toolbar.jsx`、`packages/canvas/src/inspector-panel.jsx`、`packages/canvas/src/review-position.jsx`、`packages/canvas/src/board-bridge.jsx`
  - `packages/server/bridge.js`、`packages/server/proxy.mjs`、`packages/schema/`、`docs/`、`CLAUDE.md`、`AGENTS.md`、`PROVENANCE.md`
- **共同约束**：先读 `CLAUDE.md` 与 `AGENTS.md`，全部共同约束适用（中文提交说明 + 末尾 `Co-Authored-By`、不改 git 身份、不引入旧项目词表、结论区分「实测/推测」）。

## 要做的事

### 1. 服务端纯内存 Presence 与 SSE 广播（`packages/server/presence.mjs` + `server.mjs`）

- 设计纯内存 `createPresenceHub()`（**绝对不写入磁盘、不污染项目 JSON**）：
  - 字段结构：
    - `agentId`（必填，1~64 字符，允许 `[A-Za-z0-9._:-]`）
    - `name`（必填，1~40 字符，如 `Codex · 首页`）
    - `color`（可选合法 hex 颜色；缺省时按 `agentId` 确定性哈希分配高辨识度调色板颜色）
    - `sceneId`（可选字符串）
    - `boardId`（可选字符串）
    - `x` / `y`（可选有限数字；若提供 `boardId` 则解释为画板内归一化比例 `0..1`，若无 `boardId` 则解释为画布世界坐标）
    - `action`（枚举：`'thinking' | 'generating' | 'editing' | 'reviewing' | 'idle'`，默认 `'editing'`）
    - `label`（可选状态文案，上限 80 字符，如 `正在编写结算页…`）
    - `ttlMs`（可选，默认 `12000`，限制在 `1000..60000`）
  - 限制总并发活跃 Agent 数上限（例如 32）与单请求体大小上限（例如 16 KiB），防异常刷爆内存。
  - 内置定时清理（如每 1s 检查过期项，有过期才广播变化，timer 调用 `.unref()` 不阻塞进程退出）。
- 路由接入（`packages/server/server.mjs`，同样受既有 `Host` 校验保护）：
  - `GET /api/presence`：返回 `{ agents: [...] }`。
  - `POST /api/presence`：校验并 upsert 一条 Agent 状态，立即向所有 SSE 客户端广播 `event: presence\ndata: ...\n\n`，返回 200 `{ ok: true, agent }`。
  - `DELETE /api/presence/:agentId`：删除对应 Agent 并广播，返回 200 `{ ok: true }`。
  - 复用 `/api/events`：客户端连上时除既有初始 `etags` 消息外，立即补发一次 `event: presence\ndata: <snapshot>\n\n`。
- **自动兜底光标合成**：
  - 当 `PATCH /api/canvas` 或 `PATCH /api/layout` 成功写入且请求头带有 `X-Miyoo-Agent`（以及可选 `X-Miyoo-Agent-Name`、`X-Miyoo-Agent-Label`、`X-Miyoo-Agent-Color`、`X-Miyoo-Agent-Action`）时，自动从 patch payload 提取目标 `boardId`（或新增的画板 id），在内存 Presence Hub 中合成一条 TTL 为 `6000ms` 的光标记录并广播，无需 Agent 单独调用 `/api/presence`。

### 2. 正式 stdio MCP 画布写入与 Presence 工具（`packages/mcp/`）

- 在 `packages/mcp/server.mjs` 实现纯 Node、基于 JSON-RPC 2.0 stdio 的正式 MCP 服务（参考 `mcp/mcp-stdio.mjs` 的无依赖简洁风格，并复用 `@miyoo/schema` 做原子读写与 schema 校验；支持命令行参数 `--project <目录>`、`--server <http://canvas.localhost:47631>` 或环境变量 `MIYOO_PROJECT` / `MIYOO_SERVER`）：
  - `canvas_get_state`：读取项目 `canvas.json` 与 `layout.json`，返回分组、页面、画板列表与坐标摘要；
  - `canvas_upsert_board`：增量新增或更新一块画板（标题、分组/父节点、source、设备规格、位置 `x/y`、可选 `x-agent-status: 'building' | 'ready'`），使用 `@miyoo/schema` 原子写回文件；若同时传入 `agentId`/`agentName`/`label`，顺便向本机服务 `POST /api/presence` 上报光标（服务未启动或超限时静默降级不报错，不影响写文件）；
  - `canvas_set_presence`：直接向本机服务 `POST /api/presence` 上报 Agent 光标位置、目标画板与状态文案；
  - `canvas_clear_presence`：向本机服务 `DELETE /api/presence/:agentId` 清除光标。
- 在 `packages/mcp/test/` 写完备单测：覆盖 JSON-RPC `initialize`/`tools/list`/`tools/call`、增量写入 `canvas.json` + `layout.json`、并发上报 Presence 到真实临时 HTTP 服务并收到 SSE 广播、服务未启动时降级不失败。

### 3. 前端多 Agent 光标层、画板工作态与干活标识（`packages/canvas/src/agent-*`）

- **状态订阅（`agent-presence.jsx`）**：
  - 在 `canvas-data.jsx` 中为已有 `EventSource('/api/events')` 增加 `events.addEventListener('presence', ...)` 监听，将活跃 `agents` 数组透传给 `Workspace`（不影响原有 `onmessage` 行为）。
- **Figma 风格多光标渲染层（`agent-cursors.jsx` + `agent-presence.css`）**：
  - 使用 **`perfect-cursors`**（`PerfectCursor`）为每个 `agentId` 驱动平滑样条插值。
  - 坐标映射：
    - 若 Agent 指定了 `boardId` 且该画板在当前场景中存在：将 `(board.x + (x ?? 0.5) * board.w, board.y + (y ?? 0.5) * board.h)` 通过当前 React Flow 相机 `viewport` 实时投影到屏幕坐标；
    - 若未指定 `boardId` 但有世界坐标 `(x, y)`：直接按相机投影；
    - 若 Agent 在**其他场景**干活：不在当前画布乱飘，而是通过 `<AgentStatusPill />` 显示其所在场景，点击可一键切场景飞过去！
  - 视觉表现：精致 SVG 光标箭头 + 圆角彩色胶囊名牌（显示 `name` 与简短 `label` 如 `Codex · 构建支付页`），支持不同 `action` 轻微呼吸动效，全层 `pointer-events: none` 不拦截任何画布/iframe 交互，支持 `prefers-reduced-motion`。
- **画板工作态与构建态（`flow-adapter.jsx` 最小增强）**：
  - 当某画板被一个或多个活跃 Agent 指向，或画板本身带有 `x-agent-status === 'building'` 时：
    - 画板外框呈现对应 Agent 颜色的柔光脉冲描边；
    - 画板标题旁展示小巧彩色工作态标签（如 `Codex · 构建中`）；
    - 当 `x-agent-status === 'building'` 且尚无可用内容时，画板内部展示优雅的「正在生成…」骨架占位，等 Agent 写入 `ready` 或真实源就绪后自动切换。
- **可插拔「多 Agent 干活标识」胶囊（`agent-status-pill.jsx`）**：
  - 暴露清晰无侵入的组件接口 `<AgentStatusPill agents={agents} onFollow={locateAgent} />`：
    - 当 `agents.length === 0` 时返回 `null`（平时零视觉干扰）；
    - 有活跃 Agent 时以 Stitch 风格轻悬浮胶囊呈现（彩色脉动圆点 + Agent 数量与头像/名字胶囊，悬停展示当前动作文案，点击任意 Agent 调用 `onFollow` 自动切换场景并平滑聚焦到该 Agent 正在操作的画板）。
  - 在 `workspace.jsx` 中暂挂于画布底部偏中悬浮位置（带 `data-agent-status-pill=""`），方便后续与 `p5a-shell` 合并时直接移入 `status-agents` 槽位。

## 验收标准（必须逐项实测并记录命令与输出）

1. `npm run build` 成功，检查打包后 `packages/canvas/dist/workspace.js` 体积增量合理（记录具体字节数）。
2. `npm test` 全部通过（含新增的 `packages/server/test/` Presence/SSE/自动兜底单测、`packages/mcp/test/` MCP 工具单测、`packages/canvas/test/` 光标投影与 Presence 单测）。
3. `npm run test:e2e` 原有 5 套 CDP 端到端全部通过。
4. 运行新建的 `node packages/canvas/e2e/agent-presence.mjs` 通过：真实启动本机服务 + Chrome，模拟 **2~3 个并行 Agent** 一边通过 MCP/API 增量新增「构建中」画板、一边持续上报光标与状态，实测验证：
   - 画布上实时长出新画板且展示工作态描边/角标；
   - 页面真实渲染出多个彩色 Agent 光标及名字/状态气泡；
   - `<AgentStatusPill />` 展示活跃 Agent，点击后相机平滑定位到目标画板（含跨场景跳转）；
   - TTL 过期或 `DELETE /api/presence/:agentId` 后光标与胶囊自动消失，且项目目录 `canvas.json`/`layout.json` 中不残留任何 Presence 脏数据。
5. `node packages/canvas/check-verbatim.mjs`、`node packages/canvas/check-provenance.mjs`、`npm run check:decoupled` 全部通过。
6. `git status` 干净，提交到分支 `p5b-agents` 并推送 `origin p5b-agents`。

## 产出位置

- 分支：`p5b-agents`（推送到 `origin p5b-agents`，不动 `main`）。
- 汇报内容须区分「**实测**」与「**推测**」，写明：新增依赖核对结论、新增/修改文件清单、构建产物大小变化、各项测试与 E2E 实测结果、遗留问题。
Placement: this machine (local), the user named it.
