# 任务书 P6c：所有面板头垂直居中，新增"在系统浏览器打开"

选用：codex / gpt-6.2-sol / medium。理由：一处是共用原语的样式修正，一处是新增一个窄接口的服务端端点加一个按钮，边界清楚。

## 目标与为什么

用户 2026-12-09 的两条要求：
1. 所有面板的标题栏内容没有居中对齐。**实测**（用户截图）：检查器标题上方留白约 63px、下方约 39px；"画板属性"面板同样偏下。
2. 少了一个"在系统浏览器打开"的功能。画布常在 Orca 内置浏览器里看，需要一键用系统默认浏览器打开当前画布。

## 依据

- `docs/conventions/DESIGN.md`：Layout「外壳几何」中 `panel-header` 一条（48px、整体垂直居中、有副标题时 56px、所有面板用同一个 `PanelHeader`）；「顶栏右侧」一节。
- `docs/results/S0a结果.md`：worker 里只能用 `open`（macOS）/ `xdg-open` / `start` 打开系统浏览器，`shell.openExternal` 不可用。
- 现状入口：`packages/canvas/src/ui/index.jsx` 与 `ui/primitives.css`（`PanelHeader`）、`workspace-header.jsx`、`workspace-tabs.jsx`（已有"在新窗口打开"）、`packages/server/server.mjs`。

## 范围

允许改：
- `packages/canvas/src/ui/index.jsx` 中 `PanelHeader`；`ui/primitives.css` 中 `.ui-panel-header*` 规则（**只改布局：高度、对齐、内边距，不改颜色与背景**）
- 各面板对 `PanelHeader` 的调用处，若有自带头部实现的面板（抽屉、对话框、修改单弹窗、预览对话框、场景面板、评审面板），统一改用 `PanelHeader`；其中涉及检查器内部内容区的改动不做（归 P6b）
- `packages/canvas/src/workspace-header.jsx`（新增右上角胶囊与按钮）、对应 CSS 规则（仅布局）
- `packages/server/server.mjs` 与新增 `packages/server/open-external.mjs`、`packages/server/test/open-external.test.mjs`
- `packages/canvas/e2e/design-census.mjs`（新增"面板头居中"检查）、`design-states.mjs`
- `docs/results/P6c结果.md`

不许碰：`flow-links.*`（P6a）、`inspector-panel.jsx`、`style-inspector.jsx`、`board-properties.jsx`、`workspace.jsx` 里的 `inspector` 组装与 `#canvas-inspector`（P6b）、`tokens.css`、`Theme` 与任何颜色/背景/阴影/模糊规则（P6d）、`packages/mcp`、`packages/schema`、`design-exemptions.json`。

## 要做的事

### A. 面板头垂直居中

- `PanelHeader` 高度 48px（用 `--panel-header-height`；该变量在 `tokens.css`，**不要改 tokens.css**，改为在 `primitives.css` 里写 `min-height: 48px` 并在结果文档提示 P6d 同步 token）。内容用 `display:flex; align-items:center`，上下内边距相等。
- 有副标题（元素的标签名与 id、画板尺寸等）时标题与副标题合成一块，整块居中，高度可到 56px，上下内边距仍相等。
- 标题单行省略，图标区固定在右侧、与标题中线对齐；关闭按钮永远在最右。
- 全部面板头走同一实现；列出你核对过的每一个面板（场景、检查器、画板属性、修改单、评审、各抽屉、各对话框）及改动前后头部高度与标题中线偏差的实测值。

### B. 在系统浏览器打开

- 顶栏右上角新增与左上项目入口对称的 `ToolCapsule`（用现有 `ui/` 原语，不要手写样式），先只放一个按钮：图标 `ExternalLink`（lucide），悬停提示"在系统浏览器打开"。窄屏同样显示。
- 点击后前端 `POST /api/open-external`，body 只带 `{ scene: <当前场景 id 或空> }`；**不接收任意 URL**。服务端自己用监听的 origin 拼出画布地址（本机 `http://canvas.localhost:<port>/`，保持与现有访问地址一致，场景以现有 URL 参数/哈希方式带上），再按平台调用 `open` / `xdg-open` / `cmd /c start`，用 `spawn` 传参数组，不经 shell。
- 安全：只接受来自本画布同源（校验 `Origin`/`Host` 为本服务地址）的 `POST`；场景 id 只允许字母数字与 `-_.`，否则忽略；失败返回明确错误，前端用现有的 `status` 提示（不弹新对话框）。
- 单元测试用注入的假 `spawn` 覆盖：参数拼接、同源校验、非法场景 id、不同平台命令、spawn 失败。**测试里绝不真的打开浏览器。**

## 约束

- `CLAUDE.md` 共同约束全部适用；不新增依赖。
- 仓库内不出现旧项目名称与内网域名；命令与变量统一 `miyoo` 前缀（若需要新环境变量）。
- 不改 `workspace-tabs.jsx` 里已有的"在新窗口打开"。

## 验收标准

1. `npm test` 全过，含 `open-external.test.mjs`。
2. `design-census.mjs --strict` 退出码 0，新增检查「面板头居中」：每个面板头内标题与图标垂直中线差 ≤ 1px，头部上下内边距差 ≤ 1px；覆盖 S4c、S5a、S6、S2 的左侧场景面板及抽屉布局（1024×720）。
3. `npm run test:e2e` 全过。
4. 实测：在 Orca 内置浏览器或 Chrome 打开画布，点击按钮，**由负责人在真实环境验证**系统浏览器确实打开；你在结果文档里写明自己能验证到哪一步（例如只验证到 `spawn` 参数），未验证的标 **推测**。
5. 截图：顶栏右上胶囊、检查器头、场景面板头各一张（1440×900），存 `docs/results/p6c-shots/`。
6. 结果文档按「任务 → 结果 → 证据 → 未解决问题」写，每条结论标注 **实测** 或 **推测**。

## 产出位置

- 分支：先 `git branch -m` 改名为 `p6c-header`，`git push -u origin p6c-header`。
- 结果：`docs/results/P6c结果.md`。
- 起点：`p5c-polish`。不合并、不碰 `main`。
