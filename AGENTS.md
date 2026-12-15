# MiYoo ux Canvas

本文件是仓库面向所有开发者与编码 Agent 的唯一工程与协作规范。

## 1. 基本红线
- **表达与证据**：全程简明中文，严格区分**实测**、**推测**与**未验证项**。
- **隐私与现场保护**：严禁在仓库代码、测试或文档中写入本机绝对路径、内网域名、账号、Cookie、Token 或私有载荷；不触碰仓库以外的业务项目。
- **依赖与协议**：本项目采用 Apache-2.0 协议；新增正式依赖须在 Issue/任务书中说明用途，许可证不明或非 MIT / Apache-2.0 时先取得维护者同意。

## 2. 构建、测试与门禁（Node `>= 22.13.0`，推荐 Node 24）
- **构建**：`npm run build`
- **全量单测与规范**：`npm test`、`npm run lint`（覆盖命名规范、文档治理、来源登记与 MCP 指南同步）
- **测试隔离**：所有测试必须使用临时端口与独立 `MIYOO_HOME`，禁止占用或影响常驻画布服务端口（`47631` / `47632`）。
- **端到端测试**（清单见 `packages/canvas/e2e/runner.mjs`）：仅验证功能正确性，不测动效、掉帧或观感等主观体验。
  - 日常改动跑快速档：`npm run test:e2e:quick`
  - 合入或发版前跑全量档：`npm run test:e2e:full`
  - 体验类脚本（如 `motion-census`）文件保留但不进两档，不为体验指标反复调阈值。

## 3. 分支、提交与交付
- 在独立任务分支开发并及时推送上游，禁止强推（`--force`）；提交信息须包含对应 Issue 编号（`Refs #<n>`）。
- 新增或变更面向用户的画布功能/场景时，同步在演示项目（`examples/demo-shop`）补充对应画板。
- 发版、版本号同步与变更日志登记统一遵循 [`docs/release/发版流程.md`](docs/release/发版流程.md)。

## 4. 本仓 Orca 自动化协作入口
- 本仓维护者使用 Orca Worker 与 [`scripts/workflow.mjs`](scripts/workflow.mjs)（`npm run workflow -- <动作> <单号>`）执行并发认领（最多 4 席、认领锁 `miyoo-dispatch.lock`）、角色协议（`miyoo-role implement|review|verify`）与只读评审校验；具体参数、补登路径与修复命令以脚本输出为准。
- Worker 仅在受阻需拍板或最终交付时汇报，结果写回对应 GitHub Issue；测试与构建输出只取尾部摘要，上下文涨至约 15 万或跨阶段时换新会话续做。
