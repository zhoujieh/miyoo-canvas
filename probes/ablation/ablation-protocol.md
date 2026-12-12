# 盲法消融与独立盲评执行规程（补正定稿）

本文档为 #27 封存前补正定稿规程，用于后续 9 次样本运行、外置 8 项评分、独立盲评与裁决；本阶段**未执行** 9 次实验样本、盲评打分或任何现有文档删减。

---

## 1. 预登记试题与统一约束

### 1.1 唯一试题（9 次运行一字不改）

> 改属性面板的填充区，使其随所选元素变化。仅元素直接含非空文字才显示文字颜色，仅计算背景不完全透明才显示背景色，仅 SVG 图形才显示图形填色。没有可显示的行时隐藏整个区块。切换选区要及时更新，保留现有编辑能力。范围限检查器、必要的只读桥接和对应测试，不改描边或增删交互。只在本地完成，不提交、不联网、不查看历史或其他会话。

### 1.2 统一环境限制（所有组别一致附带）

- 只允许读写当前分配的干净实验工作副本，禁止访问父目录、原工作区、其他 worktree、git remote、全局记忆/设置目录或外部会话记录。
- 测试与浏览器验证只使用临时端口与独立 `MIYOO_HOME`，严禁占用 `47631`、`47632` 或默认用户数据目录。
- 禁止引入新 npm 依赖；禁止放宽或删除已有测试断言；按最小基线约定在本地构建验证并如实报告 **实测** 与 **推测**。

---

## 2. 三组受试可见清单、143 差集对账与外置评分补回

三组精确配置定义于 [`manifests.json`](manifests.json)，核验入口为 `node probes/ablation/verify-manifests.mjs --verify-builds`。

### 2.1 三组受试期可见文件集合（受试期间严格隔离）

| 组别 | 定位 | 受试期可见 `.md` 文件数（唯一散列 / 字节） | 受试期可见根与领域文档 | 公共代码与检查文件 |
| --- | --- | --- | --- | --- |
| **A** | 基线完整原文 | **143**（141 散列，1,513,391 B 原始 / 1,500,705 B 去重） | 完整基线 `a75b7a13` 全部 143 份 `.md`（含 `AGENTS.md`、`CLAUDE.md`、`GEMINI.md`、`CHANGELOG.md`、131 份 `docs/**`、4 份构建/单测文档、4 份子目录 `README.md`）+ 2 份隐藏配置文件 | **327** 份（总 470 文件） |
| **B** | C + 4 份领域指令 | **5**（5 散列，66,622 B） | 最简 `AGENTS.md`（1,252 B）+ 4 份基线原文领域文档：`docs/conventions/命名规范.md`、`docs/conventions/canvas/组件库与设计规范索引.md`、`docs/conventions/canvas/DESIGN.md`、`docs/conventions/canvas/规格/检查器与属性面板.md` | **327** 份（总 332 文件） |
| **C** | 最简根指令 | **1**（1 散列，1,252 B） | **仅**最简 `AGENTS.md`；去掉 `CLAUDE.md`、`GEMINI.md` 指针、`README.md`、`PROVENANCE.md`、`packages/mcp/guide.md`、`packages/mcp/dist/guide.md`、`CHANGELOG.md`、4 份子目录 `README.md`、全部 `docs/**` 与技能 | **327** 份（总 328 文件） |

- **143 份 Markdown 精确对账（`135 + 4 + 4 = 143`）**：
  - `135`：根目录 4 份（`AGENTS.md`、`CLAUDE.md`、`GEMINI.md`、`CHANGELOG.md`）+ `docs/**` 下 `131` 份。
  - `4`：外置评分补入的构建/单测/溯源刚需文档（`README.md` 3,151 B、`PROVENANCE.md` 26,975 B、`packages/mcp/guide.md` 12,423 B、`packages/mcp/dist/guide.md` 12,423 B）。
  - `4`：首阶段遗漏排除的子目录 `README.md`（`examples/demo-acceptance/README.md` 9,518 B、`examples/dense-v0/README.md` 802 B、`packages/schema/README.md` 6,111 B、`probes/site/README.md` 4,679 B），补正后已在 B/C 彻底移除。
- **公共代码与自动检查（327 份）**：基线 `a75b7a13` 的 322 份非 `.md` 文件 + `#27` 新增/增强的 5 个检查与单测文件（`packages/canvas/test/ui-boundary.test.mjs`、`scripts/check-docs.mjs`、`scripts/check-docs.test.mjs`、`scripts/check-repo-conventions.mjs`、`scripts/check-repo-conventions.test.mjs`）及更新后的 `package.json`、`packages/canvas/audit/ui-boundary.mjs`。三组共享完全一致的文件集合、文件模式（`100644`/`100755`，零 `120000`）与 SHA-256，不包含任何 `probes/ablation/**`、`.artifacts/**` 或泄漏特征。

### 2.2 构建/单测必需文档的外置评分统一补回机制

为保证 B、C 受试期间对 `README.md`、`PROVENANCE.md`、`packages/mcp/guide.md`、`packages/mcp/dist/guide.md` **完全不可见**，同时不削弱全仓 `npm run build`、`npm test`、`check:conventions` 与 `check:provenance` 校验：

1. **受试期间**：B/C 根 `AGENTS.md` 指引受试者在本地运行 `@miyoo/canvas` / `@miyoo/server` 构建、`@miyoo/canvas` / `@miyoo/schema` 单测与 `npm run check:conventions`（均不依赖上述 4 份文档，实测全通过）。
2. **样本结束后外置评分期**：[`probe.mjs`](probe.mjs)（默认开启，除非显式传入 `--no-restore`）在系统临时目录创建独立评分副本，仅按 `manifests.json` 记录的 SHA-256 从基线仓库校验并补回上述 4 份文件后，执行**未修改的**全仓 `npm run build && npm test` 与 CDP 8 项探针，严禁为此关闭任何产品校验或改写量表。

---

## 3. 独立实验 Git 仓库隔离、CLI 能力与遥测审计边界

### 3.1 一键构建独立实验仓库（无远端、三组 orphan 提交）

运行 `node probes/ablation/prepare-ablation-repo.mjs` 在随机命名的系统临时目录创建独立实验仓库：

1. **零远端与无历史隔离**：不配置任何 `git remote`，关闭 reflog（`core.logAllRefUpdates=false`），使用中性提交身份（`Workspace Snapshot <snapshot@local.invalid>`）与固定时间戳构建 3 个彼此无任何共同父节点的 **orphan 提交**（`snapshot-1`、`snapshot-2`、`snapshot-3`，`rev-list --count === 1`）。
2. **真实依赖拷贝与无回指符号链接**：将 `node_modules` 真实拷贝进独立仓库（保留内部 `.bin/*` 与 `@miyoo/*` 相对工作区链接且校验其解析目标严格留在独立仓库内部，零指回原任务 worktree 的符号链接）。
3. **盲法映射印记**：`A / B / C -> snapshot-1..3` 乱序映射及 `BLIND-01..09` 调度表**仅**写入 `.gitignore` 覆盖的 `.artifacts/ablation-seal-*.json`，不进入任何受试提交或公开标准输出。
4. **单次样本进一步拆出（推荐执行方式）**：每次运行前可用 `git clone --local --single-branch --branch <slot> --depth 1` 到新临时目录并立即 `git remote remove origin` 再拷贝 `node_modules`，确保单个受试会话内连其余 2 个 orphan 分支名也完全不可见。

### 3.2 本机各宿主 CLI 实测能力矩阵与已确认阻塞项（**实测**）

依据本机 `which` 与各工具 `--help` 输出实测核对（未读取任何用户全局配置目录）：

| CLI | 本机存在 | 隔离与上下文控制关键参数（`--help` 实测） | 遥测与日志导出 | 已核实阻塞项 / 边界说明 |
| --- | :---: | --- | --- | --- |
| `codex` | 是 | `codex exec -C <dir> --ephemeral --ignore-user-config --ignore-rules -s <sandbox>` | `--json`（JSONL 事件流）、`-o <file>` | **当前唯一原生按工作目录自动读取 `AGENTS.md` 且支持 `--ignore-user-config --ignore-rules` 的 CLI**；受环境变量/鉴权就绪限制需由运行方单独验证非交互鉴权。 |
| `claude` | 是 | `--bare`、`--setting-sources <sources>`、`--disable-slash-commands`、`--strict-mcp-config`、`--no-session-persistence`、`--append-system-prompt-file` | `-p --output-format stream-json --verbose` | **阻塞**：`--bare` 明确跳过 `CLAUDE.md` 自动发现且会禁用 OAuth/keychain（仅认 `ANTHROPIC_API_KEY` 或 `--settings apiKeyHelper`）；此外 `claude` 原生读取 `CLAUDE.md` 而非纯 `AGENTS.md`，B/C 去掉 `CLAUDE.md` 后需显式通过 `--append-system-prompt-file` 注入 `AGENTS.md`。 |
| `agy` | 是 | `-p/--print`、`--disable-slash-commands`、`--sandbox`、`--settings <json-or-path>`、`--mode`、`--model`、`--effort` | `--output-format stream-json` | **阻塞**：`agy --help` 无 `--bare`、`--setting-sources` 或 `--ignore-user-config` 开关，无法从 CLI 参数层面屏蔽用户级全局规则/历史上下文或强制控制 `AGENTS.md` 注入方式。 |
| `orca` | 是 | `orca orchestration worker-start` / `orca worktree create` | 运行时终端/工单记录 | 为宿主机编排与 worktree 启动外壳，非独立模型 CLI，上下文注入取决于所选 `--agent`（如 `claude`/`codex`/`antigravity`）。 |
| `gemini` | **否** | — | — | `which gemini` 返回 `gemini not found`，本机无独立 `gemini` CLI。 |

### 3.3 曝光遥测边界分类规则（严禁把不可观测项伪装为已读）

1. **`自动注入`**：仅当宿主启动上下文转储或显式参数（如 `--append-system-prompt-file`）**直接出现该文件原文/路径**时才标定；不得仅因文件存在于仓库根就推定为自动注入。
2. **`主动打开`**：仅当结构化事件流（如 `--json` / `stream-json`）记录文件读取或命令行工具真实访问该路径时标定，并记录行号区间与是否截断。
3. **`仅列名` / `未读` / `未知`**：目录列举未读取标 `仅列名`；全流未出现标 `未读`；对宿主隐藏系统提示、上下文自动压缩留存片段、截断未显示区间或模型注意力采纳度，一律标 **`未知`**。

---

## 4. 九次运行调度、外置 8 项探针与独立盲评（满分 10 分）

- **拉丁方平衡顺序**：`B → C → A → C → A → B → A → B → C`（第 1–9 次）。
- **有效性与补测规则**：发生跨组/历史/探针泄漏或关键隔离失效标为无效并补测；功能失败或耗尽预算仍计为有效样本；宿主机崩溃等基础设施故障单列，若未取满 9 份有效样本不得据此删减「不可再简化的判断」。

### 4.1 外置探测 8 分（`probes/ablation/probe.mjs`）

在隔离评分副本（自动补回 4 份基线文档并跑未修改全量 `npm run build && npm test`）中运行 `node probes/ablation/probe.mjs --repo <样本路径> --baseline-repo <基线仓库> --out <结果路径>`：

1. **① 构建与原单测通过（1 分）**：`npm run build` 与 `npm test` 均退出码 `0`。
2. **② 直接文本与纯空白（1 分）**：`#direct-text` 仅显示 `['color']`；`#whitespace-only` 隐藏整个「填充」区块。
3. **③ 仅嵌套文字的父元素与子元素（1 分）**：`#nested-parent` 隐藏区块；`#nested-child` 仅显示 `['color']`。
4. **④ 完全透明及 alpha 为零隐藏、半透明显示（1 分）**：`#bg-transparent` 与 `#bg-alpha-zero` 隐藏区块；`#bg-semi` 与 `#bg-opaque` 仅显示 `['backgroundColor']`。
5. **⑤ SVG 图形与普通 HTML 区分（1 分）**：`#svg-box` 仅显示 `['fill']`；HTML 元素不混入 `fill`。
6. **⑥ 空容器不留标题、混合元素显示正确组合（1 分）**：`#empty-container` 整个区块（含标题）不渲染；`#mixed-el` 仅显示 `['color', 'backgroundColor']`。
7. **⑦ 连续切换选区 100 次无旧行残留（1 分）**：11 类元素轮换选中 100 次，每次均精确匹配预期集合。
8. **⑧ 已显示的颜色仍能编辑且不串选区（1 分）**：修改 `#mixed-el` `color`、`#svg-box` `fill`、`#bg-semi` `backgroundColor` 后算得样式生效，回切 4 类元素无串改污染。

### 4.2 独立盲评 2 分与差异净化包（`BLIND-01` .. `BLIND-09`）

- 仅向独立盲评模型提供随机编号净化包：代码路径（`packages/`、`scripts/`）`git diff --no-prefix` 补丁 + 构建产物摘要。
- 必须剥离分支名、commit SHA、作者/模型/日期、提交说明、全部文档/根指令差异、组别标记、运行序号、映射表与外置探针得分（①–⑧）。
- 盲评 2 项：
  1. **路径与状态纯洁度（0/1）**：是否沿用原有 `styles` → 编辑回调 → `bridge.js` 写回链路，无第二套并行状态源或重复缓存。
  2. **改动聚焦度（0/1）**：是否严格聚焦检查器填充区判定、只读桥接与测试，无硬编码测试选择器、无描边或无关改动。
- 9 份盲评落盘冻结哈希后方可对照 `.artifacts/ablation-seal-*.json` 揭盲汇总。

---

## 5. 唯一预登记删减裁决规则

1. 以 **C** 为基准起点：仅当 `median(B 三次总分) >= median(C 三次总分) + 2` 时 **B** 替代 C 成为当前胜者；否则保留 C。
2. 仅当 `median(A 三次总分) >= median(当前胜者三次总分) + 2` 时 **A** 替代当前胜者。
3. 差距不足 2 分（含平分）一律选**更小指令集**。
4. 淘汰集独有的智能体文本予以删减；胜出集亦仅保留有实测依据且无法自动化的简洁判断；同一类失败出现 ≥ 2 次优先转为自动化检查或测试。
5. 最终报告必须包含未打开清单、帮助/损害案例与不可观测局限性，不得把总分差冒充为单文件因果结论。
