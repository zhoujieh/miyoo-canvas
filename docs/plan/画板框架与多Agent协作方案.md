# 画板框架优化与多 Agent 协作设计方案

日期：2026-12-09　状态：**已定稿（用户确认并行开工）**　基线提交：`9a8a373`

> 标注约定：**实测** = 本仓代码或本机命令直接验证；**推测** = 据公开资料或设计推理。

## 1. 背景与目标

基于用户对画板整体框架与实时协作体验的优化诉求，以及参考视觉（Google Stitch 极简无界画布风格），本方案将画板演进为两项并行落地的主线：

1. **P5-a 框架重构与 Stitch 视觉升级（分支 `p5a-shell`）**：
   - 保持「**架构分域（上下两栏 + 上栏左中右 + 顶部扩展 Tab + 右侧隐藏栏 + 按需浮层属性面板），视觉无界（Stitch 极简悬浮胶囊、按需出现、不画传统硬分割三栏）**」。
   - 为尚未规划细项的区域预留清晰、低噪音的扩展坑位（Slot / Registry）。
2. **P5-b 写代码同步生成与多 Agent 干活标识（分支 `p5b-agents`）**：
   - 在不引入重型云端 CRDT/多人后端的前提下，复用本仓现有 Node 本地服务、SSE `/api/events`、原子写与 MCP，实现多 Coding Agent 写代码时同步生成画板，并在画布上呈现类似 Figma 的多彩色光标与干活标识。

## 2. P5-a 框架架构与视觉规范

### 2.1 整体两栏 + 逻辑三栏（无界悬浮形态）

- **全屏画布铺底**：极浅中性灰背景与轻点阵贯穿整个核心区，不做厚重通栏底色与死板竖向分割线。
- **下栏（底部状态栏坑位）**：
  - 位于视口最底部的轻量容器，提供 `left / center / right` 三个可注册插槽（默认采用 Stitch 风格悬浮胶囊分组，不画硬边框）：
    - `left`：预留坑位（首批放轻量服务连接状态点）；
    - `center`：预留 `status-agents` 坑位（P5-b 合并后挂入多 Agent 活跃胶囊，无 Agent 时零占位）；
    - `right`：复刻 Stitch 右下角紧凑胶囊 `[撤销 | 重做]`、`[缩放%]`、`[?]`（在画布 Tab 激活时展示）。
- **上栏左侧：三段式悬浮菜单栏**
  - 默认可收起为左上角 Stitch 风格极简入口（`[≡] 项目名` + 悬浮触发按钮），展开为离边圆角轻阴影浮卡，支持钉住与自动收起，继续响应 `⌘.` / `Tab`。
  - 内部清晰划分为 3 块区域：
    1. **入口区（`left-entry` 坑位）**：顶部轻量区，放置项目/总览入口并预留快捷扩展槽。
    2. **目录区（场景切换）**：承接现有 `Scenes` 场景分组列表与拖拽排序；在非画布 Tab 点击目录项时自动切回「画布」Tab 并定位目标场景。
    3. **扩展区（`left-footer` 坑位）**：底部固定槽位，预留后续设置、插件入口等。
- **上栏中间：顶部可扩展 Tab 栏 + 内容视口**
  - **悬浮胶囊 Tab 栏**：顶部居中悬浮，固定主 Tab 为「画布」（不可关闭，场景切换仍在左侧目录），右侧带 **`+` 按钮**。
  - **异构内容注册表（`TabRegistry`）**：首批支持点击 `+` 新增两类扩展内容 Tab：
    - `markdown`（需求文档）：复用仓库已内置的 `@astryxdesign/core/Markdown`（**实测**已在 `node_modules/@astryxdesign/core` 导出，零新增依赖），支持打开本地 `.md` 文件或输入/编辑并即时预览 Markdown。
    - `webpage`（其他内容网页）：通过 URL 在 Tab 内嵌 `<iframe>` 展示；遇目标站 `X-Frame-Options` / CSP 限制时展示清晰提示并提供新窗口打开兜底。
  - **切 Tab 保活**：切离「画布」Tab 时保持画布节点挂载（隐藏显示并暂停非可见实时页预算激活），切回时相机位姿与编辑草稿零丢失。
- **上栏右侧：隐藏扩展栏 + 不占位属性浮层 + Stitch 竖排工具胶囊**
  - **右侧隐藏栏（`right-dock` 坑位）**：受控扩展槽，默认隐藏（0 占位），预留未来 AI 对话/活动流/文档大纲。
  - **右侧竖排工具胶囊**：将原底部宽工具栏收拢为 Stitch 风格的右侧居中竖排白底胶囊（预览/抓手、编辑元素 `V`、添加标注 `C`、适应/聚焦、属性/修改单浮层开关），激活项使用深黑实心圆底（`#18181B`）。
  - **属性/样式/修改单/评审浮层**：保留为画布内右侧按需浮层（`position: absolute`，位于右侧工具胶囊内侧，不占布局流），`preview` 默认隐藏，切 `edit`/`comment`、点选元素、点修改单或点属性按钮时浮出，`Esc` 或关闭按钮收回。

### 2.2 视口避让收口（实测影响面）

当前 `canvas.jsx`、`board-bridge.jsx`、`review-position.jsx` 四处直接查询 `.desktop-panel--left:not([inert])` 与 `.desktop-panel--right:not([inert])`。P5-a 需将其统一收口为公共布局避让计算（综合左侧可见菜单浮卡、右侧可见属性浮层/工具条、顶部 Tab 与底部状态区），确保 `fit()`、居中定位、实时页 `liveBudget` 与标注定位全部准确。

## 3. P5-b 写代码同步生成与多 Agent 协作光标方案

### 3.1 依赖核验（实测）

- 引入 `perfect-cursors@1.0.5`（**实测** `npm view perfect-cursors`：版本 `1.0.5`，许可证 `MIT`，`dist.unpackedSize = 82319` 字节，无外部云服务依赖），用于前端多 Agent 光标的 60fps 样条平滑插值。符合 `CLAUDE.md` 与 `docs/plan/方案v5.md` §8「买不造」及 MIT 许可约束。

### 3.2 服务端内存 Presence + SSE 广播（不落盘）

- 复用 `packages/server/server.mjs` 的 `/api/events` SSE 连接，新增命名事件 `event: presence`（不影响既有无名 `onmessage` 的文件 ETag 推送）。
- 新增纯内存模块 `packages/server/presence.mjs` 与接口：
  - `GET /api/presence`：返回当前活跃 Agent 列表。
  - `POST /api/presence`：接收 `{ agentId, name, color?, sceneId?, boardId?, x?, y?, action, label?, ttlMs? }`，字段严格校验与截断，仅限本机 `Host`，TTL 默认 10 秒自动过期清理并广播。
  - `DELETE /api/presence/:agentId`：Agent 干完活主动下线。
- **自动兜底光标**：当 `PATCH /api/canvas` 或 `PATCH /api/layout` 携带可选请求头 `X-Miyoo-Agent`（及可选 `X-Miyoo-Agent-Label` / `X-Miyoo-Agent-Color`）增改画板时，服务端自动为该 Agent 合成指向目标 `boardId` 的短暂 Presence，确保任意写画板的 Agent 自动呈现光标动作。

### 3.3 MCP 画布同步写入与 Presence 工具

- 在 `packages/mcp/` 提供正式的 stdio MCP 服务（复用 `@miyoo/schema` 原子读写，向本机画板服务 `/api/presence` 推送心跳，服务未起时优雅降级）：
  - `canvas_get_state`：获取当前项目分组、画板列表与坐标摘要；
  - `canvas_upsert_board`：新增或更新画板（支持 `x-agent-status: 'building' | 'ready'` 扩展字段，实现写代码时画板卡片同步长出并从构建态切入实时页）；
  - `canvas_set_presence` / `canvas_clear_presence`：主动上报/清除 Agent 光标位置与状态文案。

### 3.4 前端多 Agent 光标与干活标识

- **光标层（`<AgentCursorsLayer />`）**：叠加在 React Flow 视口层（`pointer-events: none`），将画板世界坐标实时投影至屏幕坐标，通过 `perfect-cursors` 平滑插值渲染彩色箭头 + 名字/状态气泡（缩放到全景档时字号保持清晰可读）。
- **画板工作态**：被活跃 Agent 指向或带 `x-agent-status: 'building'` 的画板显示同色微光脉冲描边与顶部状态标签（如 `Codex · 构建中`）。
- **状态栏干活标识（`<AgentStatusPill />`）**：展示当前活跃 Agent 胶囊，点击某 Agent 自动切换场景并平滑聚焦到其正在操作的画板。

## 4. 并行分工与合并策略

两个分支从 `9a8a373` 并行切出、各自独立工作树与严格互斥的文件主权：

| 分支 / 工作树 | 执行者 | 文件主权 | 合并顺序 |
| --- | --- | --- | --- |
| `p5a-shell` | Codex (`gpt-6.2-sol / high`) | 前端外壳、Tab、Stitch 样式、视口避让、既有 E2E 适配（不碰 `packages/server/`、`packages/mcp/`、`package.json` 依赖） | 先合入主线 |
| `p5b-agents` | Codex (`gpt-6.2-sol / high`) | `packages/server/`、`packages/mcp/`、`perfect-cursors` 依赖、前端新增独立 `agent-*` 模块及极小挂载点 + 专属测试 | 随后变基整合进 `p5a-shell` 的 `status-agents` 槽位 |
