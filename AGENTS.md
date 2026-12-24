# MiYoo Canvas

本文件是仓库面向开发者与编码 Agent 的核心工程与协作规范（上限 `≤ 120 行` 且 `≤ 6,000 字符`，由 `scripts/check-docs.mjs` 硬控）。

## 1. 元原则与基本红线
- **结构优于文字（Encode Lessons in Structure）**：能写成 `lint` / 单测 / Hook / 脚本的规则一律用机制硬控并删除文字；同一类纠偏出现第 2 次必须转机制。
- **最小改动与实证闭环**：能删旧代码解决不加新层；修缺陷必先稳定复现再改，基于同一前提连修 2 次仍失败立即停手质疑前提本身；绝不把本可自测的验证推给人类。
- **改前先查文档**：改代码前先查 [`docs/architecture/架构与功能地图.md`](docs/architecture/架构与功能地图.md) 与 [`docs/conventions/canvas/DESIGN.md`](docs/conventions/canvas/DESIGN.md)。
- **画布 UI 组件与主题铁律**：改画布界面前先运行 `npx astryx component <Name> --zh --dense` / `npx astryx search <关键词> --json` / `npx astryx theme list --json` 核对组件原语与标准 Props，统一走 `MiYooProvider` + `canvasTheme`，严禁新增 `.astryx-*` 私有样式覆盖。
- **MiYoo 专属多态 UI 收敛**：多处复用或带多态的 MiYoo 专属 UI 须抽为独立受控组件沉淀至 `packages/canvas/src/ui/`，统一状态枚举与语义 Token，严禁在不同入口各写一套视觉语言。
- **严守任务范围**：严格按任务单/Issue「本次要做」实施，严禁顺手新增未勾选的功能、UI、按钮、提示文案或跨模块绑定；遇新需求与旧概念/数据结构撞车须先停下请示；交付时单列超范围改动（无则注明无）。
- **表达与证据**：全程简明中文，严格区分**实测**、**推测**与**未验证项**。
- **隐私与现场保护**：严禁写入本机绝对路径、内网域名、账号、Cookie、Token 或私有载荷；不触碰仓库以外的业务项目。
- **依赖与协议**：Apache-2.0 协议；新增正式依赖须说明用途，非 MIT / Apache-2.0 先取得维护者同意。

## 2. 构建、测试与门禁（Node `>= 22.13.0`，推荐 Node 24）
- **构建**：`npm run build`
- **全量单测与规范**：`npm test`、`npm run lint`（覆盖命名、文档治理、`AGENTS.md` 体积棘轮、跨包依赖与测试守卫、来源登记、MCP 指南同步）
- **测试隔离**：所有测试必须使用临时端口与独立 `MIYOO_HOME`，严禁占用常驻画布端口 `47631` / `47632`；Node 子进程一律用 `process.execPath`。
- **测试分工**：自动化测试收口到 `npm test` 单测，不再写也不再跑浏览器 E2E，真浏览器体验由维护者在预览环境亲测。
- **发版门禁**：统一执行 `npm run release:publish -- <x.y.z>`（校验更新日志精简度并运行 `build`、`npm test`、`lint`、`check:conventions:dist`）。

## 3. 分支、提交与交付
- **分支规范**：唯一常驻主干 `main`（禁强推、禁塞半成品），只读产物分支 `release` 仅由发版脚本更新；开发一律切短分支（`version/v<x.y.z>`、`hotfix/v<x.y.z>`、`feat|fix|refactor|chore|docs/<topic>`），合入后立即删除；编码 Worker 严禁直推 `main`。
- **提交规范**：`<type>(<scope>): <中文简述> (Refs #<n>)`，`type` 限于 `feat`/`fix`/`perf`/`refactor`/`style`/`docs`/`test`/`chore`（封板可用 `release:`）；过程提交严禁写 `Closes/Fixes/Resolves #n`。
- **操作 Hook**：主仓 `.claude/hooks/guard-git.sh` 已硬拦直推 `main`、强推及提交信息中的 `Closes/Fixes/Resolves #n`。
- **更新日志**：遵循 [`docs/release/发版流程.md`](docs/release/发版流程.md)；须包含 `### 新增功能` 或 `### 优化与修复`、总条目 `≤ 8` 条、单条正文 `≤ 35` 字（发版门禁硬控）。
- **交付汇报**：编码 Worker 仅在受阻或最终交付时汇报（`≤ 15` 行），测试与构建输出只取尾部摘要。

## 4. 新增事项登记清单与按需文档
- 新增 `MIYOO_*` 环境变量 → 同步 `scripts/check-docs.mjs` 已登记清单与文档。
- 新增或修改 `schema/*.schema.json` → 确认构建产物与插件运行时清单同步。
- 升级 `lucide-react` → 同步 `packages/schema/src/layout/lucide-icon-names.mjs` 白名单。
- 公共能力、跨包依赖、错误处理与预览约定 → [`docs/conventions/engineering/code-conventions.md`](docs/conventions/engineering/code-conventions.md)
- 单测编写、防膨胀、分类命名与标签规范 → [`docs/conventions/engineering/testing.md`](docs/conventions/engineering/testing.md)
- 发版流程与变更日志细则 → [`docs/release/发版流程.md`](docs/release/发版流程.md)
