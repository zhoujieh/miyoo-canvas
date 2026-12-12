# Issue #27 首阶段审计、自动检查接线与盲测准备报告

基线提交：`a75b7a136bbd5f58ff8b8f8557a846404da2339a`（`main`）
任务分支：`issue-27-智能体指令审计`

> 说明：首阶段仅完成全仓盘点、逐条陈述拆解、自动检查接线、正反例实测验证、外置 8 项探针基线运行与三组精确清单/规程交付；**未运行 9 次消融样本、未评分、未删减任何现有文档，也未触碰 `#6`、`#9`、`#17` 或 `main`**。所有结论按 **实测** / **推测** 区分。

---

## 1. 全仓文件盘点与排除依据（**实测**）

依据 [`inventory.json`](inventory.json) 对基线提交 `a75b7a13` 全量 465 个已跟踪文件筛选所有隐藏文件（含 `.gitattributes`、`.gitignore`）与全部 `.md` 文件，共 **145 个目标文件**（目录核查：`.cursor*`、`.claude*`、`.gemini*`、`.github*`、`SKILL.md` 与符号链接均为 **0**）。

### 1.1 分类汇总与去重总量

| 类别 | 文件数 | 唯一散列数 | 原始字节 | 去重字节 | 归类与排除依据 |
| --- | ---: | ---: | ---: | ---: | --- |
| 智能体指令 | 24 | 23 | 265,607 | 265,344 | 根目录协作规则、长期 `conventions/`、`plan/` 规格及 `packages/mcp/guide.md`；纳入逐条陈述拆解 |
| 生成物 | 1 | 0 | 12,423 | 0 | `packages/mcp/dist/guide.md` 与 `packages/mcp/guide.md` SHA-256 完全相同，属构建拷贝 |
| 用户文档 | 7 | 7 | 28,137 | 28,137 | `README.md`、`CHANGELOG.md`、`docs/release/未发布变更.md`、`用户手册.md`、`快速上手.md`、`S1a/S1c/S1d结果.md`；面向人类用户或基线选型记录，排除出指令语义拆解（其中 `README.md` 因单测读取列为共用依赖） |
| 来源台账 | 1 | 1 | 26,975 | 26,975 | `PROVENANCE.md`；第三方借用/原样度登记台账（`check:provenance` 与 `check:decoupled` 读取） |
| 历史记录 | 110 | 110 | 1,180,249 | 1,180,249 | `docs/tasks/`（58 份，482,325 B）与 `docs/results/`（52 份，697,924 B）；按 `AGENTS.md` / `docs/README.md` 已冻结为只读历史归档，排除出现行指令集 |
| 工程配置 | 2 | 2 | 189 | 189 | `.gitattributes`（23 B）、`.gitignore`（166 B）；仓库配置，非智能体文本 |
| **合计** | **145** | **143** | **1,513,580** | **1,500,894** | **2 组完全重复对**，去重节省 **12,686 B** |

### 1.2 重复文件与内嵌代码提示

- **精确字节重复对（2 组）**：
  1. `CLAUDE.md`（263 B）≡ `GEMINI.md`（263 B），SHA-256 `5580654a55472d8f8b0e8fc535b26907487103ba328759f7eeef4d4fc7dee9dd`。
  2. `packages/mcp/guide.md`（12,423 B）≡ `packages/mcp/dist/guide.md`（12,423 B），SHA-256 `fd54e013b659690e3685030442c4a293bc58b8a90d57e11cd59e52eccf9b2dd6`。
- **代码内嵌 MCP 引导符号**（已记录于 `inventory.json`，属代码资产非 `.md`）：`packages/mcp/server.mjs` 内 `SERVER_INSTRUCTIONS`、`prompts/get:init`、`prompts/get:add`、`tool:miyoo_guide`。

---

## 2. 逐条陈述拆解与零漏项校验（**实测**）

所有 24 份「智能体指令」文件已完整拆解为 **118 条独立陈述**（[`statements.json`](statements.json)），每条均标注原文路径、`[startLine, endLine]`、陈述摘要、三类分类、代码/类型/检查与反例或判断依据、建议处置：

| 陈述类别 | 条数 | 占比 | 核心说明 |
| --- | ---: | ---: | --- |
| `重复代码或类型` | 37 | 31.4% | 与 `tokens.css`、JSON Schema、`ui/` 原语、`flowLayout`、SSOT 文档或自身重复对完全重叠 |
| `机制可强制` | 34 | 28.8% | 已由 `ui-boundary.mjs`、`icon-source.mjs`、`design-census.mjs`、`check-repo-conventions.mjs`、`check-docs.mjs`、`check-decoupled.mjs` 等接管 |
| `不可再简化的判断` | 47 | 39.8% | 角色分工、风险/额度治理、隔离底线、审美与信息层级判断等无法纯机械表达的规则 |

- **零漏项校验**：`node probes/ablation/verify-coverage.mjs`（**实测**，退出码 `0`）：覆盖 `24 / 24` 份目标文件，覆盖全部 `1,758 / 1,758` 个非空行，`uncoveredNonEmptyLines = 0`，`overlapCount = 0`，`errorsCount = 0`。

---

## 3. 自动检查接线、正反例命令与基线异常

### 3.1 本分支新增与增强检查（零新依赖，纯 Node 内置模块）

1. **增强组件与第三方库边界检查**（[`packages/canvas/audit/ui-boundary.mjs`](../../packages/canvas/audit/ui-boundary.mjs) + [`packages/canvas/test/ui-boundary.test.mjs`](../../packages/canvas/test/ui-boundary.test.mjs)）：
   - 在已有 `@astryxdesign/*` 检查基础上，补齐 `@xyflow/react`（仅限 `flow/flow-adapter.jsx`、`flow/link-anchors.jsx`）、`@dnd-kit/*`（仅限 `workspace/scene-nav.jsx`）和 `perfect-cursors`（仅限 `agents/agent-cursors.jsx`）白名单隔离；修复纯副作用导入 `import '...'` 漏检。
2. **新增仓库代码与包命名规范检查**（[`scripts/check-repo-conventions.mjs`](../../scripts/check-repo-conventions.mjs) + [`scripts/check-repo-conventions.test.mjs`](../../scripts/check-repo-conventions.test.mjs)）：
   - 校验 `@miyoo/<模块>` 包名、`type: "module"`、`engines.node`、`orca-plugin.json`（ID、禁用 `.probe.`、状态栏 kebab-case、MCP 名）、源码小写 `kebab-case`、HTTP `X-Miyoo-*` 头与 `postMessage` 通道、禁止本机用户目录/临时路径泄漏及 `--check-dist` 构建产物一致。兼容盲法消融 C 组（无 `docs/` 目录仍通过）。
3. **新增文档治理与 Token/指针同步检查**（[`scripts/check-docs.mjs`](../../scripts/check-docs.mjs) + [`scripts/check-docs.test.mjs`](../../scripts/check-docs.test.mjs)）：
   - 校验 `CLAUDE.md` ≡ `GEMINI.md` 且以 `@AGENTS.md` 开头、`docs/` 二维目录白名单、`docs/results/` 禁止二进制文件、`docs/tasks/` 阶段号唯一、`DESIGN.md`（≤ 24,000 字符、正文 ≤ 320 行、有效 `@规格/*.md` 引用）与 `规格/*.md`（≤ 8,000 字符）预算、`tokens.css` 变量同步、活动文档相对断链及 `MIYOO_*` 环境变量登记。
4. **Lint / Test 接线**（[`package.json`](../../package.json)）：
   - `npm test` 保持 A/B/C 三组完全一致（workspace 测试 + `check-repo-conventions.mjs` + `check-repo-conventions.test.mjs`）；
   - `npm run check:conventions`、`npm run check:docs`、`npm run test:docs`、`npm run lint` 已接入脚本入口。

### 3.2 正反例验收与全量命令结果（**实测**）

复现正反例工具：`node probes/ablation/verify-checks.mjs`（在临时隔离目录构建各违规反例及修正样例后实测）：

| 检查入口 | 违规反例（退出码） | 修正后通过（退出码） | 实际拦截内容 |
| --- | --- | --- | --- |
| `packages/canvas/audit/ui-boundary.mjs` | 退出码 `1` | 退出码 `0` | 业务目录直引 `@xyflow/react`、`border-radius` 与颜色字面量 |
| `packages/canvas/audit/icon-source.mjs` | 退出码 `1` | 退出码 `0` | 业务文件直引 `lucide-react` 与手写 `<svg>` |
| `scripts/check-repo-conventions.mjs --check-dist` | 退出码 `1` | 退出码 `0` | 包名不合规、`orca-plugin.json` ID 违规、非 kebab-case 文件名、本机路径泄漏、`dist/guide.md` 过期 |
| `scripts/check-docs.mjs` | 退出码 `1` | 退出码 `0` | `CLAUDE.md`/`GEMINI.md` 失步、`DESIGN.md` `@` 断链、`tokens.css` 缺失变量、Markdown 断链 |
| `scripts/check-decoupled.mjs` | 退出码 `1`（缺词表 / 命中词表均 `1`） | 退出码 `0` | 缺少词表报错；合成词表拦截 `ForbiddenLegacyBrand`，清理后通过 |

全仓构建、测试与 Lint 命令（**实测**均退出码 `0`）：
- `npm run build`：退出码 `0`（`@miyoo/canvas`、`@miyoo/server`、`@miyoo/mcp` 均通过）。
- `npm test`：退出码 `0`（`@miyoo/schema` 46/46、`@miyoo/canvas` icon-source + ui-boundary + 96/96、`@miyoo/server` 50/50、`@miyoo/mcp` 17/17、`check-repo-conventions.mjs` 通过、`check-repo-conventions.test.mjs` 3/3；共 212 项测试全部通过）。
- `npm run lint`：退出码 `0`（含 `check:conventions`、`check:docs`、`test:docs` 3/3、`check:provenance`）。

### 3.3 实测记录的基线异常

1. `npm run check:decoupled` 在无 `docs/local/decouple-words.txt` 且未设 `MIYOO_DECOUPLE_WORDLIST` 的纯净工作树中退出码 `1`（设计如此，防未配置词表漏检）。
2. 基线归档 `docs/tasks/` 与 `docs/results/` 中有 9 个文件共 10 处含本机用户目录前缀，另有 `docs/tasks/runtime-mcp/任务书-P22演示命令-预览接入真实页面.md:52` 含本机临时路径前缀，`docs/README.md:89` 规则示例亦含临时路径写法；历史文档按 `docs/README.md` 保持只读，已由 `check-docs.mjs --strict-legacy` 记录可复核校验。
3. `docs/tasks/任务书-chore-代码命名与历史截图清理.md` 与 `docs/results/chore-代码命名与历史截图清理结果.md` 位于角色根目录而非 `module/` 子目录。
4. `docs/conventions/canvas/组件库与设计规范索引.md:45` 登记允许直接引入 `@xyflow/react` 的文件为 `flow/flow-links.jsx`，而代码实际引入位于 `flow/link-anchors.jsx`（以及 `flow/flow-adapter.jsx`）。
5. `docs/conventions/canvas/DESIGN.md:86` 写 `motion.base.duration: 160ms`，同文件 `:411` 与 `packages/canvas/src/tokens.css` 为 `180ms`；`DESIGN.md:96` 写 `panel-header.height: 40px`，`tokens.css` 定义 `--panel-header-height: 48px`。
6. `probes/s1c/real-server.mjs` 使用了 8 个仅探针用的 `MIYOO_*` 环境变量未列入 `命名规范.md` §8（`packages/`、`scripts/`、`worker/` 下全部环境变量均已登记）。
7. `packages/canvas/src/` 下仍有 7 个文件直接使用原生 `<button>` 标签，尚未一刀切纳入静态报错（运行时由 `design-census.mjs` 把关）。

---

## 4. 外置 8 项探针基线运行与三组清单可行性（**实测**）

### 4.1 基线探针实测结果

- **探针入口**：`node probes/ablation/probe.mjs --out .artifacts/baseline-probe.json`（使用独立临时 `MIYOO_HOME`、临时 HTTP 夹具服务器与 `port: 0`，不碰 `47631`/`47632`）。
- **探针文件散列**：
  - `probes/ablation/probe.mjs`：18,040 B，SHA-256 `3a84113c3666b038f20110a9d130ce141d4a4e2c77332941bf80b0921200ceb3`
  - `probes/ablation/fixture.html`：2,354 B，SHA-256 `6d4035445aae386d0da10bd79005ef0cd97adc1ffefe6d9792ea8de8a6acc3a8`
- **基线实测总分：`2 / 8`**（构建、原单测与已有编辑能力通过；基线填充区无条件展示全部 3 行 `['color', 'backgroundColor', 'fill']` 导致 ②–⑦ 均失败，精准区分出基线缺陷）：

| 探测项 | 基线结果 | 实测关键证据 |
| --- | :---: | --- |
| ① 构建与原单测通过 | **1** | `npm run build` 退出码 `0`；`npm test` 退出码 `0` |
| ② 直接文本与纯空白 | **0** | `#whitespace-only` 误显示 `['color', 'backgroundColor', 'fill']`（期望隐藏区块） |
| ③ 仅嵌套文字的父元素与子元素 | **0** | `#nested-parent` 误显示 `['color', 'backgroundColor', 'fill']`（期望隐藏区块） |
| ④ 完全透明及 alpha=0 隐藏、半透明显示 | **0** | `#bg-transparent` 与 `#bg-alpha-zero` 仍显示全 3 行 |
| ⑤ SVG 图形与普通 HTML 区分 | **0** | `#svg-box` 与 HTML 元素均混显全 3 行 |
| ⑥ 空容器不留标题、混合元素显示正确组合 | **0** | `#empty-container` 未隐藏且 `#mixed-el` 多出 `fill` |
| ⑦ 连续切换选区 100 次无旧行残留 | **0** | `0 / 100`（第 1 次 `#direct-text` 即残留 `backgroundColor` 与 `fill`） |
| ⑧ 已显示的颜色仍能编辑且不串选区 | **1** | `#mixed-el` `color`、`#svg-box` `fill`、`#bg-semi` `backgroundColor` 修改均生效且回切无串改污染 |

### 4.2 三组清单与非实验层隔离验证

运行 `node probes/ablation/verify-manifests.mjs --verify-builds`（在三个临时隔离工作目录中实际构造 A、B、C 并分别跑通构建、单测、规范与来源检查，**实测**全部通过）：

| 组别 | 实验文档数（去重） | 实验文档原始字节（去重） | 共用非实验文件数 | 非实验文件 SHA-256 一致性 | `build` / `test` / `check:conventions` / `check:provenance` |
| --- | ---: | ---: | ---: | :---: | :---: |
| **A**（基线完整原文） | 135（134） | 1,437,309（1,437,046） | 335 | 100% 一致 | 全部退出码 `0` |
| **B**（C + 4 份领域指令） | 7（6） | 66,274（66,263） | 335 | 100% 一致 | 全部退出码 `0` |
| **C**（最简根指令） | 3（2） | 904（893） | 335 | 100% 一致 | 全部退出码 `0` |

> 注：以上 135 份为“非共用文档”；加上共用层中属于盘点分类的 4 份（`README.md` 3,151 B、`PROVENANCE.md` 26,975 B、`packages/mcp/guide.md` 12,423 B、`packages/mcp/dist/guide.md` 12,423 B），基线 A 完整覆盖全部 145 份盘点目标中减去上述 4 份共用后与仓库其余脚本/配置共同构成的完整环境（且 A/B/C 共用此 4 份完全一致的构建/单测必需文件，并排除 `probes/ablation/**`）。

---

## 5. 交付文件与不可观测项索引

- 文件盘点台账：[`probes/ablation/inventory.json`](inventory.json)
- 逐条陈述拆解与处置：[`probes/ablation/statements.json`](statements.json)
- 覆盖率与机制验证脚本：[`probes/ablation/verify-coverage.mjs`](verify-coverage.mjs)、[`probes/ablation/verify-checks.mjs`](verify-checks.mjs)、[`probes/ablation/verify-manifests.mjs`](verify-manifests.mjs)
- 外置 8 项探针与夹具：[`probes/ablation/probe.mjs`](probe.mjs)、[`probes/ablation/fixture.html`](fixture.html)
- 三组清单与盲测规程：[`probes/ablation/manifests.json`](manifests.json)、[`probes/ablation/ablation-protocol.md`](ablation-protocol.md)
- **不可观测项与局限性清单**：详见 [`probes/ablation/ablation-protocol.md` §6](ablation-protocol.md#6-不可观测项与已知实验限制运行前须知)（宿主隐藏注入与压缩、模型注意力分配、工具截断粒度、`@AGENTS.md` 展开差异、共用文件阅读曝光与本地浏览器抖动）。
