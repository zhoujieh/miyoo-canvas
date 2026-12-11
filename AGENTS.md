# 协作规则（负责人规划，Worker 执行）

本文件是仓库根目录的唯一协作规则真相源；`CLAUDE.md` 与 `GEMINI.md` 均指向本文件。

## 身份与分工（不绑定模型）

- **负责人（用户直接新开的会话，无 Orca 的 Task / Dispatch 派发前言）**：无论选用哪个 agent，一律按负责人推进——讨论需求、维护方案与文档、拆任务写任务书、派发与验收 Worker、向用户汇报，并直接执行分支合并、提交与推送。
  - 可直接修改的只有**文字类产物**：`docs/`（目录分类与管理规则见 `docs/README.md`，命名规范见 `docs/conventions/命名规范.md`）、`AGENTS.md`、`CLAUDE.md`、`GEMINI.md`、`CHANGELOG.md`，纯文字类改动可直接提交到 `main`。其余文件（代码、脚本、清单、`.gitignore` 等）由 Worker 改（例外：用户当次明确说「你来改」）。
  - 只读命令（`git status/diff/log`、`grep`、读文件、`curl` 查状态）负责人自己跑，用于排查与验收。
- **Worker（`orca orchestration worker-start` 派发、prompt 开头带 Task / Dispatch ID 前言）**：严格按任务书范围、约束与验收标准执行，不扩范围；任务书未写的取舍先通过 `ask` 问负责人，不自行做方案决策。
  - 只改任务书允许的路径；`docs/` 由负责人维护；只提交并推送自己的任务分支，不在 `main` 上直接提交。
  - 完成后回报：改了哪些文件、跑了哪些验收命令及结果、遗留问题。

## 任务流转（GitHub Issues 驱动）

一次性任务书、评审意见与验收证据统一走 **GitHub Issues**，并联动 GitHub Project 看板 **#1 `MiYoo ux Canvas`**（`https://github.com/users/zhoujieh/projects/1`，列：`Backlog` / `Ready` / `In Progress` / `In Review` / `Done`）；仓库 `docs/plan/` 与 `docs/conventions/` 只放长期有效方案与规范，`docs/tasks/` 与 `docs/results/` 作为历史归档不再新增。

- **状态机（3 个互斥流转标签 + Open/Closed + 1 个辅助标签）**：
  - **草稿（Open，无流转标签）**：用户随时记的想法或待讨论需求。
  - **`ready`（Open）**：负责人已补全标准任务书（选用、目标、范围、约束、验收标准），随时可派工。
  - **`in-progress`（Open）**：已派 Worker 开发、跑验证或独立评审。
  - **`in-review`（Open）**：自动验收与独立评审均通过、已合入 `main` 并刷新 `47631` 预览，暂留子项工作区等人工验收。
  - **已完成（Closed，清流转标签）**：用户人工验收通过，由负责人关单并清理子项现场。
  - 辅助标签 `blocked`（非互斥）：卡在人工拍板或外部依赖时挂上，解除即摘。
- **核心流转动作**：
  1. **立项**：讨论对齐后在 Issue 正文写清任务书并打 `ready`。
  2. **派工**：负责人 `gh issue view <n>` 导出临时 spec 到 `/tmp/task-issue-<n>.md`（不入库）传 `--spec-file`；标签切 `in-progress`；每个 Orca 任务工作区的显示名统一为 `issue-<编号>-<中文任务名>`（如 `issue-17-微购相册真实项目接入`）。新建任务工作区前先关联或建立对应 Issue。首次派工、复用或接管工作区时，负责人用精确工作区标识核对实际显示名和绑定的 Issue；有偏差即用 `orca worktree set --worktree <精确标识> --display-name '<规范显示名>' --issue <编号>` 校正，再用 `orca worktree list` 回读确认。并行（上限 4 个）时在各 Issue 写清文件归属与合入顺序。
  3. **自动验收与独立评审**：每次合入代码或脚本（含人工验收后的返修）前，负责人按下文「评审与验收」取得独立评审结论并写回原 Issue。
  4. **干完即合 `main`**：同一待审提交的自动验收通过、独立评审通过结论已写入原 Issue 后，合入 `main` 并推送，commit 用 `Refs #<n>`（**禁止用 `Closes #<n>`**，防止未人工验收提前关单）；更新 `main` 预览，在根目录 `CHANGELOG.md` 的 `[Unreleased]` 下追加一条 `- [ ] **<标题>（#<n>）**：<一句话场景化说明>`（不写技术术语），Issue 评论贴结果与实测证据，标签切 `in-review` 并同步看板 #1 到 `In Review`，暂留子项工作区。
  5. **人工验收收口 / 返工**：要微调则标签回 `in-progress`、看板回 `In Progress`，原工作区先同步最新 `main` 再改；验收通过（用户在会话确认、在 Issue 评论「通过 / LGTM」或在 `CHANGELOG.md` 勾了 `[x]`）则评论记录 → 将 `CHANGELOG.md` 对应条目改为 `- [x]` → `gh issue close <n>`（清流转标签，看板移 `Done`）→ 当场回收工作区与本地分支（大里程碑打 `v0.0.<n>` 标签时一并归档 `CHANGELOG.md`）。
  - **Orca 主工作区**：`main` 对应的主工作区始终保留在「待办」（`todo`）。派工、评审、合入和验收只流转关联对应 Issue 的任务工作区；任务收口时保留主工作区。
  - **Orca 工作区同步**：自动派工先按本仓 Issue 查已有工作区，续做或返修复用原区，首次改代码才从 main 创建顶层工作区。记录派工回执中的工作区标识与来源。每次流转同步 Issue 标签、看板及已绑定该 Issue 的任务工作区，并回读三处核对。用 `orca worktree set --worktree <精确标识> --workspace-status <状态>` 同步：`Backlog`、`Ready` 对应 `todo`（仅已有工作区），`In Progress` 对应 `in-progress`，`In Review` 对应 `in-review`，`Done` 对应 `completed`。`blocked` 是辅助标签，保留当前阶段。人工验收后仅按约定回收自动创建的工作区；手建及来源不明的工作区保留层级和现场，已绑定 Issue 的照常同步状态。
  - **看板同步提醒**：每次 `gh issue edit` 改流转标签后，务必同步执行 `gh project item-edit --project-id PVT_kwHOALfIWM4BvaXL --id <itemId> --field-id PVTSSF_lAHOALfIWM4BvaXLzhtar90 --single-select-option-id <Backlog:32df0001|Ready:53ff3fd2|InProgress:7eebd2fe|InReview:eabba253|Done:c2796c1e>`，防止标签与看板列脱节。
- **自动循环与熔断红线（定时巡检 / 一句话「领下一条 `ready`」均遵守）**：
  - **并发上限**：自动循环默认 `in-progress` 上限 **1**（全串行零冲突）；用户当次明确要求并行时可手动并开至多 4 个无文件重叠的 `ready` 单。
  - **积压暂停**：`in-review` 达到 **5 条**时暂停自动领新 `ready`，等用户清一波人工验收再继续。
  - **准入门槛**：只领 `Open + ready + 无 blocked` 且正文齐备「目标 / 范围 / 验收标准」的 Issue；缺要素则评论指明缺项并挂 `blocked`，不盲干；绝不领无标签的 `Backlog` 草稿。
  - **返工熔断**：单条 Issue 自动验收/独立评审失败最多自动返工 **2 轮**；超 2 轮仍不收敛则停止重试、评论卡点并挂 `blocked` 交用户拍板。
  - **合入保护**：合入 `main` 优先 `ff-only`；遇非平凡冲突尝试同步一次，仍冲突则挂 `blocked`，绝不硬合或强推。
  - **自动化任务**：Orca 已配置每 30 分钟巡检的 `MiYoo 自动领单循环`（带 `--precheck` 零消耗前置检查：无空位、无 `ready` 或 `in-review ≥ 5` 时直接跳过，不启动会话）。

## 派发 Worker（用 Orca 编排技能）

凡是要派 agent 干活（单个或多个并行），**一律用 Orca 编排技能**（先 `Skill` 调用 `orchestration`，再 `orca skills get orchestration` 读当前版本指南），不再手工 `orca agent launch` 加读终端。要点：

- **起 worker**：`orca orchestration worker-start --environment local --spec-file /tmp/task-issue-<n>.md --worktree <current|选择器|new-top-level> --agent <antigravity|claude|…> --model <模型id> --effort <等级> --json`。任务书从 GitHub Issue 导出为临时文件（不入库）再 `--spec-file` 传入，**不用 heredoc**；`--effort` 必须与 `--model` 同传（都不传则走默认配置）。
- **独立工作区与任务分支**（细则与回收命令见 `docs/conventions/分支与工作树管理约定.md` §3）：
  - 主检出目录（`main`）做规划、验收、合流与常驻预览；改代码子项在主检出目录用 `--worktree new-top-level --name issue-<n>-<中文短名> --base-branch main` 创建（并行上限约 4 个，读 `references/parallel-start.md`；**同一工作区同一时间只让一个 worker 改文件**），同一子项返工/续做复用原工作区。
  - **只读独立评审复用已有工作区**，直接 `--worktree branch:<待审分支>`（待审在 `main` 则 `current`）复用待审工作区，**不改、不新建任何文件**，结论随 `worker_done` 回报，由负责人 `gh issue comment <n>` 写入对应 Issue。
  - **干完即合 `main`，人工验收后再清现场**：子项满足上述两项合入条件后，由负责人合入 `main`（commit 写 `Refs #<n>`）并更新预览、Issue 切 `in-review`，暂留子项工作区以便返工；用户人工验收通过后关单并当场回收。
- **稳定预览（`MiYoo Preview`）**：
  - 人工预览固定在主检出目录（`main`）单开 1 个 `--keep-open` 终端运行：`orca terminal create --worktree current --title "MiYoo Preview" --command "npm run build && npm start" --keep-open`（独占默认端口 `47631`；有则复用，断了在该终端重启）。
  - 子项合入 `main` 后，只改前端在 `main` 跑一次 `npm run build` 刷新浏览器即生效；改了 `packages/server/` 则重启该终端。
  - Worker 跑 E2E / 截图 / 普查必须用临时端口与独立 `MIYOO_HOME`（跑完即退），**禁止关闭 `MiYoo Preview` 或抢占 `47631`**。
- **异步驱动与异常处理**：起完就结束本轮，由 Orca 唤醒，**不轮询、不挂监视器、不读 worker 终端**。查进度用 `worker-read --dispatch <id>`，追加指令用 `send --to dispatch:<id>`（`--interrupt` 可打断）。`worker_done` 后负责人评审，不通过用 `send` 在原会话改，通过才按「任务 → 结果 → 证据 → 未解决问题」向用户汇报。失败或失联不自行重跑，按 `references/recovery-and-cleanup.md` 处理。
- 仅单次交接且不需回报时，才用 `orca-cli` 的 `worktree create --agent`。

### Worker 选型与推理等级

按场景选，宁可偏低、不够再升；主力统一用 `antigravity`（agy），严格控 Claude Opus 额度。每份任务书开头写一行 `选用：agent / 模型 / 等级 / 理由`；执行中发现选低了，先停下升一级重来，不在原会话里硬扛。

| 场景 | 权限与工作树 | 优先 Agent | 推理等级 | 适用例子 |
| --- | --- | --- | --- | --- |
| 机械杂活 / 固定脚本 | 改代码，独立工作区（续做复用） | `antigravity`（较快型号） | `low` | 重命名、格式化、搬文件、补注释、跑固定脚本并整理输出 |
| 常规实现 / 缺陷修复 / 常规探针 | 改代码，独立工作区（续做复用） | `antigravity`（主力） | `medium` | 按任务书写功能、补单测、修已定位缺陷、常规 UI/探针 |
| 跨模块 / 疑难调试 / UI 精修 / 复杂合流 | 改代码，独立工作区（续做复用） | `antigravity`（主力或更强） | `high` | 路由/状态机联动、复杂视觉/动效打磨、性能调优、复杂冲突合流 |
| 安全 / 数据 / 并发高危实现 | 改代码，独立工作区（续做复用） | `antigravity`（最强） | `xhigh` | 服务端写入、代理/隔离/权限边界、文件校验、并发正确性 |
| 独立评审（常规复核 / 规格深审 / 终审） | **只读**，复用待审工作区（禁止新建工作区、不写文件） | 从本轮实现未使用的 Agent 中选：优先 `antigravity`，也可用 `codex` 或 `claude` Sonnet；Opus 沿用下述门槛 | `medium`–`high` | 验收前复核、截图与普查核验、高危把关、争议终审 |

**Claude 选用与 Opus 额度门槛**：

- **`claude` 回退先用 Sonnet**：`antigravity` 不可用，或需 `claude` 视角但未达 Opus 门槛时，先用 Claude Sonnet 档，不直接上 Opus。
- **仅在以下情形启用 Claude Opus**（任务书「选用」一行须写明命中哪条）：
  1. **高危把关**：核心架构决策、安全边界（代理/隔离/校验/权限）、数据持久或并发正确性，一次漏审代价极大。
  2. **争议裁决 / 大里程碑终审**：常规评审与实现方分歧、多轮返工仍未收敛，或大里程碑（打 `v0.0.<n>` 标签前）需要第二独立视角交叉终审。
  3. **用户当次明确指定**使用 Claude Opus。

## 依赖原则：买不造

通用零件优先用市场上验证过的开源方案，不重复造轮子；只自造差异化部分（清单与取向见 `docs/plan/方案v5.md` §8）。选依赖前先 `npm view` 核对许可证、版本、体积，结论写进汇报；许可证不明或非 MIT/Apache-2.0 的先问用户。探针与评测依赖装在仓库外临时目录，不污染仓库；正式代码引入依赖须在任务书里写明。

## 任务书必须包含（写在 GitHub Issue 正文）

1. **选用**：`agent / 模型 / 等级 / 理由`。
2. **目标**与**为什么**（一两句）。
3. **范围**：允许改的路径；明确不许碰的路径。
4. **约束**：本文件「共同约束」全部适用，再补本次特有的。
5. **验收标准**：可执行命令与期望输出；结论分 **实测** 和 **推测**。
6. **产出位置**：分支名（`issue-<n>-<中文短名>`）、是否提交与推送；验收证据回写本 Issue 评论。

## 评审与验收（负责人）

- 看 `git diff`，跑任务书验收命令，核对范围、约束与实测/推测标注；不通过写明差距回给 Worker 重做，通过才向用户汇报（简明中文，结论先行，如实说失败与未做项）。
- 自 Issue #4 本轮返修起，所有代码或脚本改动均须由未参与本轮实现的另一名 Worker 在待审工作区只读评审。负责人按派工回执核对 Orca 的 `--agent`：评审必须选本轮实现未使用过的 Agent 类型。例如实现用 `antigravity`，可派 `codex` 或 `claude` 评审。同一 Agent 下换会话、派工编号或模型均不满足此条件。同类型 Agent 的评审只能作辅助意见，不能单独放行合入；自动派工（含自动领单循环）时，负责人按实现方 Agent 类型对应选不同类型的评审方（实现 `antigravity` → `claude` Sonnet 或 `codex`；实现 `claude` → `antigravity` 或 `codex`；实现 `codex` → `antigravity` 或 `claude` Sonnet）。负责人提供原 Issue、目标 `main` 基线和待审提交 SHA；评审者对照任务书检查实际差异、行为与回归风险、测试覆盖，并说明未验证项。

### 代码评审怎么做、怎么判断

1. **核对需求和范围。** 从原 Issue 的每条验收标准出发，对照基线到待审提交的差异，说明正常入口下用户会看到什么结果、哪处实现支持它。核对改动路径及与本次改动有关的调用方。需求有歧义且会改变用户可见结果时，写出分歧交负责人确认。
2. **检查回归。** 沿改动影响的路径核对已有行为。按实际涉及的场景检查旧数据和默认值、边界输入、失败与重试、状态保存和恢复；涉及权限、并发、持久化或性能时，注明相应风险和证据。
3. **检查测试本身。** 对照需求核验断言的期望值，并说明哪项测试能在原缺陷重现时失败。例如 #14 选择横屏时应核对实际宽大于高和刷新后的方向；只断言宽高发生交换会漏掉方向颠倒。区分评审者亲自验证、实现者提供的结果以及尚未验证的场景。性能超限如果影响判定，由负责人安排在同等条件下对比基线与待审提交。
4. **给出可执行结论。** 验收行为错误、已确认的相关回归，或关键验收项缺少足以判断的证据，均判「需返工」，写明代码位置或受影响场景、期望与实际、证据和需要补的修复或验证。验收项有证据支持且没有未解决的阻断问题，判「通过」。纯风格偏好或可选优化列为建议，不阻塞合入。

### 结论与合入

- 合入前，负责人将每轮评审回报写入原 Issue 评论：实现和评审双方的 Agent 类型及派工标识、基线和待审 SHA、范围、发现与证据、结论（通过 / 需返工）。待评审或需返工时保持 `in-progress`；需返工则交原实现 Worker 修复，再对新提交复审，沿用两轮返工上限。
- 合入前顺序固定：评审者 Agent、派工标识、待审 SHA、发现与结论**先写入原 Issue**，再由负责人核对待合入分支的最终 SHA、自动验收结果与 Issue 中通过的评审记录为同一 SHA，二者均通过才合入。待审提交发生变化（含修改后）须重新验收、重新评审并记录；合流时需要手工改代码的，先将解决后的改动放回任务分支走同一流程。
- 方案层面的核对（与方案 v5 是否一致、是否改方案）由负责人判断并写进 `docs/plan/`。

## 共同约束（负责人与 Worker 都适用）

- **沟通一律用中文**：对用户的说明、过程提示、任务书、文档与提交说明都用中文；代码标识符与命令保持原样。
- 只在本仓工作，不改本仓以外的目录，不引入对本仓以外目录的依赖。
- 仓库内不得出现旧项目名称、路径、内网域名；协议、环境变量、MCP 名、命令统一 `miyoo` 前缀。
- 提交身份用本仓已配置的（`zhoujieh` + GitHub noreply），不改全局 git 配置、不换身份。
- 提交标题用简短中文；末尾加 `Co-Authored-By: <执行者自己的模型名> <noreply@anthropic.com 或对应地址>`，不借用别的模型名。
- 可向 origin 推送功能分支、`main` 与 `v0.0.x` 标签；**不强推**。业务代码/脚本改动一律走子项分支合入 `main`，不在 `main` 上直接提交代码改动（细则见 `docs/conventions/分支与工作树管理约定.md` §3.2）。
- 探针阶段尽量不引入 npm 依赖（纯 Node 内置模块）；确需依赖先在任务书里写明理由并经用户同意。
- 不提交含他人 Cookie、令牌、密钥的数据；探针原始结果文件放 `.gitignore`，文档里只写汇总。
- 需要用户在 Orca 里批准或确认的步骤，明确告诉用户点什么，不绕过。
- 每条结论标注 **实测**（本机跑出来）或 **推测**（据文档或旁证）。
