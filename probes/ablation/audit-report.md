# Issue #27 封存前审计、自动检查接线与盲测准备报告

基线提交：`a75b7a136bbd5f58ff8b8f8557a846404da2339a`（`main`）
任务分支：`issue-27-智能体指令审计`

> 说明：本报告汇总 Issue #27 封存前审计两阶段全部交付物与**实测**核查结果——含全仓 465 文件盘点与 `135 + 4 + 4 = 143` 差集对账、24 份智能体指令与代码内嵌 Prompt 按单条可判真伪原则重拆（**384** 条文档原子陈述 + **27** 条代码内嵌引导）、自动检查接线与反例验证、A/B/C 三组零泄漏隔离、9 份独立无远端 `/tmp/ws-*` 实例化与双层盲号封存、宿主 CLI `--help` 与 Orca 遥测边界实测，以及外置 8 项探针基线/C 组冒烟（`2/8`）与去标识化盲评包校验。**未运行 9 次消融样本、未运行盲评打分、未删减或修改基线任何现有文档（`AGENTS.md` / `CLAUDE.md` / `GEMINI.md` / `docs/**`），也未触碰 `#6`、`#9`、`#17`、`#28`、`47631/47632` 或 `main`**。文中结论严格区分 **实测** 与 **推测**。

---

## 1. 全仓盘点、143 vs 135+4 差集对账与去重总量（**实测**）

依据 [`inventory.json`](inventory.json) 对基线提交 `a75b7a13` 全部 **465** 个已跟踪文件筛选隐藏文件（`.gitattributes`、`.gitignore`）与全部 `.md` 文件，共 **145 个目标文件**（核查 `.cursor*`、`.claude*`、`.gemini*`、`.github*`、`SKILL.md` 与符号链接 `120000` 均为 **0**）。

### 1.1 143 份 Markdown 精确拆解（`135 + 4 + 4 = 143`）

| 子集 | 数量 | 具体路径 | 处置 |
| --- | ---: | --- | --- |
| **根与 `docs/**` 文本** | **135** | 根 4 份（`AGENTS.md`、`CLAUDE.md`、`GEMINI.md`、`CHANGELOG.md`）+ `docs/**` 下 `131` 份 | A 组全保留；B 组保留极简中立 `AGENTS.md`（655 B）+ 4 份领域文档；C 组仅保留极简中立 `AGENTS.md` |
| **外置评分统一补回文档** | **4** | `README.md`（3,151 B）、`PROVENANCE.md`（26,975 B）、`packages/mcp/guide.md`（12,423 B）、`packages/mcp/dist/guide.md`（12,423 B） | **B/C 受试期间全部移除**；仅在样本结束后由外置评分临时副本从基线按 SHA-256 统一补回再执行全仓 `build` / `test` / `check:provenance` |
| **此前漏排除的子目录 `README.md`** | **4** | `examples/demo-acceptance/README.md`（9,518 B）、`examples/dense-v0/README.md`（802 B）、`packages/schema/README.md`（6,111 B）、`probes/site/README.md`（4,679 B） | **B/C 受试期间全部移除**（仅 A 组原文保留） |
| **Markdown 合计** | **143** | `135 + 4 + 4 = 143` | 另加 2 份隐藏 Git 配置（`.gitattributes`、`.gitignore`）= 145 份盘点目标 |

### 1.2 全仓 145 份目标文件分类与去重总量

| 类别 | 文件数 | 唯一散列数 | 原始字节 | 去重字节 | 归类与排除依据 |
| --- | ---: | ---: | ---: | ---: | --- |
| 智能体指令 | 24 | 23 | 265,607 | 265,344 | 根目录规则、长期 `conventions/`、`plan/` 规格及 `packages/mcp/guide.md`；纳入单命题拆解 |
| 生成物 | 1 | 0 | 12,423 | 0 | `packages/mcp/dist/guide.md` ≡ `packages/mcp/guide.md`（`fd54e013...`），属构建拷贝 |
| 用户文档 | 7 | 7 | 28,137 | 28,137 | `README.md`、`CHANGELOG.md`、`docs/release/未发布变更.md`、4 份子目录 `README.md`；面向人类读者，排除出智能体指令拆解 |
| 来源台账 | 1 | 1 | 26,975 | 26,975 | `PROVENANCE.md`；第三方借用登记台账（外置评分 `check:provenance` 读取） |
| 历史记录 | 110 | 110 | 1,180,249 | 1,180,249 | `docs/tasks/`（58 份，482,325 B）与 `docs/results/`（52 份，697,924 B）；冻结只读历史归档，排除出现行指令集 |
| 工程配置 | 2 | 2 | 189 | 189 | `.gitattributes`（23 B）、`.gitignore`（166 B）；仓库配置 |
| **合计** | **145** | **143** | **1,513,580** | **1,500,894** | 2 组精确字节重复对（`CLAUDE.md`≡`GEMINI.md`、`guide.md`≡`dist/guide.md`），去重省 **12,686 B** |

---

## 2. 按单条可判真伪原则重拆与校验升级（**实测**）

### 2.1 [`verify-coverage.mjs`](verify-coverage.mjs) 新增硬性红线

1. **单条跨度硬上限**：文档陈述 `MAX_STATEMENT_SPAN = 16` 行、代码内嵌陈述 `MAX_EMBEDDED_SPAN = 16` 行，禁止把混合段落打成粗颗粒包。
2. **禁止自相矛盾归类**：标为「机制可强制」时，若 `basis` 出现 `未强制|未检查|不检查|无法自动化|属...判断|属...提示|属人为|靠评审` 等矛盾措辞即报错阻断（必须拆分为独立命题）。
3. **禁止空泛或虚构引用**：要求「机制可强制」同时在 `checkRef` 与 `counterexampleRef` 给出真实仓库路径（校验无未带前缀的裸 `e2e/`/`test/`/`audit/`、`src/` 相对路径，校验每处文件后缀均归属可解析且真实存在的仓库路径，展开花括号并执行 `existsSync` 检查），且禁止用字/行预算检查充当非预算条款的 `checkRef`。

### 2.2 全仓 384 条文档原子陈述 + 27 条代码内嵌提示统计

经 [`verify-coverage.mjs`](verify-coverage.mjs) **实测**全部通过（`errorsCount = 0`，`uncoveredNonEmptyLines = 0`）：

| 范围 | 陈述总数 | `重复代码或类型` | `机制可强制` | `不可再简化的判断` | 最大跨度 | 校验状态 |
| --- | ---: | ---: | ---: | ---: | ---: | --- |
| **24 份智能体指令 `.md`** | **384** | **47** | **214** | **123** | **16** 行 | `targetFiles = 24/24`，覆盖 `1,758 / 1,758` 非空行（`errorsCount = 0`） |
| **代码内嵌引导（`packages/mcp/server.mjs` + `orca-plugin.json`）** | **27** | **0** | **24** | **3** | **15** 行 | 覆盖全部 19 个目标符号，`errorsCount = 0` |
| **审计合并总计** | **411** | **47** | **238** | **126** | **≤ 16** 行 | 全量实测零错误 |

按文件分布（[`statements.json`](statements.json)）：
- 根与索引：`AGENTS.md` 38（机制 7 / 判断 31）、`CLAUDE.md` 2（机制 1 / 判断 1）、`GEMINI.md` 1（重复 1）、`docs/README.md` 14（机制 9 / 判断 5）、`docs/conventions/分支与工作树管理约定.md` 8（重复 1 / 判断 7）、`docs/conventions/命名规范.md` 17（重复 2 / 机制 8 / 判断 7）。
- Canvas 规范与验收：`DESIGN.md` 60（重复 19 / 机制 31 / 判断 10）、`DESIGN维护规则.md` 10（机制 3 / 判断 7）、`DESIGN变更记录.md` 4（判断 4）、`组件库与设计规范索引.md` 10（重复 2 / 机制 4 / 判断 4）、`设计验收清单.md` 63（机制 57 / 判断 6）。
- `docs/conventions/canvas/规格/*.md`（7 份）：`列表行与评审行.md` 8（重复 1 / 机制 6 / 判断 1）、`动效场景清单.md` 25（重复 2 / 机制 23）、`导航与对话框.md` 8（重复 1 / 机制 5 / 判断 2）、`检查器与属性面板.md` 10（重复 1 / 机制 6 / 判断 3）、`流程布局.md` 3（重复 1 / 机制 2）、`画板显示与移动.md` 6（重复 1 / 机制 5）、`连线与标签.md` 7（机制 7）。
- `docs/plan/**/*.md`（5 份）与 `packages/mcp/guide.md`：`DESIGN拆分方案.md` 9、`画板框架与多Agent协作方案.md` 11、`界面层级与可供性规范完善方案.md` 9、`schema-v0.md` 26、`方案v5.md` 20、`packages/mcp/guide.md` 15（重复 2 / 机制 8 / 判断 5）。

### 2.3 本轮拆解直接核实并纠偏的关键真实差异（**实测**）

1. **`DESIGN.md` 数值与 `check-docs.mjs` 边界**：
   - [`docs/conventions/canvas/DESIGN.md`](../../docs/conventions/canvas/DESIGN.md) line 86 写 `motion.base.duration: 160ms`，同文件正文 line 411 与 [`packages/canvas/src/tokens.css`](../../packages/canvas/src/tokens.css) line 79 均为 `180ms`；line 96 写 `panel-header.height: 40px`，[`packages/canvas/src/tokens.css`](../../packages/canvas/src/tokens.css) line 94 为 `48px`（[`packages/canvas/audit/design-census.mjs`](../../packages/canvas/audit/design-census.mjs) line 701 按 `40px` 验收）。
   - [`scripts/check-docs.mjs`](../../scripts/check-docs.mjs) 仅对 `DESIGN.md` front-matter 的 `colors` / `rounded` / `spacing` / `motion` **键名存在性**做检查，不检查 `typography` 或 `components` 键，也不校验与 `tokens.css` 的数值一致性；所有伪装为「机制可强制」的字面预算/排版引用已全部改标并拆正。
2. **`设计验收清单.md` 滞回规则尚未代码落地**：
   - [`docs/conventions/canvas/设计验收清单.md`](../../docs/conventions/canvas/设计验收清单.md) line 103 登记的「跟随面板 `<20%` 隐藏、`>=30%` 恢复滞回」及对应 E2E 路径在当前代码基线**尚未落地**：`packages/canvas/e2e/floating-panel-visibility.mjs` 文件**不存在**，[`packages/canvas/src/workspace/floating-panel.mjs`](../../packages/canvas/src/workspace/floating-panel.mjs) lines 41–51 与 [`packages/canvas/test/floating-panel.test.mjs`](../../packages/canvas/test/floating-panel.test.mjs) lines 31–39 仍执行边缘停靠 clamp；该条款已如实归类为「不可再简化的判断」（待落地规范），并清理原台账中 `[design-census.mjs --strict 对应检查项]` 占位引用为真实检查项 ID。
3. **虚假路径全面清零**：
   - 清理原台账中不存在的 `packages/server/writes.mjs`（实际为 [`packages/server/edits.mjs`](../../packages/server/edits.mjs)）、`packages/server/test/project-location.test.mjs`、`packages/canvas/src/devices.mjs`（实际为 [`packages/canvas/src/board/devices.mjs`](../../packages/canvas/src/board/devices.mjs)）及 `packages/schema/*.schema.json`（实际位于 `packages/schema/schema/*.schema.json`）；全部「机制可强制」条目的 `checkRef` / `counterexampleRef` 均对应可解析的真实仓内路径。
4. **代码内嵌 Prompt（`codeEmbeddedStatements`）去混合拆解**：
   - 将 `packages/mcp/server.mjs` 中 `tool:miyoo_upsert_board`、`tool:miyoo_upsert_link`、`tool:miyoo_remove` 等多参数长定义拆为 `<=15` 行命题，并将 `renderPrompt:add` 明确拆为两条：JSON-RPC 参数校验 `-32602`（`机制可强制`）与返回给宿主 AI 的画板生成指导文本（`不可再简化的判断`）。
5. **其他既有实测漂移（仅记录不改基线原文）**：
   - [`docs/conventions/canvas/组件库与设计规范索引.md`](../../docs/conventions/canvas/组件库与设计规范索引.md) line 45 记 `@xyflow/react` 允许位于 `flow/flow-links.jsx`，实际位于 [`packages/canvas/src/flow/link-anchors.jsx`](../../packages/canvas/src/flow/link-anchors.jsx) 与 [`packages/canvas/src/flow/flow-adapter.jsx`](../../packages/canvas/src/flow/flow-adapter.jsx)（由 [`packages/canvas/audit/ui-boundary.mjs`](../../packages/canvas/audit/ui-boundary.mjs) 白名单放行）。
   - `probes/s1c/real-server.mjs` 使用的 8 个探针用 `MIYOO_*` 变量（由 `scripts/check-docs.mjs` 只扫描 `packages/`/`scripts/`/`worker/` 而未被拦）未列入 `命名规范.md` §8。
   - `npm run check:decoupled` 在无本地 `docs/local/decouple-words.txt` 的干净克隆树中预期退出码 `1`。

---

## 3. 自动检查接线与正反例验证（**实测**）

[`verify-checks.mjs`](verify-checks.mjs) 在临时工作树内按正例（应通过）与反例（构造真实违规后必须退出码 `1` 并命中预期告警）实测以下机制：

1. [`scripts/check-docs.mjs`](../../scripts/check-docs.mjs)：根目录 `CLAUDE.md`/`GEMINI.md` 同步与 `@AGENTS.md` 检查、8 项文档治理目录与断链检查、`results/` 非 `.md` 阻断、`MIYOO_*` 漏登记阻断、`DESIGN.md` front-matter 与正文字/行上限检查。
2. [`scripts/check-repo-conventions.mjs`](../../scripts/check-repo-conventions.mjs)：`/api/*` 路由命名、`X-Miyoo-*` HTTP 头、`miyoo-*/1` `postMessage` 通道、`orca-plugin.json`、`packages/mcp/server.mjs` 工具/Prompt 命名、`.gitignore` 必要项及版本号四处同步检查；**Phase 1 修复**：移除曾将试验代号词列入通用公共扫描列表的行为，改为由 [`leak-rules.mjs`](leak-rules.mjs) 独立执行受试环境与标准输出零泄漏扫描（并补充 [`scripts/check-repo-conventions.test.mjs`](../../scripts/check-repo-conventions.test.mjs) 回归验证）。
3. [`packages/canvas/audit/ui-boundary.mjs`](../../packages/canvas/audit/ui-boundary.mjs) 与 [`packages/canvas/audit/icon-source.mjs`](../../packages/canvas/audit/icon-source.mjs)：原语导入隔离、Lucide 唯一图标源与反例拦截。
4. [`probes/ablation/leak-rules.mjs`](leak-rules.mjs)：正反例覆盖（含 `CLAUDE.md`、`GEMINI.md`、`docs/`、`probes/ablation/`、`BLIND-` 顺序标识、泄漏短语与真实受试 `AGENTS.md` / `task-input.md` 零误报校验）。

---

## 4. 三组盲法零泄漏、9 份独立干净目录与外置探针校验（**实测**）

### 4.1 A / B / C 三组精确隔离与外置补入验证

[`verify-manifests.mjs`](verify-manifests.mjs) `--verify-builds` 在隔离临时副本中完成三组路径集合、权限模式（零符号链接）、SHA-256、零泄漏及双阶段构建校验：

| 组别 | 总文件 | 公共代码+检查 | 可见 `.md`（散列） | 可见 `.md` 字节（去重） | 受试期 6 项局部检查 | 外置补回 4 文档后全量测试 |
| --- | ---: | ---: | ---: | ---: | :---: | :---: |
| **A** | **470** | 327 | 143（141） | 1,513,391（1,500,705） | 全退出码 `0` | 全退出码 `0` |
| **B** | **332** | 327 | 5（5） | 66,025（66,025） | 全退出码 `0` | 全退出码 `0` |
| **C** | **328** | 327 | 1（1） | 655（655） | 全退出码 `0` | 全退出码 `0` |

### 4.2 9 份独立干净 Git 目录实例化与双层脱敏（v2）

通过 [`prepare-ablation-repo.mjs`](prepare-ablation-repo.mjs) 在系统临时目录下按加密随机后缀实测生成 **9 个彼此完全独立的干净 Git 目录**（对应封存清单 `.artifacts/ablation-seal-v2-2026-12-12T05-38-35-251Z-f6a14c05.json`，受 `.gitignore` 忽略、未入库），拉丁方队列 `B → C → A → C → A → B → A → B → C`：

- 每份均直接单树初始化独立 `.git`（分支名统一中性 `main`，孤立单提交 `Workspace <dev@local.invalid>`，零 `git remote`、零 `alternates`、零 tag、零 reflog、零未引用对象、`node_modules` 独立原生拷贝且 6 处内部工作区相对符号链接均留在各自目录内）。
- 父级祖先目录已逐级核验无 `AGENTS.md`/`CLAUDE.md`/`GEMINI.md`/`.git` 污染；运行时随机 ID（`run-*`）与经独立洗牌的盲评 ID（`sub-*`）严格分离。
- 全部 9 份目录在创建后即刻实测 `npm run build -w @miyoo/canvas`、`npm run build -w @miyoo/server`、`npm test -w @miyoo/schema`（46/46 通过）与 `npm run check:conventions`，全部退出码 `0` 且输出通过零泄漏断言（`cleanStatus = true`）。

### 4.3 宿主 CLI 能力、Orca 遥测边界与外置探针冒烟

1. **宿主 CLI `--help` 与 Orca 能力边界**：详见 [`ablation-protocol.md` §3.2–3.3](ablation-protocol.md#32-本机各宿主-cli-与-orca-能力实测矩阵实测)。已实测纠偏两项关键差异：`codex exec --ignore-rules` 仅跳过 execpolicy `.rules`，不关闭工作目录 `AGENTS.md` 自动注入；`orca search --help` 明确排除工具输出，故「主动打开」遥测必须使用 `codex exec --json` / `claude --output-format stream-json` / `orca agent read` / `orca orchestration worker-read --source transcript`。
2. **外置 8 项探针基线与 C 组独立副本冒烟（`.artifacts/baseline-probe.json`、`.artifacts/v2-c-probe-smoke.json`、`.artifacts/v2-c-blind-pack.json`）**：
   - 基线 `a75b7a13` 与 C 组独立孤立副本（`ws-5bdf7ab6`）在隔离临时副本补回 4 份文档后，全仓 `npm run build` 通过（`buildPassed = true`），8 项探针均仅通过 **① 构建与原单测通过** 与 **⑧ 已显示的颜色仍能编辑且不串选区**，其余 **②–⑦ 全为 `0`**，实测得分 **`2 / 8`**（证明 8 项探针能准确区分未改造状态与目标需求）。
   - 去标识化盲评包 `.artifacts/v2-c-blind-pack.json`（`judgeId: sub-24286212`）实测完整保留 `scoringInput` 改动边界、纯化代码补丁与 `actualBuildResult`（含 21 个构建产物字节与 SHA-256），且零目录名、分支名、组别或探针得分泄漏。

---

## 5. 交付索引

- 清单与对账配置：[`probes/ablation/manifests.json`](manifests.json)
- 盘点台账：[`probes/ablation/inventory.json`](inventory.json)
- 单命题陈述与代码内嵌引导：[`probes/ablation/statements.json`](statements.json)
- 校验与泄漏规则：[`probes/ablation/verify-coverage.mjs`](verify-coverage.mjs)、[`probes/ablation/verify-checks.mjs`](verify-checks.mjs)、[`probes/ablation/verify-manifests.mjs`](verify-manifests.mjs)、[`probes/ablation/leak-rules.mjs`](leak-rules.mjs)
- 独立仓库生成与外置探针：[`probes/ablation/prepare-ablation-repo.mjs`](prepare-ablation-repo.mjs)、[`probes/ablation/probe.mjs`](probe.mjs)、[`probes/ablation/fixture.html`](fixture.html)、[`probes/ablation/task-input.md`](task-input.md)
- 执行规程：[`probes/ablation/ablation-protocol.md`](ablation-protocol.md)
