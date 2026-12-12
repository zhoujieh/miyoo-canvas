# MiYoo ux Canvas

用中文区分实测、推测和未验证项。保留用户现场与私有数据。正式依赖写入任务书。许可证不明、非 MIT/Apache-2.0 或探针确需新增依赖时，先取得阿杰同意。

负责人维护文档、派工并逐单合入。代码和脚本交 Orca Worker，只推任务分支，首次有效提交即推送并核对上游，禁止强推。测试用临时端口和独立 `MIYOO_HOME`，保留常驻预览。

在能查全部派工的本机终端，用 `npm run workflow -- <动作> <单号> [参数]` 检查，以 `&&` 串接对应操作。派工用 `claim/auto/resume/retry/review`，交付、合入、转待验依次用 `deliver/merge/in-review`。按提示在原单补证，亲自核对授权、依赖、冲突和评审结论。流转后用 `audit` 核对。

派工前在 Git 公用目录用 mkdir 取得 `miyoo-dispatch.lock`，将本轮 ID 写入 owner 并传给 `--run`。首派从 main 用 `new-top-level` 建工作区。核对回执和左栏后只释放自己的锁，结果不明先对账。评审只读，`--agent` 依次考虑 antigravity、Claude Sonnet，均不可用才用 Codex 并说明原因。局部明确用 medium，跨状态、隔离、性能风险或争议用 high。

合入后刷新并实测 http://miyoo.localhost:47632 。需阿杰反馈时立即通知 MiYoo Home，同轮去重。阿杰明确通过后关单，核实无占用、无未保存改动、无后续依赖，交付已在本地及远端 main，再回收自动工作区与对应本地、远端任务分支并回读。来源不明或引用变化时保留。仅发版时更新 CHANGELOG。
