# refactor：画布源码分层、验收脚本归类与 S0a 残留清理结果

日期：2026-12-10　分支：`refactor-canvas-structure`（基于 `main` `f001324`）

## 任务

在不改变任何产品行为、DOM 结构、CSS 规则、Token 取值与测试断言的前提下，完成四项清理与目录收敛：

1. 将 `packages/canvas/src/` 根目录平铺的 54 个业务文件按 7 个业务域子目录（`workspace/`、`canvas/`、`flow/`、`board/`、`inspector/`、`review/`、`agents/`）分层迁移，保留 `tokens.css`、`workspace.css`、`workspace.jsx` 与 `ui/` 目录在原位，并同步更新全仓相对导入路径与白名单。
2. 将 `packages/canvas/e2e/` 中的 9 个设计系统守卫、普查、状态矩阵与画廊脚本迁入 `packages/canvas/audit/`，保留 9 条常驻 E2E 及公共底座在 `e2e/`，并更新 `packages/canvas/package.json` 的 `test` 脚本与互相引用路径。
3. 同步更新 `PROVENANCE.md` 与 `packages/canvas/check-verbatim.json` 路径，补齐漏登的自建前端文件，修复 `packages/canvas/check-provenance.mjs` 对 `已移除` 条目的校验。
4. 清理 4 处 S0-a 打包实验残留文件（`.hidden/dotfolder.txt`、`examples/ignored-by-gitattributes.txt`、`examples/included.txt`、`probes/subdir-demo/`）。

## 结果

### 实测结论

1. **`packages/canvas/src/` 业务域分层完成（实测）**：
   - `git mv` 迁移全部 54 个业务文件至 7 个领域子目录：`workspace/`（18）、`canvas/`（7）、`flow/`（5）、`board/`（7）、`inspector/`（7）、`review/`（6）、`agents/`（4）。
   - `packages/canvas/src/` 根目录仅余 `tokens.css`、`workspace.css`、`workspace.jsx` 与 8 个子目录（`ui/` + 7 个业务域目录）。
   - 已同步更新 `src/`、`audit/`、`e2e/`、`test/` 内部相对导入、静态资产相对路径（`../../assets/*.svg`）及 `audit/ui-boundary.mjs` 对 `flow/flow-links.css` 的 POSIX/Windows 统一路径白名单。
   - 经负责人确认，同步更新了两处跨目录直接导入旧平铺路径的语句：`examples/dense-v0/generate.mjs` 第 2 行（`../../packages/canvas/src/flow/flow-layout.mjs`）及 `packages/server/board-snapshots.mjs` 第 6–7 行（`../canvas/src/board/devices.mjs`、`../canvas/src/board/live-budget.mjs`），其余逻辑未动。
2. **`packages/canvas/e2e/` 与 `packages/canvas/audit/` 分层完成（实测）**：
   - 9 个审计/画廊脚本已 `git mv` 迁入 `packages/canvas/audit/`；`packages/canvas/e2e/` 保留 9 个常驻 E2E 脚本及 `cdp.mjs`、`fixtures/`、`live-boards-perf.mjs`；根目录 `package.json` 的 `test:e2e` 路径未改。
   - 已更新 `packages/canvas/package.json` 的 `test` 脚本为 `node audit/icon-source.mjs && node audit/ui-boundary.mjs && node --test test/*.test.mjs`，以及 `audit/`、`e2e/`、`test/icon-source.test.mjs` 的相互引用路径。
3. **来源登记与原样度清单同步通过（实测）**：
   - `packages/canvas/check-provenance.mjs` 增加对 `处理 === '已移除'` 的放行（要求目标为 `—` 并跳过本地哈希校验），保持 `/^(原样|改造|重写)$/` 正则不放宽。
   - `PROVENANCE.md` 已全部更新为迁移后的 `packages/canvas/src/<域>/...` 路径；经负责人确认，将 `src/scene-nav-icons.mjs` 的处理列规范化为 `改造`（保留 Lucide 映射说明），将前序已接入 `ui/` 且本次调整相对路径的 `src/inspector-panel.jsx` 与 `src/shortcut-tooltip.jsx` 由 `原样` 改为 `改造`，将误列的 `agent-presence.css` 修正为 `packages/canvas/src/ui/agent-presence.css`，并补齐 `tokens.css`、`ui/*` 及新增业务模块等自建前端文件。
   - `packages/canvas/check-verbatim.json` 全部路径已更新至新目录，未修改任何行号或剔除区间。
4. **S0-a 残留清理完成（实测）**：
   - 使用 `git rm` 删除 `.hidden/dotfolder.txt`、`examples/ignored-by-gitattributes.txt`、`examples/included.txt` 与 `probes/subdir-demo/`（含 `only-in-subdir.txt`、`orca-plugin.json`）；经负责人确认，同步移除 `.gitattributes` 第 2 行对应的 `examples/ignored-by-gitattributes.txt export-ignore`。
5. **全量构建、单测、来源检查与 9 套 E2E 全通（实测）**：
   - `npm run build`：exit 0。
   - `npm test`：exit 0（`@miyoo/schema` 43/43，`@miyoo/canvas` 图标/UI 静态边界双过 + 74/74，`@miyoo/server` 33/33，`@miyoo/mcp` 2/2）。
   - `node packages/canvas/check-provenance.mjs`：exit 0（沿用来源 35 项对应 34 个落地文件，自建 40 个前端文件，其余 4 个 `原样` 文件哈希一致）。
   - `MIYOO_HOME=/tmp/miyoo-e2e-home` 下独立端口逐一运行全部 9 套 E2E，全部 exit 0。

### 推测结论

- **真源对照哈希（推测）**：本次执行环境未提供外部「来源 app 目录」路径，未带参数运行 `node packages/canvas/check-provenance.mjs <来源 app 目录>` 与 `node packages/canvas/check-verbatim.mjs <来源 app 目录>`；基于 `PROVENANCE.md` 原有登记表与 `check-verbatim.json` 行区间未被修改，推测若提供原来源目录，其逐项校验仍将通过。
- **解耦词表检查（推测）**：本工作树未包含 `docs/local/decouple-words.txt`，运行 `npm run check:decoupled` 提示缺少词表而未做实际词表扫描；本次未引入任何外部项目词或旧路径，推测在配置词表后可通过。

## 证据

### 1. 构建、单测与来源核查（实测）

| 检查项 | 命令 | 退出码 | 关键输出 |
| --- | --- | --- | --- |
| 前端打包 | `npm run build` | `0` | esbuild 打包 `src/workspace.jsx` 至 `dist/workspace.js` 与 `dist/index.html` 成功 |
| 图标来源守卫 | `node audit/icon-source.mjs` | `0` | `实测 图标来源静态检查通过` |
| UI 静态边界守卫 | `node audit/ui-boundary.mjs` | `0` | `实测 组件与样式静态边界检查通过` |
| `@miyoo/schema` 单测 | `npm test` | `0` | 43/43 通过 |
| `@miyoo/canvas` 单测 | `npm test` | `0` | 74/74 通过 |
| `@miyoo/server` 单测 | `npm test` | `0` | 33/33 通过 |
| `@miyoo/mcp` 单测 | `npm test` | `0` | 2/2 通过 |
| 来源登记检查 | `node packages/canvas/check-provenance.mjs` | `0` | `本地来源登记覆盖全部落地文件（来源目录未提供），沿用来源 35 项对应 34 个落地文件，自建 40 个前端文件` |
| `audit/` 模块导入与画廊构建 | `import(...)` + `startGalleryServer()` | `0` | `audit/` 下全部模块可导入，画廊 `gallery-entry.jsx` 可由 esbuild 正常编译并服务 |

### 2. 全量 9 套端到端测试（实测，临时端口 + `MIYOO_HOME=/tmp/miyoo-e2e-home`）

| 序号 | 脚本 | 退出码 | 结果摘要 |
| --- | --- | --- | --- |
| 1 | `packages/canvas/e2e/edit.mjs` | `0` | 场景菜单、评审增删改、409 重放、撤销重做、右键菜单与窄屏抽屉全通过 |
| 2 | `packages/canvas/e2e/bridge.mjs` | `0` | 代理桥、CSP/沙箱/WebSocket、慢加载、冷/过期快照与 poster 回退全通过 |
| 3 | `packages/canvas/e2e/style-handoff.mjs` | `0` | 属性写盘、检查器、样式覆写/拒绝、网页标签、修改单导出与窄屏布局全通过 |
| 4 | `packages/canvas/e2e/annotations.mjs` | `0` | 聚簇拆分、键盘导航、附件/视频 206 与已处理标注同步消失全通过 |
| 5 | `packages/canvas/e2e/inspect-bridge.mjs` | `0` | 测量、点选归并/选父、同源子页样式/标注与 `x-anchor` 滚动跟随全通过 |
| 6 | `packages/canvas/e2e/agent-presence.mjs` | `0` | 多协作者光标/状态胶囊、跨场景平滑定位与 TTL/DELETE 回收全通过 |
| 7 | `packages/canvas/e2e/icon-motion.mjs` | `0` | 6 处状态控件在 `prefers-reduced-motion: reduce` 下直接切换通过 |
| 8 | `packages/canvas/e2e/drag-boards.mjs` | `0` | 画板拖动 181 帧 P95 16.7 ms、刷新、撤销重做、回弹与写入冲突通过 |
| 9 | `packages/canvas/e2e/motion-census.mjs` | `0` | 全部动效帧间隔普查项（含常规与 reduced-motion）与静态边界核查通过 |

### 3. 静态结构核查（实测）

- `packages/canvas/src/` 根目录仅含：`tokens.css`、`workspace.css`、`workspace.jsx`，以及 `agents/`、`board/`、`canvas/`、`flow/`、`inspector/`、`review/`、`ui/`、`workspace/` 共 8 个子目录。
- `.hidden/`、`examples/ignored-by-gitattributes.txt`、`examples/included.txt`、`probes/subdir-demo/` 均已从工作区与 Git 索引中移除。

## 未解决问题

- `check-provenance.mjs <来源 app 目录>`、`check-verbatim.mjs <来源 app 目录>` 及带词表的 `npm run check:decoupled` 因本工作树无外部来源目录与 `docs/local/decouple-words.txt` 尚未实跑，需在具备对应本机目录时补验。
