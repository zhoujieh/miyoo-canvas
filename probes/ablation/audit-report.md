# Issue #27 封存前审计、自动检查接线与盲测准备报告

基线提交：`a75b7a136bbd5f58ff8b8f8557a846404da2339a`（`main`）
任务分支：`issue-27-智能体指令审计`

> 说明：本阶段完成全仓盘点与差集对账、逐条单命题陈述拆解（273 条文档陈述 + 19 条代码内嵌引导）、自动检查补强与正反例实测、A/B/C 三组精确隔离与外置评分补回验证、独立无远端 orphan Git 仓库实际实例化验证、CLI `--help` 能力与遥测边界审计及外置 8 项探针基线运行；**未运行 9 次消融样本、未运行盲评、未删减任何现有文档，也未触碰 `#6`、`#9`、`#17`、`#28`、`47631/47632` 或 `main`**。文中结果严格区分 **实测** 与 **推测**。

---

## 1. 全仓盘点、143 vs 135+4 差集对账与去重总量（**实测**）

依据 [`inventory.json`](inventory.json) 对基线提交 `a75b7a13` 全部 **465** 个已跟踪文件筛选所有隐藏文件（`.gitattributes`、`.gitignore`）与全部 `.md` 文件，共 **145 个目标文件**（目录核查：`.cursor*`、`.claude*`、`.gemini*`、`.github*`、`SKILL.md` 与符号链接 `120000` 均为 **0**）。

### 1.1 143 份 Markdown 差集核对（彻底查清 `135 + 4 + 4 = 143`）

首阶段报告将 4 份子目录 `README.md` 混记于公共依赖范围，导致 `135 + 4` 少算 4 份。本次对 `git -c core.quotePath=false ls-tree -r a75b7a13` 逐路径核对并由 `verify-manifests.mjs` 断言校验，`143` 份 Markdown 精确拆解如下：

| 子集 | 数量 | 具体路径 | 处置 |
| --- | ---: | --- | --- |
| **根与 `docs/**` 文本** | **135** | 根 4 份（`AGENTS.md`、`CLAUDE.md`、`GEMINI.md`、`CHANGELOG.md`）+ `docs/**` 下 `131` 份 | A 组全保留；B 组仅保留最简 `AGENTS.md` + 4 份领域文档；C 组仅保留最简 `AGENTS.md` |
| **外置评分统一补回文档** | **4** | `README.md`（3,151 B）、`PROVENANCE.md`（26,975 B）、`packages/mcp/guide.md`（12,423 B）、`packages/mcp/dist/guide.md`（12,423 B） | **B/C 受试期间全部移除**；仅在样本结束后由外置评分副本从基线按 SHA-256 统一补回再执行全仓 `build` / `test` / `check:provenance` |
| **此前漏排除的子目录 `README.md`** | **4** | `examples/demo-acceptance/README.md`（9,518 B）、`examples/dense-v0/README.md`（802 B）、`packages/schema/README.md`（6,111 B）、`probes/site/README.md`（4,679 B） | **B/C 受试期间全部移除**（仅 A 组原文保留） |
| **Markdown 合计** | **143** | `135 + 4 + 4 = 143` | 另加 2 份隐藏 Git 配置 = 145 份盘点目标 |

### 1.2 全仓 145 份目标文件分类与去重总量

| 类别 | 文件数 | 唯一散列数 | 原始字节 | 去重字节 | 归类与排除依据 |
| --- | ---: | ---: | ---: | ---: | --- |
| 智能体指令 | 24 | 23 | 265,607 | 265,344 | 根目录规则、长期 `conventions/`、`plan/` 规格及 `packages/mcp/guide.md`；纳入单命题拆解 |
| 生成物 | 1 | 0 | 12,423 | 0 | `packages/mcp/dist/guide.md` ≡ `packages/mcp/guide.md`（`fd54e013...`），属构建拷贝 |
| 用户文档 | 7 | 7 | 28,137 | 28,137 | `README.md`、`CHANGELOG.md`、`docs/release/未发布变更.md`、4 份子目录 `README.md`；面向人类读者，排除出智能体指令拆解（`README.md` 仅外置评分时补回给单测读取） |
| 来源台账 | 1 | 1 | 26,975 | 26,975 | `PROVENANCE.md`；第三方借用登记台账（外置评分 `check:provenance` 读取） |
| 历史记录 | 110 | 110 | 1,180,249 | 1,180,249 | `docs/tasks/`（58 份，482,325 B）与 `docs/results/`（52 份，697,924 B）；冻结只读历史归档，排除出现行指令集 |
| 工程配置 | 2 | 2 | 189 | 189 | `.gitattributes`（23 B）、`.gitignore`（166 B）；仓库配置 |
| **合计** | **145** | **143** | **1,513,580** | **1,500,894** | 2 组精确字节重复对（`CLAUDE.md`≡`GEMINI.md`、`guide.md`≡`dist/guide.md`），去重省 **12,686 B** |

---

## 2. 单命题陈述拆解、如实校验归类与代码内嵌引导（**实测**）

补正首阶段将复合段落粗颗粒合并（如把 `S004` 整段归入「不可再简化的判断」、把 `S002`/`S003` 多要求并条）的问题，将全部 24 份「智能体指令」`.md` 拆解为 **273 条单命题陈述**，并将 `packages/mcp/server.mjs` 与 `orca-plugin.json` 中的全部代码内嵌提示另行拆解为 **19 条 `codeEmbeddedStatements`**，均写入 [`statements.json`](statements.json)。

### 2.1 陈述分类统计与零漏项校验

| 范围 | 陈述总数 | `重复代码或类型` | `机制可强制` | `不可再简化的判断` | 校验状态 |
| --- | ---: | ---: | ---: | ---: | --- |
| **24 份智能体指令 `.md`** | **273** | **23** | **166**（100% 具名 `checkRef` + `counterexampleRef`） | **84** | `verify-coverage.mjs` 退出码 `0`：覆盖 24/24 文件、1,758/1,758 非空行、`uncoveredNonEmptyLines = 0`、`sharedSpanStatements = 12` |
| **代码内嵌引导（`server.mjs` + `orca-plugin.json`）** | **19** | **0** | **16**（100% 具名 `checkRef` + `counterexampleRef`） | **3** | 100% 覆盖 `inventory.json` 登记的全部 19 个符号（16 个 MCP 符号 + 3 个插件元数据段） |

典型补正示例：
- **原 `S002`/`S003`/`S004` 复合段拆分**：拆出 `AGENTS.md` 中的只读历史隔离、分支命名与开发端口（不可简化判断）与可机械拦截的本机路径/命名检查（`check-repo-conventions.mjs`）、`docs/README.md` 阶段号与目录结构检查（`check-docs.mjs`）；`Worker 选型与推理等级`（64–75 行）拆为 3 条独立命题。
- **如实重归类不可机械检查项**：凡现有 `check-repo-conventions.mjs`、`check-docs.mjs`、`ui-boundary.mjs`、`icon-source.mjs`、`design-census.mjs` 或 `check-decoupled.mjs` 无法直接拦截的规则（如看板工作流优先级、任务书完成汇报口径、设计权衡等），一律改为 **`不可再简化的判断`**；每条保留在 `机制可强制` 的 166 + 16 条均已核实对应检查函数/行号及反例脚本。
- **代码内嵌提示**：覆盖 `packages/mcp/server.mjs` 的 `SERVER_INSTRUCTIONS`、11 个 `tool:miyoo_*` 描述、`prompt:init` / `prompt:add` 与 `renderPrompt:init` / `renderPrompt:add`，以及 `orca-plugin.json` 描述、命令与状态栏项，确认全部工具名、Prompt 名、命令 ID 与版本号已由 `check-repo-conventions.mjs` 强制校验。

---

## 3. 自动检查接线、正反例实测与基线异常（**实测**）

### 3.1 检查补强与脚本矩阵

1. **组件与第三方库边界**（[`packages/canvas/audit/ui-boundary.mjs`](../../packages/canvas/audit/ui-boundary.mjs) + [`packages/canvas/test/ui-boundary.test.mjs`](../../packages/canvas/test/ui-boundary.test.mjs)）：补齐 `@xyflow/react`、`@dnd-kit/*`、`perfect-cursors` 白名单与副作用 `import '...'` 检出，并约束硬编码色值/圆角字面量。
2. **仓库代码与包命名检查**（[`scripts/check-repo-conventions.mjs`](../../scripts/check-repo-conventions.mjs) + [`scripts/check-repo-conventions.test.mjs`](../../scripts/check-repo-conventions.test.mjs)）：
   - 补正首阶段两处漏检：`apiRoutePattern` 严格禁止 `/api/...` 段内大写字母（`/^\/api\/[a-z][a-z0-9-]*(?:\/[a-z0-9-]+)*\/?$/`）；`orca-plugin.json` `contributes.commands` 仅限 `miyoo.<area>.<action>` 且禁止 `.probe.`；`statusBarItems` 必须 `kebab-case`；禁止代码文件内出现本机用户目录或临时路径前缀；`mkdtemp` 临时前缀强制 `miyoo-`；兼容无 `docs/` 的 B/C 受试环境。
3. **文档治理检查**（[`scripts/check-docs.mjs`](../../scripts/check-docs.mjs) + [`scripts/check-docs.test.mjs`](../../scripts/check-docs.test.mjs)）：校对 `CLAUDE.md` ≡ `GEMINI.md` 与 `@AGENTS.md` 首行指针、`docs/` 白名单、字/行预算、`DESIGN.md` `@规格/*.md` 索引、`tokens.css` 变量同步及活动文档相对断链。

### 3.2 正反例验收与全仓校验结果

| 验证脚本 / 命令 | 实测结果 | 关键覆盖内容 |
| --- | :---: | --- |
| `node probes/ablation/verify-coverage.mjs` | 退出码 `0` | 24/24 文件、1,758/1,758 非空行、273 + 19 条全检通过 |
| `node probes/ablation/verify-checks.mjs` | 退出码 `0` | 5 类检查脚本真反例均 `exit 1`（含大写 `/api/badRoute`、`orca-plugin.json` 违规命令、代码本机路径、`DESIGN.md` `@` 断链、合成词表截获）且修正例全 `exit 0` |
| `node probes/ablation/verify-manifests.mjs --verify-builds` | 退出码 `0` | 三组 327 份公共代码 SHA-256 & 模式 100% 一致；受试期 `6×3` 检查全 `0`；外置补入 4 文档后 `3×4` 检查全 `0` |
| `npm run lint && npm test && npm run build && npm run check:provenance` | 退出码 `0` | 全仓 lint、测试、构建与来源台账核查在最终修改后实测全通过（详见 #27 回复实测段） |

### 3.3 实测记录的基线文档/代码事实差异（不改基线原文，如实登记）

1. `DESIGN.md:86` front-matter 写 `motion.base.duration: 160ms`，同文件 `:411` 与 `tokens.css` 为 `180ms`；`DESIGN.md:96` 写 `panel-header.height: 40px`，`tokens.css` 定义 `--panel-header-height: 48px`。
2. `组件库与设计规范索引.md:45` 记 `@xyflow/react` 允许位于 `flow/flow-links.jsx`，代码实际位于 `flow/link-anchors.jsx` 与 `flow/flow-adapter.jsx`。
3. `packages/canvas/src/` 下仍有原生 `<button>` 使用（运行时由 `design-census.mjs` 约束），`probes/s1c/real-server.mjs` 有 8 个探针用 `MIYOO_*` 变量未列入 `命名规范.md` §8。
4. `npm run check:decoupled` 在无 `docs/local/decouple-words.txt` 的干净树中预期退出码 `1`。

---

## 4. 三组严格隔离验证、独立实验仓库实例化与外置探针基线（**实测**）

### 4.1 A / B / C 三组精确隔离与外置补入双阶段验证

`verify-manifests.mjs --verify-builds` 在隔离临时副本中对三组均完成了路径集合、权限模式、SHA-256、零泄漏特征与双阶段构建测试校验：

| 组别 | 总文件 | 公共代码+检查 | 可见 `.md`（散列） | 可见 `.md` 字节（去重） | 受试期 6 项检查（无 4 文档） | 外置补回 4 文档后 4 项全量检查 |
| --- | ---: | ---: | ---: | ---: | :---: | :---: |
| **A** | **470** | 327 | 143（141） | 1,513,391（1,500,705） | 全退出码 `0` | 全退出码 `0` |
| **B** | **332** | 327 | 5（5） | 66,622（66,622） | 全退出码 `0` | 全退出码 `0` |
| **C** | **328** | 327 | 1（1） | 1,252（1,252） | 全退出码 `0` | 全退出码 `0` |

### 4.2 独立实验仓库一键生成与实际实例化验证

运行 `node probes/ablation/prepare-ablation-repo.mjs` 实际生成了独立隔离实验仓库与印记文件：

- **实例化随机目录**：`/tmp/.../exp-miyoo-UZavJq`（独立于原工作区）
- **盲法印记文件**：`.artifacts/ablation-seal-2026-12-12T05-22-40-231Z-40920a28.json`（受 `.gitignore` 忽略，已核对不进入 Git 跟踪）
- **孤立 orphan 提交校验**：
  - `snapshot-1`（`845ec355e6903cf77549151a11dfced9e9583430`）：`orphanParents = 0`，`totalFiles = 470`（327 公共 + 143 `.md`）
  - `snapshot-2`（`9abab372c62a22d743fe30926f28ff98d0d664ec`）：`orphanParents = 0`，`totalFiles = 332`（327 公共 + 5 `.md`）
  - `snapshot-3`（`3091c93f77d2f035cd3e7a5ed657cfe0664a9eab`）：`orphanParents = 0`，`totalFiles = 328`（327 公共 + 1 `.md`）
- **隔离与零泄漏断言**：`zeroRemotes = true`、无 tag、无 reflog、真实拷贝 `node_modules`（6 处 `.bin` 与 `@miyoo/*` 内部相对链接全部留在独立仓库内，`zeroWorktreeSymlinks = true`）、`zeroLeakChecksPassed = true`。

### 4.3 CLI 能力实测与外置 8 项探针基线运行

- **CLI 能力审计**：已完成本机 `codex`、`claude`、`agy`、`orca` 与 `gemini`（不存在）核查，详见 [`ablation-protocol.md` §3.2](ablation-protocol.md#32-本机各宿主-cli-实测能力矩阵与已确认阻塞项实测)。关键结论：C/B 组仅提供 `AGENTS.md` 时，`codex exec --ignore-user-config --ignore-rules` 原生适配；`claude --bare` 会跳过自动发现且不认裸 `AGENTS.md`（并禁 OAuth），需显式挂载注入参数或 API Key；`agy` 缺 `--bare`/全局配置隔离参数。
- **外置 8 项探针基线结果**：详见本次最终运行结果（基线 `a75b7a13` + C 组独立孤立副本还原评分实测均见最终验收数据，基线仅第 ① 项与第 ⑧ 项通过，得 **`2 / 8`**，②–⑦ 全为 `0`）。

---

## 5. 交付索引

- 清单与对账配置：[`probes/ablation/manifests.json`](manifests.json)
- 盘点台账：[`probes/ablation/inventory.json`](inventory.json)
- 单命题陈述与代码内嵌引导：[`probes/ablation/statements.json`](statements.json)
- 校验脚本：[`probes/ablation/verify-coverage.mjs`](verify-coverage.mjs)、[`probes/ablation/verify-checks.mjs`](verify-checks.mjs)、[`probes/ablation/verify-manifests.mjs`](verify-manifests.mjs)
- 独立仓库生成脚本：[`probes/ablation/prepare-ablation-repo.mjs`](prepare-ablation-repo.mjs)
- 外置探针与夹具：[`probes/ablation/probe.mjs`](probe.mjs)、[`probes/ablation/fixture.html`](fixture.html)
- 执行规程：[`probes/ablation/ablation-protocol.md`](ablation-protocol.md)
