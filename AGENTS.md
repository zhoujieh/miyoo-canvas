# MiYoo ux Canvas

用中文区分实测、推测和未验证项。保留用户现场与私有数据。正式依赖写入任务书。许可证不明、非 MIT/Apache-2.0 或探针确需新增依赖时，先取得阿杰同意。

负责人维护文档、派工并逐单合入。代码和脚本交 Orca Worker，只推任务分支，首次有效提交即推送并核对上游，禁止强推。测试用临时端口和独立 `MIYOO_HOME`。

Backlog 只放想法、未定草稿和业务使用中待评估的画板反馈。业务反馈先区分画板与业务代码归因、脱敏并查重归并原单，默认建入 Backlog（不直接进 Ready），由 MiYoo 主动初筛推送阿杰评估，确认要做才标 `ready`、同步看板 Ready。自动领单即使队列为空也按原意分拣未分类或近一小时更新的无阶段单，满员只分拣。阿杰确认要做就标 `ready`、同步看板 Ready，排队不占名额、不建工作区。负责人补齐启动条件和目标、范围、验收标准三节。领单先挑满足条件的 `priority:highest`，再按编号顺序选普通 `ready`，最后选 `priority:low`。领单和前置合入、验收时，按原单区分合入、人工验收与试用完成，核对重复工作和冲突。条件未满足、证据不足或有冲突就保留 Ready，继续选下一条。正常等待不挂 `blocked`，确需拍板、外部受阻或熔断时加此辅助标签并写明解除条件，保留原阶段。无区暂停用 `audit` 取对账模板，仓主核实认领已结清、全停和释放后在原单写明原因、恢复条件及有效期，复工回 Ready 重新取席。

开发和返工用 `in-progress`。核实只读评审启动后转 `code-review`（Code Review），辅助复核也计入，要求返工立即退回开发。辅助意见不能放行。待合入、刷新和场景实测仍属评审。仅同一提交自动验收与独立评审通过、结论已写回原单、合入 main 且 47632 场景实测通过，才转 `in-review`（Awaiting Acceptance）并设 Needs you。两阶段在 Orca 都用 `in-review`，备注写明代码评审中或待阿杰验收及版本。

在能查全部派工的本机终端，用 `npm run workflow -- <动作> <单号> [参数]` 检查，以 `&&` 串接对应操作。认领和续做用 `claim/auto/resume/retry`，交付后依次用 `deliver`、`review`、`code-review`，辅助复核在 review 加 `--auxiliary`。退回用 `rework`，合入和转待验用 `merge`、`in-review`。按提示填写派工角色、评审绑定行和原单证据，亲自核对授权和结论。流转后用 `audit` 核对。旧派工缺记录用 `legacy <单号> --dispatch <派工ID>` 逐笔核对原任务、回执和提交，未证实只读的类型不得独立放行。

派工前在 Git 公用目录用 mkdir 取得 `miyoo-dispatch.lock`，将本轮 ID 写入 owner 并传给 `--run`。首派从 main 用 `new-top-level` 建工作区。核对回执和左栏后只释放自己的锁，结果不明先对账。实现和基础活默认 antigravity；Claude 只做判断类工作（独立评审、方案与疑难裁决），基础活不派 Claude，实在要用只用 Haiku。不使用 Codex，除非阿杰明确要求。评审只读，类型须不同于实现者，`--agent` 先 antigravity，再 Claude Sonnet。局部明确用 medium，跨状态、隔离、性能风险或争议用 high。

任务书写明：Worker 只在需要行动和最终交付时汇报，中途进度不发，结果写回原 Issue 和待办，不转述到 Home。上下文涨到约 15 万或跨阶段就换新会话续做，测试和构建输出只取尾部。

开发预览 http://miyoo.localhost:47632 只在 main 独立 `--keep-open` 终端运行，禁止挂在任务后台。合入后刷新实测，当前场景用 `npm run preview -- --project .demo/project --profile .demo/profile`。回收终端或工作区前记录项目、配置、画板数和代表场景，查精确 pane key、监听端口、TTY、父进程链及全部子进程。关联预览、仍有后台任务或情况不明就保留。每回收一项即复核端口、`/api/status`、项目、画板数和场景，异常停手并按原配置恢复复验，禁止抢占端口。

需阿杰反馈时立即通知 MiYoo Home，同轮去重。阿杰明确通过后关单，核实无占用、无未保存改动、无后续依赖，交付已在本地及远端 main，再回收自动工作区与对应本地、远端任务分支并回读。来源不明或引用变化时保留。仅发版时更新 CHANGELOG。

新功能或新场景交付时，同步在演示项目（`examples/demo-shop`）里加对应画板。
