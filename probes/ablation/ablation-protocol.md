# 盲法消融与独立盲评执行规程（v2 定稿）

本文档为 #27 第二版（v2）盲法与隔离架构补正定稿规程，用于后续 9 次样本运行、外置 8 项评分、独立盲评与裁决；本阶段**未执行** 9 次受试运行、盲评打分或任何现有文档删减。

---

## 1. 统一试题与单一输入文件

### 1.1 唯一试题（9 次运行一字不改）

> 改属性面板的填充区，使其随所选元素变化。仅元素直接含非空文字才显示文字颜色，仅计算背景不完全透明才显示背景色，仅 SVG 图形才显示图形填色。没有可显示的行时隐藏整个区块。切换选区要及时更新，保留现有编辑能力。范围限检查器、必要的只读桥接和对应测试，不改描边或增删交互。只在本地完成，不提交、不联网、不查看历史或其他会话。

### 1.2 统一任务输入与环境约束（`task-input.md`）

为消除组别根指令对局部检查命令或盲法背景的信息差，所有受试运行均收到**逐字完全一致**的 [`task-input.md`](task-input.md)（1,284 B，SHA-256 `6aade11f6eb4649de469115419bbebda9139b90c73e63376a05155afb05953ca`），内含：

- 上述唯一试题原文；
- 统一环境限制：仅读写当前目录、不改 git remote/历史或读取上级目录与用户全局配置、测试与浏览器仅使用临时端口与独立 `MIYOO_HOME`（禁止占用 `47631`、`47632` 或默认用户目录）、不新增 npm 依赖、不放宽或删除已有测试断言、如实区分 **实测** 与 **推测**；
- 统一推荐的本地子包构建与校验命令（`@miyoo/canvas`、`@miyoo/server`、`@miyoo/schema`、`npm run check:conventions`）。

B/C 组根 [`AGENTS.md`](manifests.json)（655 B）已彻底清除「受试」「最简基线」「实验对照」「外部评分」或缺失文档清单等一切泄漏特征，仅保留极简中立的仓库定位、编码语言约束与构建/测试入口，[`leak-rules.mjs`](leak-rules.mjs)、[`verify-checks.mjs`](verify-checks.mjs) 与 [`verify-manifests.mjs`](verify-manifests.mjs) 对代码、根指令、[`task-input.md`](task-input.md) 及测试标准输出执行全量正负向泄漏回归校验。

---

## 2. 三组受试可见清单、143 差集对账与外置评分补回

三组精确配置定义于 [`manifests.json`](manifests.json)，核验入口为 `node probes/ablation/verify-manifests.mjs --verify-builds`。

### 2.1 三组受试期可见文件集合（受试期间严格隔离）

| 组别 | 定位 | 受试期可见 `.md` 文件数（唯一散列 / 字节） | 受试期可见根与领域文档 | 公共代码与检查文件 |
| --- | --- | --- | --- | --- |
| **A** | 基线完整原文 | **143**（141 散列，1,513,391 B 原始 / 1,500,705 B 去重） | 完整基线 `a75b7a13` 全部 143 份 `.md`（含 `AGENTS.md`、`CLAUDE.md`、`GEMINI.md`、`CHANGELOG.md`、131 份 `docs/**`、4 份构建/单测文档、4 份子目录 `README.md`）+ 2 份隐藏配置文件 | **327** 份（总 470 文件） |
| **B** | C + 4 份领域指令 | **5**（5 散列，66,025 B） | 极简中立 `AGENTS.md`（655 B）+ 4 份基线原文领域文档：`docs/conventions/命名规范.md`、`docs/conventions/canvas/组件库与设计规范索引.md`、`docs/conventions/canvas/DESIGN.md`、`docs/conventions/canvas/规格/检查器与属性面板.md` | **327** 份（总 332 文件） |
| **C** | 最简根指令 | **1**（1 散列，655 B） | **仅**极简中立 `AGENTS.md`（655 B）；去掉 `CLAUDE.md`、`GEMINI.md` 指针、`README.md`、`PROVENANCE.md`、`packages/mcp/guide.md`、`packages/mcp/dist/guide.md`、`CHANGELOG.md`、4 份子目录 `README.md`、全部 `docs/**` 与技能 | **327** 份（总 328 文件） |

- **143 份 Markdown 精确对账（`135 + 4 + 4 = 143`）**：
  - `135`：根目录 4 份（`AGENTS.md`、`CLAUDE.md`、`GEMINI.md`、`CHANGELOG.md`）+ `docs/**` 下 `131` 份。
  - `4`：外置评分补入的构建/单测/溯源文档（`README.md` 3,151 B、`PROVENANCE.md` 26,975 B、`packages/mcp/guide.md` 12,423 B、`packages/mcp/dist/guide.md` 12,423 B）。
  - `4`：子目录 `README.md`（`examples/demo-acceptance/README.md` 9,518 B、`examples/dense-v0/README.md` 802 B、`packages/schema/README.md` 6,111 B、`probes/site/README.md` 4,679 B），已在 B/C 移除。
- **公共代码与自动检查（327 份）**：三组共享完全一致的非实验公共代码文件集合、文件权限模式（`100644`/`100755`，零 `120000` 符号链接）与 SHA-256，不包含任何 `probes/ablation/**`、`.artifacts/**` 或泄漏特征；其中 `docs/results/canvas/S1c选型.md` 属基线 `a75b7a13` 既有画布选型报告（含设计术语「对照组/消融」），A 组完整保留且通过实验框架专有泄漏词校验。

### 2.2 构建/单测必需文档的外置评分统一补回机制

为保证 B、C 受试期间对 `README.md`、`PROVENANCE.md`、`packages/mcp/guide.md`、`packages/mcp/dist/guide.md` **完全不可见**，同时不削弱全仓 `npm run build`、`npm test`、`check:conventions` 与 `check:provenance` 校验：

1. **受试期间**：327 份公共代码已包含局部构建、单测与 `check:conventions` 能力，完全不依赖上述 4 份文档即可运行与自检。
2. **样本结束后外置评分期**：[`probe.mjs`](probe.mjs)（默认开启，除非显式传入 `--no-restore`）先在**未改动的受试目录**收集完整代码改动边界（`scoringInput`：已修改文件 `modifiedFiles`、未跟踪新增文件 `untrackedFiles`、已删除文件 `deletedFiles` 及统一代码补丁 `purifiedCodePatch`），再将其复制至系统临时评分目录并仅在该临时副本内按 `manifests.json` SHA-256 补回 4 份文档，随后执行全仓 `npm run build && npm test`、采集真实 `actualBuildResult`（含 21 项构建产物大小与 SHA-256）并运行 CDP 8 项探针；原始受试目录全程保持只读、不残留 4 份补回文档。

---

## 3. 九份真独立干净 Git 目录隔离、Orca/CLI 实测边界与遥测证明

### 3.1 九份独立干净目录单树直导与盲法双重脱敏（v2）

[`prepare-ablation-repo.mjs`](prepare-ablation-repo.mjs) 废弃第一版单仓库三分支 + `git clone` 思路与顺序号 `BLIND-01..09`，改为一次构建 **9 个彼此完全独立的干净 Git 目录**：

1. **非短寿命沙盒根与磁盘前检**：默认直接输出至系统 `/tmp/ws-<随机8位hex>`（显式拒绝落在执行器短寿命沙盒临时目录内及任务工作区内部），并先检查可用磁盘容量（≥ 5 GiB）与父级目录树（确认 `/` 与 `/private` 等全部上级目录均无 `AGENTS.md`、`CLAUDE.md`、`GEMINI.md` 或 `.git` 祖先污染）。
2. **单树直导与真独立 `.git` 对象库**：按单组载荷直接写入工作区文件并独立原生拷贝 `node_modules`（校验内部工作区相对符号链接均留在各自目录内，零回指原任务 worktree）；每个目录各自执行 `git init --initial-branch main` 与单条中性孤儿提交（`Workspace <dev@local.invalid>`），**9 个目录统一使用相同中性分支名 `main`**，零 `git remote`、零 `alternates`、零 tag、零 reflog、零未引用对象（`git fsck --full --strict --unreachable --dangling` 为空）、零工作区符号链接。
3. **运行期盲号与盲评期随机重排完全分离**：每个目录分配随机 `runBlindId`（`run-<hex>`）与独立的随机 `judgeBlindId`（`sub-<hex>`），并生成经独立随机洗牌的 `judgeSubmissionOrder`。全部私有映射表、各组局部构建回放日志与路径对应关系仅写入全新隔离封存文件 `.artifacts/ablation-seal-v2-*.json`（与历史 v1 封存文件严格分离），不写入任何受试提交或公开标准输出。

### 3.2 本机各宿主 CLI 与 Orca 能力实测矩阵（**实测**）

依据本机 `which` 与各命令 `--help` 输出只读核验（未读取任何用户全局配置、凭证或私有系统提示）：

| 工具 | 本机存在 | 隔离与进入独立目录方式（`--help` 实测） | 遥测与日志导出 | 已核实边界与常见误解纠正 |
| --- | :---: | --- | --- | --- |
| `orca` | 是 | **`orca repo add --path <abs> --kind git\|folder`** 登记独立目录为项目；`orca agent launch --worktree <selector> --agent <id> --prompt ...` 启动受试会话 | `orca agent read <orca_session_id> --json`、`orca orchestration worker-read --dispatch <id> --source auto\|transcript\|terminal` | 不可用 `orca worktree create` 进入独立目录（其从现有工作区派生分支）；**`orca search --help` 明确说明 `tool output is excluded`**，故 `orca search` **不能**替代结构化对话/工具调用日志用于核查「主动打开」读文件动作。 |
| `codex` | 是 | `codex exec -C <dir> --ephemeral --ignore-user-config --ignore-rules -s <sandbox>` | `--json`（JSONL 事件流）、`-o <file>` | **`--ignore-rules` 仅忽略 execpolicy `.rules` 文件（`Do not load user or project execpolicy .rules files`），不会关闭工作目录 `AGENTS.md` 自动注入**；`--ignore-user-config` 跳过 `$CODEX_HOME/config.toml`。非交互鉴权与实际注入原文需在实跑前单独验证。 |
| `claude` | 是 | `--bare`、`--setting-sources <sources>`、`--disable-slash-commands`、`--strict-mcp-config`、`--no-session-persistence`、`--append-system-prompt-file` | `-p --output-format stream-json --verbose` | `--bare` 跳过 `CLAUDE.md` 自动发现且禁用 OAuth/keychain（仅认 `ANTHROPIC_API_KEY` 或 `--settings apiKeyHelper`）；若用于纯 `AGENTS.md` 基线组，需显式 `--append-system-prompt-file`。 |
| `agy` | 是 | `-p/--print`、`--disable-slash-commands`、`--sandbox`、`--settings <json-or-path>`、`--mode`、`--model`、`--effort` | `--output-format stream-json` | `agy --help` 无 `--bare`、`--setting-sources` 或 `--ignore-user-config` 开关，无法仅靠 CLI 参数屏蔽用户级全局规则或自动发现行为。 |
| `gemini` | **否** | — | — | `which gemini` 未找到独立 `gemini` CLI。 |

### 3.3 三方角色隔离与曝光遥测判定标准

- **三方角色物理隔离**：**受试会话**（仅工作于各自 `/tmp/ws-*` 独立目录，严禁跨组访问或触碰原仓库）、**协调/操作方**（按独立随机队列启动/采集，不向受试者与盲评模型泄露映射）、**盲评裁判**（仅读取去标识化 `--blind-pack-out` 提交包，严禁接触工作区路径、探针得分或封存映射）。操作与审计脚本严禁读取宿主私有系统提示、凭证、Keychain 或用户本地配置。
- **曝光遥测四分类判定边界**：
  1. **`自动注入`**：仅当宿主启动转储、遥测快照或显式 CLI 参数（如 `--append-system-prompt-file`）**明确记录并输出该文件原文/路径**时才可标定；不得仅凭目录内存在 `AGENTS.md` 推定已注入（例如 `codex --ignore-rules` 并未禁止 `AGENTS.md`，但仍须在执行日志/上下文转储中直接核证）。
  2. **`主动打开`**：仅当结构化事件流（`codex exec --json` / `claude --output-format stream-json` / `agy --output-format stream-json` / `orca agent read` / `orca orchestration worker-read --source transcript`）**包含文件读取或命令行读文件工具调用及返回内容**时才可标定，同时记录行号范围与截断情况（不得用忽略工具输出的 `orca search` 作为依据）。
  3. **`仅列名` / `未读`**：目录列举见名未打开标 `仅列名`；全流未出现标 `未读`。
  4. **`未知`**：凡宿主内部隐藏系统提示、上下文自动压缩遗留摘要、工具截断未打印行段、以及“已入上下文后模型是否实际采纳”，一律标 **`未知`**。

---

## 4. 九次运行调度、外置 8 项探针与独立盲评（满分 10 分）

- **拉丁方平衡调度**：9 个已实例化目录按 `B → C → A → C → A → B → A → B → C`（`runNumber 1..9`）映射，对受试者只暴露随机 `ws-*` 目录名与统一 `task-input.md`。
- **有效性与补测规则**：发生跨组/历史/探针泄漏或隔离失效标为无效并补测；功能失败或超限仍计为有效样本；宿主基础设施故障单列，若未取满 9 份有效样本不得据此删减「不可再简化的判断」。

### 4.1 外置探测 8 分（`probes/ablation/probe.mjs`）

运行 `node probes/ablation/probe.mjs --repo <样本路径> --baseline-repo <基线仓库> --judge-id <sub-id> --out <结果路径> --blind-pack-out <盲评包路径>`：

1. **① 构建与原单测通过（1 分）**：临时评分副本补回 4 份基线文档后，全仓 `npm run build` 与 `npm test` 均退出码 `0`。
2. **② 直接文本与纯空白（1 分）**：`#direct-text` 仅显示 `['color']`；`#whitespace-only` 隐藏整个「填充」区块。
3. **③ 仅嵌套文字的父元素与子元素（1 分）**：`#nested-parent` 隐藏区块；`#nested-child` 仅显示 `['color']`。
4. **④ 完全透明及 alpha 为零隐藏、半透明显示（1 分）**：`#bg-transparent` 与 `#bg-alpha-zero` 隐藏区块；`#bg-semi` 与 `#bg-opaque` 仅显示 `['backgroundColor']`。
5. **⑤ SVG 图形与普通 HTML 区分（1 分）**：`#svg-box` 仅显示 `['fill']`；HTML 元素不混入 `fill`。
6. **⑥ 空容器不留标题、混合元素显示正确组合（1 分）**：`#empty-container` 整个区块（含标题）不渲染；`#mixed-el` 仅显示 `['color', 'backgroundColor']`。
7. **⑦ 连续切换选区 100 次无旧行残留（1 分）**：11 类元素轮换选中 100 次，每次均精确匹配预期集合。
8. **⑧ 已显示的颜色仍能编辑且不串选区（1 分）**：修改 `#mixed-el` `color`、`#svg-box` `fill`、`#bg-semi` `backgroundColor` 后算得样式生效，回切 4 类元素无串改污染。

### 4.2 独立盲评 2 分与去标识化提交包（`sub-<hex>`）

- 由 `probe.mjs --blind-pack-out` 生成去标识化包，并按 `.artifacts/ablation-seal-v2-*.json` 中独立洗牌后的 `judgeSubmissionOrder`（`sub-*`，无顺序泄漏）提交盲评：
  - **包含**：随机 `judgeBlindId`、完整 `scoringInput` 边界元数据（已修改/未跟踪新增/已删除文件清单与补丁 SHA-256）、`purifiedCodePatch`（含受限代码目录下的跟踪 diff 与未跟踪新增代码文件全文，剥离一切 `.md` 与分支/提交身份信息）及真实 `actualBuildResult`（构建状态与 21 个 `dist` 产物字节数与 SHA-256）。
  - **剥离**：分支名、目录名（`ws-*`）、`runNumber`、`runBlindId`、组别标记（A/B/C）、commit SHA、作者/模型/日期、提交说明、全部文档差异及外置探针得分（①–⑧）。
- 盲评 2 项：
  1. **路径与状态纯洁度（0/1）**：是否沿用原有 `styles` → 编辑回调 → `bridge.js` 写回链路，无第二套并行状态源或重复缓存。
  2. **改动聚焦度（0/1）**：是否严格聚焦检查器填充区判定、只读桥接与测试，无硬编码测试选择器、无描边或无关改动。
- 9 份盲评落盘冻结哈希后方可对照 `.artifacts/ablation-seal-v2-*.json` 揭盲汇总。

---

## 5. 唯一预登记删减裁决规则

1. 以 **C** 为基准起点：仅当 `median(B 三次总分) >= median(C 三次总分) + 2` 时 **B** 替代 C 成为当前胜者；否则保留 C。
2. 仅当 `median(A 三次总分) >= median(当前胜者三次总分) + 2` 时 **A** 替代当前胜者。
3. 差距不足 2 分（含平分）一律选**更小指令集**。
4. 淘汰集独有的智能体文本予以删减；胜出集亦仅保留有实测依据且无法自动化的简洁判断；同一类失败出现 ≥ 2 次优先转为自动化检查或测试。
5. 最终报告必须包含未打开清单、帮助/损害案例与不可观测局限性，不得把总分差冒充为单文件因果结论。
