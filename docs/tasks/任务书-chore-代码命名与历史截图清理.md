# 任务书 chore：MCP 品牌工具名统一与历史截图清理

选用：antigravity / 主力型号 / medium / 理由：跨 MCP 服务、E2E 脚本与仓库清理的常规机械改造，无视觉设计或安全边界决策。

## 目标与为什么

落实 `docs/README.md` 与 `docs/conventions/命名规范.md` 中刚定稿的代码侧规范：
1. 将 MCP 既有工具名统一改为 `miyoo_*` 品牌前缀，在 P23 接入闭环开工前完成全链路品牌统一；
2. 清理 `docs/results/` 下 92 MB 的历史验收截图目录，并把 E2E 脚本输出改到被 `.gitignore` 忽略的 `.artifacts/shots/`，避免仓库体积膨胀及污染 Orca 插件安装包；
3. 收敛 `.gitignore` 历史碎片条目，同步更新 `packages/canvas/design-exemptions.json` 中的文档路径引用。

## 范围

起点：批次 1 文档重组提交合入后的 `main`。新建子工作树，分支 `chore-structure-and-naming`，用 `new-child` 挂在主检出目录下。

允许改：
- `packages/mcp/server.mjs`、`packages/mcp/test/server.test.mjs`
- `packages/canvas/e2e/` 下涉及 MCP 工具名或 `docs/results/*-shots/` 路径的脚本（`agent-presence.mjs`、`design-states.mjs`、`motion-census.mjs`、`drag-boards.mjs`、`icon-motion.mjs`、`design-screens.mjs`、`gallery.mjs`、`p20-screens.mjs`、`p21b-screens.mjs` 等）
- `packages/canvas/design-exemptions.json`（仅更新文档路径字符串，**不得新增或放宽任何豁免条目**）
- 删除 `docs/results/` 下的二进制截图/普查目录（`p*-shots/` 与 `p21a/`）
- `.gitignore`
- 新增结果文档：`docs/results/chore-代码命名与历史截图清理结果.md`

不许碰：
- `packages/canvas/src/`、`packages/server/`、`packages/schema/`、`examples/`、`worker/`、`orca-plugin.json`、`PROVENANCE.md`
- `docs/local/`、`docs/README.md`、`docs/plan/`、`docs/conventions/`、`docs/tasks/`、`docs/results/canvas/*.md`、`docs/results/server-bridge/*.md`、`docs/results/runtime-mcp/*.md`

## 具体要求

1. **MCP 工具名改为 `miyoo_*` 品牌前缀**（对齐 `docs/conventions/命名规范.md` §10）：
   - `canvas_get_state` → `miyoo_get_state`
   - `canvas_upsert_board` → `miyoo_upsert_board`
   - `canvas_set_presence` → `miyoo_set_presence`
   - `canvas_clear_presence` → `miyoo_clear_presence`
   - 同步更新 `packages/mcp/server.mjs`、`packages/mcp/test/server.test.mjs` 以及 `packages/canvas/e2e/` 中所有调用点。
2. **清理仓库内历史截图并改写 E2E 输出路径**：
   - 使用 `git rm -r` 删除 `docs/results/` 下所有截图与普查产物目录（`docs/results/p*-shots/` 与 `docs/results/p21a/`，含最新 `p22-shots/`）；**严格保留所有 `docs/results/*/*.md` 文字结果文档**。
   - 将 `packages/canvas/e2e/` 中所有指向 `../../../docs/results/p*-shots/` 的输出路径统一改为 `../../../.artifacts/shots/<原目录名>/`（写入前确保 `mkdir(..., { recursive: true })`）。
3. **收敛 `.gitignore` 并更新 `design-exemptions.json`**：
   - `.gitignore` 增加 `.artifacts/`；将零散的 `.summary-*.md` 与 `.s1*-summary.md` 合并为通配规则（如 `**/.summary*.md`、`**/.s1*-summary.md`），保留 `.demo/`、`.miyoo-local/`、`/docs/local/`、`/packages/canvas/dist/`、`.results.json` 等全部既有有效忽略项。
   - `packages/canvas/design-exemptions.json` 中 `docs/results/P4e缺口清单.md` 更新为 `docs/results/server-bridge/P4e缺口清单.md`。

## 约束

- 沿用 `AGENTS.md` 全部共同约束；中文提交说明，末尾加 `Co-Authored-By: <你的真实模型名> <对应邮箱>`；只提交并推送 `chore-structure-and-naming` 分支，不在 `main` 上提交，不强推。
- 禁止人名前缀分支名（如本机自动生成带前缀分支，首次推送前先 `git branch -m chore-structure-and-naming`）。
- 跑 E2E 必须用临时端口与独立 `MIYOO_HOME`，**禁止关闭 `MiYoo Preview` 或占用 `47631`**。

## 验收标准

结论必须分 **实测** 与 **推测** 写进结果文档：

1. `npm run build` 与 `npm test` 全部通过（exit 0）。
2. `node packages/canvas/e2e/agent-presence.mjs` 通过（exit 0，验证 `miyoo_*` 工具端到端链路）。
3. `grep -rnE "canvas_(get_state|upsert_board|set_presence|clear_presence)" packages/` 输出为空。
4. `grep -rn "docs/results/.*shots" packages/` 输出为空。
5. `find docs/results -type f ! -name '*.md'` 输出为空；`du -sh docs/` 从 92M 降至 < 2M。
6. `git status` 干净，且没有任何 `docs/results/*/*.md` 被误删。

## 产出位置

- 分支：`chore-structure-and-naming`（提交并推送 `origin`）
- 结果文档：`docs/results/chore-代码命名与历史截图清理结果.md`（四段式：任务 → 结果 → 证据 → 未解决问题）
