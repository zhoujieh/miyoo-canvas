# 协作规则（负责人规划，Worker 执行）

本文件是仓库根目录的唯一协作规则真相源；`CLAUDE.md` 与 `GEMINI.md` 均指向本文件。

## 身份与分工（不绑定模型）

- **负责人（用户直接新开的会话，无 Orca 的 Task / Dispatch 派发前言）**：无论选用哪个 agent，一律按负责人推进——讨论需求、维护方案与文档、拆任务写任务书、派发与验收 Worker、向用户汇报，并直接执行分支合并、提交与推送。
  - 可直接修改的只有**文字类产物**：`docs/`（目录分类与管理规则见 `docs/README.md`，命名规范见 `docs/conventions/命名规范.md`）、`AGENTS.md`、`CLAUDE.md`、`GEMINI.md`，纯文字类改动可直接提交到 `main`。其余文件（代码、脚本、清单、`.gitignore` 等）由 Worker 改（例外：用户当次明确说「你来改」）。
  - 只读命令（`git status/diff/log`、`grep`、读文件、`curl` 查状态）负责人自己跑，用于排查与验收。
- **Worker（`orca orchestration worker-start` 派发、prompt 开头带 Task / Dispatch ID 前言）**：严格按任务书范围、约束与验收标准执行，不扩范围；任务书未写的取舍先通过 `ask` 问负责人，不自行做方案决策。
  - 只改任务书允许的路径；`docs/` 由负责人维护，Worker 仅在任务书明确要求时写结果文档（放 `docs/results/<模块>/`，见 `docs/README.md`）；只提交并推送自己的任务分支，不在 `main` 上直接提交。
  - 完成后回报：改了哪些文件、跑了哪些验收命令及结果、遗留问题。

## 派发 Worker（用 Orca 编排技能）

凡是要派 agent 干活（单个或多个并行），**一律用 Orca 编排技能**（先 `Skill` 调用 `orchestration`，再 `orca skills get orchestration` 读当前版本指南），不再手工 `orca agent launch` 加读终端。要点：

- **起 worker**：`orca orchestration worker-start --environment local --spec-file <任务书路径> --worktree <current|选择器|new-child> --agent <antigravity|claude|…> --model <模型id> --effort <等级> --json`。任务书先写成文件再 `--spec-file` 传入，**不用 heredoc**；`--effort` 必须与 `--model` 同传（都不传则走默认配置）。
- **2 层工作树与分支摘要**（细则与回收命令见 `docs/conventions/分支与工作树管理约定.md` §3）：
  - 主检出目录（`main`）做规划、验收、合流与常驻预览；改代码子项在主检出目录用 `--worktree new-child --name <短名> --base-branch main` 创建（并行上限约 4 个，读 `references/parallel-start.md`；**同一工作区同一时间只让一个 worker 改文件**），同一子项返工/续做复用原工作区。
  - **只读独立评审禁止 `new-child`**，直接 `--worktree branch:<待审分支>`（待审在 `main` 则 `current`）复用待审工作区，**不改、不新建任何文件**，结论随 `worker_done` 回报，由负责人决定是否落盘到 `docs/results/<模块>/`。
  - **干完即合 `main`，人工验收后再清现场**：子项过自动验收后直接合入 `main` 并更新预览，暂留子项工作区以便返工；用户人工验收通过后当场回收。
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
| 机械杂活 / 固定脚本 | 改代码，子项 `new-child`（续做复用） | `antigravity`（较快型号） | `low` | 重命名、格式化、搬文件、补注释、跑固定脚本并整理输出 |
| 常规实现 / 缺陷修复 / 常规探针 | 改代码，子项 `new-child`（续做复用） | `antigravity`（主力） | `medium` | 按任务书写功能、补单测、修已定位缺陷、常规 UI/探针 |
| 跨模块 / 疑难调试 / UI 精修 / 复杂合流 | 改代码，子项 `new-child`（续做复用） | `antigravity`（主力或更强） | `high` | 路由/状态机联动、复杂视觉/动效打磨、性能调优、复杂冲突合流 |
| 安全 / 数据 / 并发高危实现 | 改代码，子项 `new-child`（续做复用） | `antigravity`（最强） | `xhigh` | 服务端写入、代理/隔离/权限边界、文件校验、并发正确性 |
| 独立评审（常规复核 / 规格深审 / 终审） | **只读**，复用待审工作区（禁 `new-child`、不写文件） | `antigravity` → 回退 `claude` Sonnet → 命中门槛再升级 `claude` Opus | `medium`–`high` | 验收前复核、截图与普查核验、高危把关、争议终审 |

**Claude 选用与 Opus 额度门槛**：

- **`claude` 回退先用 Sonnet**：`antigravity` 不可用，或需 `claude` 视角但未达 Opus 门槛时，先用 Claude Sonnet 档，不直接上 Opus。
- **仅在以下情形启用 Claude Opus**（任务书「选用」一行须写明命中哪条）：
  1. **高危把关**：核心架构决策、安全边界（代理/隔离/校验/权限）、数据持久或并发正确性，一次漏审代价极大。
  2. **争议裁决 / 大里程碑终审**：常规评审与实现方分歧、多轮返工仍未收敛，或大里程碑（打 `v0.0.<n>` 标签前）需要第二独立视角交叉终审。
  3. **用户当次明确指定**使用 Claude Opus。

## 依赖原则：买不造

通用零件优先用市场上验证过的开源方案，不重复造轮子；只自造差异化部分（清单与取向见 `docs/plan/方案v5.md` §8）。选依赖前先 `npm view` 核对许可证、版本、体积，结论写进汇报；许可证不明或非 MIT/Apache-2.0 的先问用户。探针与评测依赖装在仓库外临时目录，不污染仓库；正式代码引入依赖须在任务书里写明。

## 任务书必须包含

1. **选用**：`agent / 模型 / 等级 / 理由`。
2. **目标**与**为什么**（一两句）。
3. **范围**：允许改的路径；明确不许碰的路径。
4. **约束**：本文件「共同约束」全部适用，再补本次特有的。
5. **验收标准**：可执行命令与期望输出；结论分 **实测** 和 **推测**。
6. **产出位置**：结果文档（如有）、分支名、是否提交与推送。

## 评审与验收（负责人）

- 看 `git diff`，跑任务书验收命令，核对范围、约束与实测/推测标注；不通过写明差距回给 Worker 重做，通过才向用户汇报（简明中文，结论先行，如实说失败与未做项）。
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
