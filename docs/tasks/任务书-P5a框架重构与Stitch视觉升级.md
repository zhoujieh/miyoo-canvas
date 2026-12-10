# 任务书：P5-a 画板框架重构、坑位预留与 Stitch 极简视觉升级（执行者：Codex）

**选用**：codex / gpt-6.2-sol / high / 理由：跨前端外壳、Tab 扩展注册表、视口避让与 5 套 CDP 端到端回归，需要在保持全部既有交互与原样度检查通过的前提下完成架构重构与 Stitch 风格视觉落地。

## 目标与原因

将现有画板外壳从「旧版全屏毛玻璃左右常驻浮层 + 底部宽工具栏」演进为 **Stitch 极简无界悬浮风格 + 模块化扩展坑位框架**：
- 整体划分为**上下两栏**（上栏核心工作区 + 下栏紧凑状态栏坑位）；
- 上栏逻辑划分为**左中右三栏**，但视觉上**不做传统硬分割三栏**，保留大面积干净浅灰点阵画布与按需浮现的悬浮胶囊/浮卡；
- 左侧三段式悬浮菜单（① 入口坑位 / ② 场景目录 / ③ 扩展坑位）；
- 中间顶部悬浮胶囊 **Tab 标签栏**（主 Tab「画布」常驻，点 `+` 可扩展打开**需求文档 Markdown**、**其他网页**等异构内容）；
- 右侧隐藏栏预留扩展坑位（默认隐藏、0 占位）；
- 现有属性/样式/修改单/评审面板继续作为**画布内不占位浮层按需显示**，工具栏收拢为 Stitch 风格的右侧竖排极简胶囊。

## 范围与环境

- **起点提交**：`9a8a373`（当前 `main` 尖端）。进入新工作树后第一时间检查 `git rev-parse HEAD` 是否为 `9a8a373`；如起点不符先停下汇报。
- **分支与工作树规则**：
  - 本工作树挂在主检出 `id:11bf316a-aeaa-40ed-a54e-6e6e3ecdb952::/Users/vikes/Documents/code/miyoo-ux-canvas` 下作为子项。
  - 若 Orca 默认生成了带人名前缀的分支（如 `Jee/...`），首次提交/推送前用 `git branch -m p5a-shell` 改为 `p5a-shell`，推送 `git push -u origin p5a-shell`；**不动 `main`，不强推**。
- **允许改**：
  - `packages/canvas/src/`（改造外壳、样式、工具栏、视口避让，并新建 Tab / 插槽 / 状态栏组件）
  - `packages/canvas/dist/`（构建产物）
  - `packages/canvas/e2e/`（仅适配新布局/按需浮层打开路径，不得删除或削弱既有功能断言）
  - `packages/canvas/test/`（新增框架/Tab/槽位/避让单测）
  - `packages/canvas/check-verbatim.json`（仅在行号变动导致 `check-verbatim.mjs` 报错时同步目标行号，不改变原样度口径）
- **明确不许碰**（避免与并行分支 `p5b-agents` 冲突）：
  - `packages/server/`、`packages/schema/`、`packages/mcp/`、`mcp/`、`worker/`、`probes/`、`examples/`
  - 根 `package.json`、`package-lock.json`、`packages/canvas/package.json`（**本任务不新增任何 npm 依赖**，Markdown 直接使用仓库已安装的 `@astryxdesign/core/Markdown`）
  - `docs/`、`CLAUDE.md`、`AGENTS.md`、`PROVENANCE.md`
- **共同约束**：先读 `CLAUDE.md` 与 `AGENTS.md`，全部共同约束适用（中文提交说明 + 末尾 `Co-Authored-By`、不改 git 身份、不引入旧项目词表、结论区分「实测/推测」）。

## 要做的事

### 1. 上下两栏 + 插槽坑位体系（`workspace-slots.jsx` / `status-bar.jsx`）

- 将 `Workspace` 根结构重构为清晰的两层逻辑域：
  - **上栏（`.workspace-core`）**：核心工作区，画布底色与点阵铺满整个核心区，无通栏硬边框。
  - **下栏（`.workspace-statusbar`）**：底部状态栏坑位，采用 Stitch 极简悬浮胶囊风格（底部紧凑透明/微透带，不画沉重通栏割裂线），提供结构化插槽：
    - `left`（`data-slot="status-left"`）：预留扩展坑位，默认放极简服务连接状态点（正常/断连提示）；
    - `center`（`data-slot="status-agents"`）：预留给多 Agent 干活标识挂载的空坑位（为空时零视觉占位）；
    - `right`（`data-slot="status-right"`）：在「画布」Tab 激活时，复刻 Stitch 截图右下角紧凑胶囊组：`[撤销 | 重做]`（接入属性/样式撤销重做）、`[缩放%]`（点击弹出缩放菜单，含放大/缩小/适应/百分比档位）、`[?]`（打开快捷键弹窗）。
- 同时为左侧①入口区（`data-slot="left-entry"`）、左侧③扩展区（`data-slot="left-footer"`）、右侧隐藏栏（`data-slot="right-dock"`）建立统一的插槽/扩展注册抽象，方便后续无痛扩展。

### 2. 左侧三段式悬浮菜单栏（不占死板通栏）

- 参考 Stitch 截图左上角风格：
  - 顶部左侧保留轻盈的悬浮触发入口（`[≡]` 菜单按钮 + 项目标题，无 74px 厚重通栏渐变遮罩），点击或按 `⌘.` / `Tab` 展开/收起左侧菜单浮卡；收起时保留边缘触发器（`SceneEdgeTrigger`）以便鼠标贴边或点击快速唤出。
  - 展开态以离边圆角悬浮白/微透轻阴影卡片呈现（支持现有 `useResizable` 调宽），内部清晰分为 **3 块区域**：
    1. **入口区（顶部固定）**：项目标题/状态 + 快捷入口坑位（至少提供「全部场景」/ 钉住收起切换，留出 `left-entry` 扩展槽）；
    2. **目录区（中间 `flex: 1` 滚动）**：承接现有 `Scenes` 场景分组列表与 `@dnd-kit` 拖拽排序。**跨 Tab 联动**：当前在非画布 Tab 时点击任意场景，自动切回「画布」Tab 并切换到该场景；
    3. **扩展区（底部固定）**：预留 `left-footer` 扩展槽位（简洁低存在感，预留快捷入口/扩展项渲染）。
  - 保持窄屏（`matchDrawerLayout`）下的 `Drawer` 抽屉体验不退化。

### 3. 中间顶部悬浮胶囊 Tab 栏与异构内容扩展（`workspace-tabs.jsx`）

- 顶部居中（或避让左上标题的居中）放置 Stitch 风格的**悬浮胶囊 Tab 栏**（圆角 pill、轻白底 + 细描边 + 柔阴影，无通栏横条）：
  - 常驻主 Tab：**「画布」**（`kind: 'canvas'`，不可关闭；场景切换仍在左侧目录区）。
  - 右侧提供 **`+` 按钮**（`aria-label="新建标签页"`），点击弹出轻量菜单（复用 `@astryxdesign/core/DropdownMenu` 或 `Popover`），支持新增可扩展内容 Tab：
    1. **需求文档（`kind: 'markdown'`）**：使用仓库已安装的 `@astryxdesign/core/Markdown` 渲染 Markdown；支持选择本地 `.md`/`.txt` 文件（纯前端 `FileReader`）或切换「编辑 / 预览」粘贴文档内容，支持自定义标题；
    2. **网页（`kind: 'webpage'`）**：提供简洁地址栏（输入 `http://` 或 `https://` URL 后加载）与内嵌 `<iframe>`（合理 `sandbox` 属性），同时给出清晰的兜底提示与「在新窗口打开」按钮（应对目标站点 `X-Frame-Options` / CSP 拦截）。
  - Tab 支持切换、关闭（主画布 Tab 除外）、本地会话状态记忆（或组件内清晰状态管理），并通过 `TabRegistry` 暴露标准注册结构，便于未来扩展其他类型 Tab。
- **切 Tab 保活**：切换到文档或网页 Tab 时，画布 Tab 的 DOM 保持挂载但不可见（不销毁相机位姿、选中态和样式草稿），且非可见态下通知 `Canvas` 暂停激活实时 iframe 预算；切回「画布」Tab 时立即恢复。

### 4. 右侧隐藏栏坑位 + Stitch 竖排工具胶囊 + 按需不占位属性浮层

- **右侧隐藏栏（`right-dock`）**：在核心工作区右侧预留受控折叠槽位，默认 `open: false`（0 宽度、不渲染视觉干扰），留好注册面板列表与开关接口。
- **右侧竖排工具胶囊（改造 `canvas-toolbar.jsx`）**：
  - 仅在「画布」Tab 激活时显示；参考 Stitch 截图右侧中段，改为**竖排白底微阴影悬浮胶囊**（`border-radius: 9999px`），当前激活模式使用**深黑实心圆底（`#18181B`）+ 白图标**。
  - 收纳核心画布操作：预览/抓手（`Z`）、编辑元素（`V`）、添加标注（`C`）、适应全部（`⌘0`）、聚焦当前画板、打开/收起属性与修改单浮层（以及窄屏检查器入口）。缩放菜单与帮助按钮移至右下角 Stitch 胶囊组（仍完整保留 `⌘0` / `⌘+` / `⌘-` / `?` 全部快捷键）。
- **属性/样式/修改单/评审浮层（不占位、按需显示）**：
  - 严格定位在「画布」Tab 内部右侧、贴近右侧工具胶囊内侧（不占布局流、不与未来右侧隐藏栏冲突）。
  - **按需显隐规则**：
    - `preview` 模式下默认隐藏浮层，给画布最大化纯净视野；
    - 当用户切换到 `edit`（`V`）或 `comment`（`C`）、在桥接页面点选元素、点击工具条上的「属性 / 修改单」按钮、或点击打开评审时自动浮出；
    - 面板头部提供轻巧关闭按钮，按 `Esc`（在非二级弹窗态）或点关闭可收起浮层回到纯净画布；
    - 保留 `.workspace-inspector` 类名、`.inspector-title-label`、`useResizable` 调宽与所有无障碍属性。

### 5. 视口避让收口与视觉精修

- 封装统一的可见浮层避让计算（如 `packages/canvas/src/viewport-insets.mjs`），替换 `canvas.jsx`、`board-bridge.jsx`、`review-position.jsx` 中零散的 `.desktop-panel--left` / `.desktop-panel--right` 查询，统一考虑：当前可见的左侧浮卡、右侧浮层/工具胶囊、顶部悬浮 Tab、底部状态胶囊区。
- 视觉全面对齐 Stitch 极简风：浅灰点阵底（低对比细腻点阵）、纯白/浅灰胶囊、0.5px–1px 极细描边、柔和扩散阴影、深黑激活点睛、克制留白。

## 验收标准（必须逐项实测并记录命令与输出）

1. `npm run build` 成功，构建产物更新到 `packages/canvas/dist/`。
2. `npm test` 全部通过（含新增的 Tab 注册表 / 槽位 / 避让逻辑单测）。
3. `npm run test:e2e` 全部 5 套 CDP 端到端通过（如因属性浮层改为默认按需隐藏或按钮位置变更导致旧测试步骤需先打开浮层，可在 E2E 中按新交互更新操作步骤，并在汇报中逐条说明改动；**不得删除任何原有功能断言**），同时补充验证：
   - 顶部悬浮 Tab 栏新增 Markdown 需求文档 Tab、切换到文档再切回画布后相机与状态保持；
   - 顶部悬浮 Tab 栏新增网页 Tab 与兜底链接可用；
   - 左侧三段式悬浮菜单收起/展开与目录跨 Tab 切回画布；
   - 右侧属性浮层默认隐藏、按需弹出、关闭收回，不挤压画布布局。
4. `node packages/canvas/check-verbatim.mjs` 与 `node packages/canvas/check-provenance.mjs` 与 `npm run check:decoupled` 全部通过。
5. `git status` 干净，所有改动按有意义的提交提交到分支 `p5a-shell` 并推送 `origin p5a-shell`。

## 产出位置

- 分支：`p5a-shell`（推送到 `origin p5a-shell`，不动 `main`）。
- 汇报内容须区分「**实测**」与「**推测**」，写明：新增/修改文件清单、E2E 适配明细、各项命令的实测结果、遗留问题。
Placement: this machine (local), the user named it.
