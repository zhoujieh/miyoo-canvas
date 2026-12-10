# 协作规则（Claude 规划，Codex 执行）

本文件放在仓库根目录，Claude Code 启动时自动读取；Codex 读取同目录的 `AGENTS.md`（内容指向本文件的执行侧约定）。

## 分工

- **Claude（负责人）负责规划、评审与收口**：读方案与现状、拆任务、写任务书、定验收标准、评审 Codex 的产出、向用户汇报，并**直接执行分支合并、提交与推送**（不再外派 Codex，用户 2026-12-09 确认）。
- **Codex 负责执行**：按任务书写代码、改配置、跑探针与脚本、生成数据、提交本任务分支。
- Claude 可以直接写或改的只有**文字类产物**：`docs/` 下的方案、任务书、约定与结果文档（按场景分在 `plan/`、`tasks/`、`conventions/`、`results/`，见 `docs/conventions/分支与工作树管理约定.md` §4）、`CLAUDE.md`、`AGENTS.md`。其余文件（代码、脚本、清单、`.gitignore` 等）由 Codex 改。
- 只读命令（`git status/diff/log`、`grep`、读文件、`curl` 查状态）Claude 可以自己跑，用来评审与验收。
- 例外：用户当次明确说「你来改」时，按用户说的办。

## 怎么把任务交给执行者（用 Orca 编排技能）

凡是要派 agent 干活的场景（单个也算，多个或多种 agent 并行更是），**一律用 Orca 的编排技能**（先 `Skill` 调用 `orchestration`，再 `orca skills get orchestration` 读一次当前版本的指南），不再手工 `orca agent launch` 加读终端。要点：

- **起 worker**：`orca orchestration worker-start --environment local --spec-file <任务书路径> --worktree <current|选择器|new-child> --agent <codex|claude|antigravity|…> --model <模型id> --effort <等级> --json`。任务书用 Write 写成文件再 `--spec-file` 传入，**不用 heredoc**。`--effort` 必须和 `--model` 一起给。
- **按任务选 agent**：写代码和跑脚本交 `codex`；需要不同视角的独立评审**默认优先派 `antigravity`（agy）**只读审查，别让评审者改代码；仅在命中下文「Claude Opus 选用门槛」或 `antigravity` 不可用时再派 `claude`。选哪个 agent、哪个模型都要写进任务书的「选用」一行。
- **工作树**：在**主检出目录**里起 worker，用 `--worktree new-child --name <短名> --base-branch <起点分支>`；挂到主检出下、依赖安装、释放终端等由 Orca 设置负责，不另写规则。分支命名、回收、需要你在 Orca 里改的设置见 `docs/conventions/分支与工作树管理约定.md`。
- **并行**：互相独立的 worker 一次性起（上限约 4 个），读 `references/parallel-start.md` 的写法；**同一工作区同一时间只让一个 worker 改文件**，要并行改就用 `--worktree new-child --name <短名>` 给每个 worker 单开工作区，由编排技能创建，不自己建。
- **起完就结束这一轮**，由 Orca 在 worker 汇报时唤醒；**不轮询、不挂监视器、不读 worker 的终端**。要看进度用 `orca orchestration worker-read --dispatch <id>`，要追加指令用 `orca orchestration send --to dispatch:<id> --subject … --body …`（加 `--interrupt` 可打断当前回合）。
- worker 汇报（`worker_done`）后我评审：看 `git diff`、核对验收命令、核对约束；不通过用 `send` 让它在原会话里改，通过才向用户汇报，按「任务 → 结果 → 证据 → 未解决问题」逐项说明。
- 失败或失联：不自行重跑，按 `references/recovery-and-cleanup.md` 处理；不确定时向用户说明不确定，不当作已退出。
- 只开一个 worker 且不需要它回报时，才可以用 `orca-cli` 的 `worktree create --agent` 直接交接（用户自己在那个会话里继续干）。

### 模型与推理等级：按任务调整

没有固定配置，按任务选，宁可偏低、不够再升。

| 任务性质 | 推理等级 | 模型 |
| --- | --- | --- |
| 机械改动：重命名、格式、搬文件、补注释、跑固定脚本并整理输出 | low | 较小、较快的型号 |
| 常规实现与测试：按任务书写功能、补单测、修已定位的缺陷 | medium | 默认主力型号 |
| 跨模块改动、疑难调试、性能调优、需要自行取舍的实现 | high | 主力或更强型号 |
| 架构敏感、安全相关、数据与并发正确性、一次做错代价大的改动 | xhigh | 当前最强型号 |

Codex 可选型号以 `~/.codex/models_cache.json` 中 `visibility` 为 `list` 的为准，不凭记忆写。

**独立评审 agent 与 Claude Opus 选用门槛**（用户 2026-12-10 确认，控 Opus 额度）：

- **默认优先 `antigravity`（agy）**：常规阶段独立评审、增量复核、视觉/交互/样式普查复核、一般方案与规格审查，一律优先派 `antigravity`（只读），推理等级按上表取 `medium`（常规复核）或 `high`（跨模块/多维度复核）。
- **`claude` 回退先用 Sonnet**：若 `antigravity` 不可用或明确需要 `claude` 视角但未达 Opus 门槛，先用 Claude Sonnet 档，不直接上 Opus。
- **仅在以下情形启用 Claude Opus**（任务书「选用」一行须写明命中哪条）：
  1. **高危把关**：涉及核心架构决策、安全边界（代理/隔离/校验/权限）、数据持久或并发正确性，一次漏审代价极大。
  2. **争议裁决 / 关键终审**：`antigravity` 与实现方结论分歧、多轮返工仍未收敛，或大里程碑 / 推进 `main` 前需要第二独立视角交叉终审。
  3. **用户当次明确指定**使用 Claude Opus。

每份任务书开头写一行「选用：agent / 模型 / 等级 / 理由」，评审时对照；执行中发现选低了，先停下，升一级重来，不在原会话里硬扛。

## 依赖原则：买不造

通用零件优先用市场上验证过的开源方案，不重复造轮子；只自造差异化部分。清单与取向见 `docs/plan/方案v5.md` §8。选依赖前先 `npm view` 核对许可证、版本、体积，结论写进任务汇报；许可证不明或非 MIT/Apache-2.0 的先问用户。探针与评测依赖装在仓库外的临时目录，不污染仓库；正式代码引入依赖要在任务书里写明。

## 界面规范（改外壳界面前必读）

凡是改画布外壳界面（导航、工具、面板、对话框、评审、状态栏、动效），先读 `docs/conventions/组件库与设计规范索引.md`，再按它指向 `docs/conventions/DESIGN.md`（规则与 token）与 `docs/conventions/设计验收清单.md`（状态与普查）。业务组件只经 `packages/canvas/src/ui/` 的项目原语拼界面，不直接用基础组件库、不自写圆角/边框/阴影/过渡；先改规范、再改实现；任务书的验收标准要引用对应普查项。

## 任务书必须包含

1. **目标**与**为什么**（一两句）。
2. **范围**：允许改的路径；明确不许碰的路径。
3. **约束**：本文件「共同约束」全部适用，任务书里再补本次特有的。
4. **验收标准**：可执行的检查（命令与期望输出）。结论要分「实测」和「推测」写。
5. **产出位置**：结果写到哪个文档、哪个分支、是否提交与推送。

## 评审与验收（Claude）

- 看 `git diff`，跑任务书里的验收命令，核对范围是否越界、约束是否遵守、结论是否标注实测/推测。
- 不通过就写明差距，回给 Codex 重做；通过才向用户汇报。汇报用简明中文，结论先行，如实说失败与未做的部分。
- 只有 Claude 能核对的事（与方案 v5 是否一致、是否该改方案）由 Claude 判断并写进 `docs/plan/`。
- 分支命名、回收与需要用户在 Orca 里改的设置按 `docs/conventions/分支与工作树管理约定.md` 办。

## 共同约束（Claude 与 Codex 都适用）

- **沟通一律用中文**：对用户的所有说明、过程中的提示、给 Codex 的任务书、文档与提交说明都用中文；代码标识符与命令保持原样。
- 只在本仓工作，不改本仓以外的目录，不引入对本仓以外目录的依赖。
- 仓库内不得出现旧项目的名称、路径、内网域名；协议、环境变量、MCP 名、命令统一 `miyoo` 前缀。
- 提交身份用本仓已配置的（`zhoujieh` + GitHub noreply），不改全局 git 配置，不换别的身份。
- 提交标题用简短中文；末尾加 `Co-Authored-By: <执行者自己的模型名> <noreply@anthropic.com 或该模型对应的地址>`，不借用别的模型名。
- 可向 origin 推送功能分支与 `v0.0.x` 标签；**不强推**。`main` 只在阶段验收通过、用户当次明确授权后，由负责人（规划侧）直接做 fast-forward 推进（`git merge --ff-only`）并推送，不在 `main` 上直接提交（用户 2026-12-09 确认，见 `docs/conventions/分支与工作树管理约定.md` §3.2）。
- 探针阶段尽量不引入 npm 依赖（纯 Node 内置模块）；确需依赖，先在任务书里写明理由并经用户同意。
- 不提交含他人 Cookie、令牌、密钥的数据；探针产出的原始结果文件放 `.gitignore`，文档里只写汇总。
- 需要用户在 Orca 里批准或确认的步骤，明确告诉用户点什么，不绕过。
- 每条结论标注 **实测**（本机跑出来）或 **推测**（据文档或旁证）。
