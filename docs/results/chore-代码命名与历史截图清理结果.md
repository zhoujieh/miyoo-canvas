# chore：MCP 品牌工具名统一与历史截图清理结果

## 任务

落实 `docs/README.md` 与 `docs/conventions/命名规范.md` 中的代码侧规范：
1. 将 MCP 既有工具名统一改为 `miyoo_*` 品牌前缀（`miyoo_get_state`、`miyoo_upsert_board`、`miyoo_set_presence`、`miyoo_clear_presence`），同步更新 `packages/mcp/server.mjs`、`packages/mcp/test/server.test.mjs` 与 `packages/canvas/e2e/` 调用点。
2. 使用 `git rm -r` 清理 `docs/results/` 下历史截图与普查产物目录（`p*-shots/` 与 `p21a/`），严格保留所有 `docs/results/*/*.md`；将 `packages/canvas/e2e/` 中指向 `../../../docs/results/p*-shots/` 的输出路径统一改为 `../../../.artifacts/shots/<原目录名>/` 并确保写入前 `mkdir(..., { recursive: true })`。
3. 收敛 `.gitignore` 历史碎片条目并新增 `.artifacts/`；将 `packages/canvas/design-exemptions.json` 中的 `docs/results/P4e缺口清单.md` 更新为 `docs/results/server-bridge/P4e缺口清单.md`。

## 结果

- **实测** MCP 工具名已全部统一为 `miyoo_*`：更新了 `packages/mcp/server.mjs`、`packages/mcp/test/server.test.mjs`、`packages/canvas/e2e/agent-presence.mjs`、`packages/canvas/e2e/design-states.mjs`、`packages/canvas/e2e/motion-census.mjs`。
- **实测** 历史截图与普查产物已清理：`git rm -r` 删除了 `docs/results/p*-shots/` 与 `docs/results/p21a/`（共 589 个非 `.md` 文件），`docs/` 目录体积从 `93M` 降至 `1.3M`，`docs/results/*/*.md` 全部保留。
- **实测** E2E 输出路径已迁移至 `.artifacts/shots/`：更新了 `drag-boards.mjs`、`p20-screens.mjs`、`icon-motion.mjs`、`design-screens.mjs`、`motion-census.mjs`、`gallery.mjs`、`p21b-screens.mjs`（其中 `gallery.mjs` 补充了 `mkdir(outputDir, { recursive: true })`）。
- **实测** `.gitignore` 已新增 `.artifacts/` 并合并 `**/.summary*.md` 与 `**/.s1*-summary.md`，保留了 `.demo/`、`.miyoo-local/`、`/docs/local/`、`/packages/canvas/dist/` 与 `.results.json` 条目；`packages/canvas/design-exemptions.json` 两处文档路径已更新为 `docs/results/server-bridge/P4e缺口清单.md`。
- **推测** 其余未直接执行的截图模式 E2E 脚本（如 `design-screens.mjs`、`gallery.mjs`、`p20-screens.mjs`、`p21b-screens.mjs`、`drag-boards.mjs`、`icon-motion.mjs`、`motion-census.mjs`）在带 `--shots` 参数运行时会将产物写入 `.artifacts/shots/<原目录名>/` 且被 `.gitignore` 忽略（依据代码路径替换与 `mkdir` 检查，未逐一运行 `--shots` 截图）。

## 证据

1. **构建与单测（实测）**：
   - `npm run build`：exit 0。
   - `npm test`：exit 0（`@miyoo/schema` 43/43 通过；`@miyoo/canvas` 静态检查 + 74/74 通过；`@miyoo/server` 33/33 通过；`@miyoo/mcp` 2/2 通过）。
2. **端到端链路验证（实测）**：
   - `node packages/canvas/e2e/agent-presence.mjs`：exit 0，验证 `miyoo_upsert_board`、`miyoo_set_presence`、`miyoo_clear_presence` 全链路通过（使用临时端口与临时目录，未占用 `47631`）。
3. **静态检索与目录清理核查（实测）**：
   - `grep -rnE "canvas_(get_state|upsert_board|set_presence|clear_presence)" packages/`：无匹配输出（exit 1）。
   - `grep -rn "docs/results/.*shots" packages/`：无匹配输出（exit 1）。
   - `find docs/results -type f ! -name '*.md'`：无输出（exit 0）。
   - `du -sh docs/`：`1.3M	docs/`（< 2M）。

## 未解决问题

- 本次仅运行了 `node packages/canvas/e2e/agent-presence.mjs` 验证端到端主链路，其余 E2E 截图脚本未在 `--shots` 模式下逐一实际出图（已通过路径核对与 `mkdir(..., { recursive: true })` 检查）。
