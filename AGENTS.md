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
- **测试分工**：自动化测试全面收口到 `npm test` 单测（专保核心业务逻辑、数据持久化/撤销、安全鉴权隔离、代理与 MCP 协议）；不再写也不再跑任何浏览器 E2E，真浏览器交互与页面体验由维护者在预览环境亲测。
- **发版门禁**：统一执行 `npm run release:publish -- <x.y.z>`（运行 `build`、`npm test`、`lint`、`check:conventions:dist`）。

## 3. 分支、提交与交付
- 日常按版本工作区/分支（如 `version/v0.x.y`、热修 `hotfix/v0.x.y`）持续推进并及时推送上游，禁止强推（`--force`）；每完成一个小改动打清晰 commit（关联 Issue 时包含 `Refs #<n>`；工作区内直接完成的交互 UI / 验收微调可不建新单，满意后顺手补记 `docs/release/未发布变更.md`）。
- 新增或变更面向用户的画布功能/场景时，按需在独立演示仓（`https://github.com/zhoujieh/miyoo-demo`）补充演示画板；主仓 `examples/demo-shop/` 仅作极简自包含测试夹具使用。
- 发版、版本号同步与变更日志登记统一遵循 [`docs/release/发版流程.md`](docs/release/发版流程.md)；更新日志（`docs/release/未发布变更.md`、`CHANGELOG.md`、GitHub Release）遵循：**单条 `≤ 25–30` 字**（不含 `#编号`），禁止逗号连环套娃，统一写成 `**短标题**：一句话说清变化`（不写像素值、快捷键、减敏模式等细节）；**单版总数 `≤ 8` 条**，显式分 `### 新增功能` / `### 优化与修复`，发版前合并零碎微调。

## 4. 本仓 Orca 协作入口
- 日常按**版本工作区**推进：正式需求、排期与大功能由 MiYoo Bot 按建单逻辑统筹派工；交互 UI 小修小改与验收微调可由维护者直接在对应工作区通过普通编码 Agent 改完构建刷新预览，不再对日常改动强制走 [`scripts/workflow.mjs`](scripts/workflow.mjs) 重门禁（仅保留为存量单可选工具）。
- **三档降频评审与免机械复审**：纯 UI/样式/文案/体验返修/演示/文档脚本 **0 轮免审**；常规功能与画布状态逻辑 **1 轮内网审**（验收前统一审 1 次）；仅公网安全鉴权、代理转发、持久化与并发写、MCP 协议、多项目隔离 5 类红线走**高阶审**。定点修已知 P1（`≤ 4` 文件 + 精准回归单测）免机械复审，仅 P0 或大块核心架构返修才补 1 轮复审。
- **发版与 Worker 降本约定**：封板发版由版本负责人会话整理日志后直接执行 `npm run release:publish`，不再另派 Stage 1/2 发版 Worker；同模块续做/返修优先复用原编码 Worker；编码 Worker 仅在受阻需拍板或最终交付时汇报（强制 `≤ 15` 行），测试与构建输出只取尾部摘要，上下文涨至约 15 万或跨阶段时换新会话续做。

## 5. 公共能力、依赖与代码约定（2026-12-19 审查沉淀，存量清理见 Issue #171）
- **先搜再写**：新增常量表、正则、校验、请求辅助前，先全仓搜索是否已有同类实现；已有则复用，不得手写平行副本。同一段逻辑出现第 2 处时评估抽取，出现第 3 处必须抽取。**抽取必须不改变现有行为**，并先补齐能证明行为一致的单测。
- **公共能力放哪层**：零 Node/DOM 依赖、且被 ≥ 2 个包使用的常量、校验与算法，下沉到 `@miyoo/schema`；仅 `scripts/` 内共用的放 `scripts/` 内共享模块；仅前端共用的放 `packages/canvas/src/` 对应领域目录。
- **单一来源**：以下内容只允许一份实现——敏感键与凭据脱敏词表、服务 ID 保留字与格式、禁止的代理/身份头名单、页面令牌读取与注入（前端统一经 `packages/canvas/src/canvas/project-path.mjs` 的 `readPageToken` / `withPageTokenHeaders`，不再各自读 `meta` 标签拼头）。
- **跨包依赖单向**：`@miyoo/schema` 不得依赖其他内部包（尤其不得反向 import `packages/canvas`）；新代码禁止用 `../<其他包>/src/...` 深链引用他包源码，须经该包 `package.json` 的 `exports` 并在使用方声明依赖；新增 Workspace 包或内部依赖须同步声明。
- **错误处理**：空 `catch {}` 必须判断预期错误码（如 `ENOENT`）或注释降级原因；持久化、校验、鉴权路径禁止静默吞错；服务端 `console.error` 统一带 `[miyoo-<模块>]` 前缀，且消息经脱敏后输出。
- **新增事项登记清单**：新增 `MIYOO_*` 环境变量须同步 `scripts/check-docs.mjs` 的已登记清单与文档；新增或修改 `schema/*.schema.json` 须确认构建产物与插件运行时清单同步；升级 `lucide-react` 须同步 `packages/schema/src/layout/lucide-icon-names.mjs` 白名单。
- **测试**：新增测试样例统一引用 `SCHEMA_VERSION`，不硬编码版本串；修改 `MIYOO_HOME` 的测试须在 `t.after()` 中成对恢复；运行时代码不得引用 `test/fixtures/`。
