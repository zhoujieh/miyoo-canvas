# MiYoo Canvas

本文件是仓库面向开发者与编码 Agent 的核心工程与协作规范（上限 `≤ 120 行` 且 `≤ 6,000 字符`，由 `scripts/check-docs.mjs` 硬控）。

## 1. 元原则与基本红线
- **结构优于文字（Encode Lessons in Structure）**：能写成 `lint` / 单测 / Hook / 脚本的规则一律用机制硬控并删除文字；同一类纠偏出现第 2 次必须转机制。
- **最小改动与实证闭环**：能删旧代码解决不加新层；修缺陷必先稳定复现再改，基于同一前提连修 2 次仍失败立即停手质疑前提本身；绝不把本可自测的验证推给人类。
- **改前先查文档**：改代码前先查 [`docs/architecture/架构与功能地图.md`](docs/architecture/架构与功能地图.md) 与 [`docs/conventions/canvas/DESIGN.md`](docs/conventions/canvas/DESIGN.md)。
- **画布 UI 组件与主题铁律**：改画布界面前先运行 `npx astryx component <Name> --zh --dense` / `npx astryx search <关键词> --json` / `npx astryx theme list --json` 核对组件原语与标准 Props，统一走 `MiYooProvider` + `canvasTheme`（禁 `.astryx-*` 覆盖已由 `check-code-rules.mjs` 硬控）。
- **MiYoo 专属多态 UI 收敛**：多处复用或带多态的 MiYoo 专属 UI 须抽为独立受控组件沉淀至 `packages/canvas/src/ui/`，统一状态枚举与语义 Token，严禁在不同入口各写一套视觉语言。
- **严守任务范围**：严格按任务单/Issue「本次要做」实施，严禁顺手新增未勾选的功能、UI、按钮、提示文案或跨模块绑定；遇新需求与旧概念/数据结构撞车须先停下请示；交付时单列超范围改动（无则注明无）。
- **表达与证据**：全程简明中文，严格区分**实测**、**推测**与**未验证项**。
- **隐私与现场保护**：严禁写入内网域名、账号、Cookie、Token 或私有载荷（本机绝对路径已由 `check-code-rules.mjs` 硬控）；不触碰仓库以外的业务项目。
- **依赖与协议**：Apache-2.0 协议；新增正式依赖须说明用途，非 MIT / Apache-2.0 先取得维护者同意。

## 2. 构建、测试与门禁（Node `>= 22.13.0`，推荐 Node 24）
- **一键验证**：`npm run verify`（串联 `build` + `npm test` + 轻量 `npm run lint`）。
- **日常 `lint` 与全量 `lint:full`**：日常 `npm run lint` 仅跑核心防事故门禁（增量规则、跨包桥接、品牌真源、官网同步、UI 边界、MCP 指南、Schema 类型、类型与 AST）；体量/复杂度/死代码/文档棘轮收口至 `npm run lint:full`（发版前跑）。
- **测试隔离**：测试须使用临时端口与独立 `MIYOO_HOME`，Node 子进程一律用 `process.execPath`（固定预览端口占用已由 `check-code-rules.mjs` 硬控）。
- **测试分工**：`npm test` 守底层逻辑（不写重型 E2E 套件）；**凡涉及页面/交互/服务改动，交卷前必须用 `orca browser` 或真实请求把本次新增/修改的主入口亲手跑通 1 遍（确认能打开、不卡死、0 控制台/接口报错），严禁把未跑通的基础逻辑甩给维护者亲测**。
- **发版门禁**：统一执行 `npm run release:publish -- <x.y.z>`（校验更新日志精简度并运行 `build`、`npm test`、`lint`、`check:conventions:dist`）。

## 3. 分支、提交与交付
- **本地直改与攒批同步**：唯一常驻主干 `main`（只读 `release` 仅由发版脚本更新）；日常迭代与小修直接在本地完成并合回 `main` 跑 `npm run runtime:sync` 刷新本机 `47631`（并行多任务才切本地短分支防撞文件）；攒批备份可直接快进 `git push origin main`，仅对外发版或外部协作评审开 PR；严禁强推（已由 `.githooks/pre-push` 与 `.claude/hooks/guard-git.sh` 硬控）。
- **更新日志**：遵循 [`docs/release/发版流程.md`](docs/release/发版流程.md)；须包含 `### 新增功能` 或 `### 优化与修复`、总条目 `≤ 8` 条、单条正文 `≤ 35` 字（发版门禁硬控）。
- **交付汇报**：编码 Worker 仅在受阻或最终交付时汇报（`≤ 15` 行），测试与构建输出只取尾部摘要。

## 4. 新增事项登记清单与按需文档
- 新增 `MIYOO_*` 环境变量 → 同步 `scripts/check-docs.mjs` 已登记清单与文档。
- 新增或修改 `schema/*.schema.json` → 确认构建产物与插件运行时清单同步。
- 升级 `lucide-react` → 同步 `packages/schema/src/layout/lucide-icon-names.mjs` 白名单。
- 公共能力、跨包依赖、错误处理与预览约定 → [`docs/conventions/engineering/code-conventions.md`](docs/conventions/engineering/code-conventions.md)
- 单测编写、防膨胀、分类命名与标签规范 → [`docs/conventions/engineering/testing.md`](docs/conventions/engineering/testing.md)
- 发版流程与变更日志细则 → [`docs/release/发版流程.md`](docs/release/发版流程.md)
