# MiYoo ux Canvas

本文件是仓库面向所有开发者与编码 Agent 的唯一工程与协作规范。

## 1. 基本红线
- **改前先查文档**：改代码前先查架构文档（[`docs/architecture/架构与功能地图.md`](docs/architecture/架构与功能地图.md)）与 UI 约定（[`docs/conventions/canvas/DESIGN.md`](docs/conventions/canvas/DESIGN.md)）。
- **画布 UI 组件与主题铁律**：新增或修改画布界面前先在仓内运行 `npx astryx component <Name> --zh --dense` / `npx astryx search <关键词> --json` / `npx astryx theme list --json` 核对组件原语与标准 Props（如 `isDisabled`），统一走 `MiYooProvider` + `canvasTheme` 主题机制，严禁新增 `.astryx-*` 私有样式覆盖；完整 4 条铁律见 [`docs/conventions/canvas/DESIGN.md`](docs/conventions/canvas/DESIGN.md)。
- **严守任务范围（不私自加戏）**：严格按任务单/Issue「本次要做」实施，范围内的必要逻辑、状态与边界（如空态、撤销、防抖）应考虑周全；**严禁**顺手新增未勾选的功能、UI、按钮、提示文案、显示区域或跨模块绑定关系。若遇新需求与旧概念/旧数据结构撞车（如默认复用旧字段导致联动），须先停下来请示，不私自合并；交付时须单列任何超出原清单的改动（无则注明无）。
- **表达与证据**：全程简明中文，严格区分**实测**、**推测**与**未验证项**。
- **隐私与现场保护**：严禁在仓库代码、测试或文档中写入本机绝对路径、内网域名、账号、Cookie、Token 或私有载荷；不触碰仓库以外的业务项目。
- **依赖与协议**：本项目采用 Apache-2.0 协议；新增正式依赖须在 Issue/任务书中说明用途，许可证不明或非 MIT / Apache-2.0 时先取得维护者同意。

## 2. 构建、测试与门禁（Node `>= 22.13.0`，推荐 Node 24）
- **构建**：`npm run build`
- **全量单测与规范**：`npm test`、`npm run lint`（覆盖命名规范、文档治理、来源登记与 MCP 指南同步）
- **测试隔离**：所有测试必须使用临时端口与独立 `MIYOO_HOME`，禁止占用或影响常驻画布服务端口（`47631` / `47632`）。
- **端到端测试**（统一 tier 清单见 [`packages/canvas/e2e/runner.mjs`](packages/canvas/e2e/runner.mjs)）：仅验证功能正确性，不测动效、掉帧或观感等主观体验；测试重在开发过程中做扎实，不把欠账攒到发版。
  - **桌面端视口红线**：现阶段画布工作台仅面向桌面端，不新增工作台窄屏/`mobile: true` 视口测试用例（桌面画布内「手机设备画板容器」测试除外）。
  - **严格禁止无参数直跑 `runner.mjs` 或不设隔离直接单跑脚本**：`runner.mjs` 无参数仅打印帮助并退出非 0，每个脚本由 `runner.mjs` 统一分配并清理独立临时 `MIYOO_HOME` 及 `180s` 超时进程树回收（直接 `node packages/canvas/e2e/<name>.mjs` 必须先自行 `export MIYOO_HOME=$(mktemp -d)`）。
  - 日常改动与中间返修：全量单测 `npm test` + `npm run lint` + 通过 `npm run test:e2e:only -- <脚本名>`（或 `node packages/canvas/e2e/runner.mjs --only <脚本名>[,<脚本名>]`、`--tier <tier>`；支持 `--list`、`--fail-fast`、`--timeout <sec>` 及 `--` 后参数透传）仅跑本模块精准 `1–2` 个相关脚本，并随手同步受影响的旧脚本。
  - 验收与发版门禁：提请验收前仅跑 1 次核心冒烟档（`npm run test:e2e:quick`，8 个核心脚本，`≤ 3` 分钟）；**验收通过后零源码改动封板免重跑 E2E**，发版统一执行 `npm run release:publish -- <x.y.z>`（默认跑 `build`、`test`、`lint`、`check:conventions:dist`，按需传 `--with-e2e`）。仅底层多项目/路由/代理/持久化大改时按需跑专项 `--tier` 或全量功能档 `npm run test:e2e:full`。
  - 体验类与 `--perf` 帧率脚本归 `experience` tier（`npm run test:e2e:tier -- experience`），不进 `--quick` 与 `--full`，不为体验指标反复调阈值。

## 3. 分支、提交与交付
- 日常按版本工作区/分支（如 `version/v0.x.y`、热修 `hotfix/v0.x.y`）持续推进并及时推送上游，禁止强推（`--force`）；每完成一个小改动打清晰 commit（关联 Issue 时包含 `Refs #<n>`；工作区内直接完成的交互 UI / 验收微调可不建新单，满意后顺手补记 `docs/release/未发布变更.md`）。
- 新增或变更面向用户的画布功能/场景时，按需在独立演示仓（`https://github.com/zhoujieh/miyoo-demo`）补充演示画板；主仓 `examples/demo-shop/` 仅作极简自包含测试夹具使用。
- 发版、版本号同步与变更日志登记统一遵循 [`docs/release/发版流程.md`](docs/release/发版流程.md)；更新日志（`docs/release/未发布变更.md`、`CHANGELOG.md`、GitHub Release）遵循：**单条 `≤ 25–30` 字**（不含 `#编号`），禁止逗号连环套娃，统一写成 `**短标题**：一句话说清变化`（不写像素值、快捷键、减敏模式等细节）；**单版总数 `≤ 8` 条**，显式分 `### 新增功能` / `### 优化与修复`，发版前合并零碎微调。

## 4. 本仓 Orca 协作入口
- 日常按**版本工作区**推进：正式需求、排期与大功能由 MiYoo Bot 按建单逻辑统筹派工；交互 UI 小修小改与验收微调可由维护者直接在对应工作区通过普通编码 Agent 改完构建刷新预览，不再对日常改动强制走 [`scripts/workflow.mjs`](scripts/workflow.mjs) 重门禁（仅保留为存量单可选工具）。
- **三档降频评审与免机械复审**：纯 UI/样式/文案/体验返修/演示/文档脚本 **0 轮免审**；常规功能与画布状态逻辑 **1 轮内网审**（验收前统一审 1 次）；仅公网安全鉴权、代理转发、持久化与并发写、MCP 协议、多项目隔离 5 类红线走**高阶审**。定点修已知 P1（`≤ 4` 文件 + 精准回归单测）免机械复审，仅 P0 或大块核心架构返修才补 1 轮复审。
- **发版与 Worker 降本约定**：封板发版由版本负责人会话整理日志后直接执行 `npm run release:publish`，不再另派 Stage 1/2 发版 Worker；同模块续做/返修优先复用原编码 Worker；编码 Worker 仅在受阻需拍板或最终交付时汇报（强制 `≤ 15` 行），测试与构建输出只取尾部摘要，上下文涨至约 15 万或跨阶段时换新会话续做。
