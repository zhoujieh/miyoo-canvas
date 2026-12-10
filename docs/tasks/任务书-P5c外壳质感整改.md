# 任务书：P5-c 外壳质感整改（执行者：Codex，分两段，段间有用户关口）

**选用**：codex / gpt-6.2-sol / high / 理由：跨外壳全部界面的样式体系重建，要在不破坏既有交互、原样度和 5 套端到端的前提下建立原语层并迁移；审美敏感，但判据已在规范与验收清单里写成可检查项，无需最高档。评审另派 claude（只读）做截图评分，见验收清单 §三。

## 目标与原因

用户实测 P5-a 的界面后明确不满意：纯原始组件拼凑，没有布局细节、信息层级与质感，信息多的场景尤其差。我实测（本机截图与样式表）确认的问题：

- 两块面板撑满约 880px 高却只有 3 行内容；项目名重复出现；左下角有无标签孤点；画布库默认水印 "React Flow" 露出；
- 连线标签是饱和紫底约 9px 白字，40% 缩放下标签与说明文字全部常显并重叠；
- 样式表里圆角写法 12 种、色值字面量 25 个、字号写法分散，只有极少项目级变量（**推测**：业务组件各自拿基础组件加内联样式拼，没有统一出口）；
- P5-a 任务书只写了风格形容词与槽位结构，没写层级、密度和空状态，也没有视觉验收，所以只验证了"功能在"。

本任务的目标：按 `docs/conventions/DESIGN.md` 建立项目级 token 与原语层，把外壳全部迁移上去，并通过 `docs/conventions/设计验收清单.md` 的三道关口。

## 必读

1. `docs/conventions/DESIGN.md`（规范本体，含信息密集场景规则）
2. `docs/conventions/设计验收清单.md`（密集夹具、截图状态清单（A 段 16 张，B 段 18 张）、运行时样式普查、评分表）
3. `docs/tasks/任务书-P5a框架重构与Stitch视觉升级.md`（外壳结构，不得破坏）
4. `packages/canvas/check-verbatim.json` 与 `docs/results/P4e缺口清单.md`（原样度登记，哪些不能改）

## 范围与环境

- **起点**：分支 `p5a-shell` 尖端 `ccd7a4d`。创建时用 `--worktree new-child --name p5c-polish --base-branch p5a-shell`，父项写主检出精确选择器 `id:11bf316a-aeaa-40ed-a54e-6e6e3ecdb952::/Users/vikes/Documents/code/miyoo-ux-canvas`。第一时间核对 `git rev-parse HEAD` 为 `ccd7a4d`，不符则停下汇报。
- 分支名：若 Orca 生成了带人名前缀的分支，首次提交前 `git branch -m p5c-polish`；推送 `git push -u origin p5c-polish`；不动 `main`，不强推。
- **允许改**：
  - `packages/canvas/src/`（含新建 `tokens.css`、`ui/` 原语目录）
  - `packages/canvas/e2e/`（新增 `design-census.mjs`、`design-screens.mjs`，既有脚本只适配选择器，不得削弱断言）
  - `packages/canvas/test/`、`packages/canvas/dist/`
  - `packages/canvas/design-exemptions.json`（新建）、`packages/canvas/check-verbatim.json`（仅行号变动时同步）
  - `examples/dense-v0/`（新建密集夹具）
  - `docs/results/P5c结果.md`（新建）
- **不许碰**：`packages/server/`、`packages/schema/`、`packages/mcp/`、`mcp/`、`worker/`、`probes/`、`examples/schema-v0/`、根 `package.json`、`package-lock.json`、`packages/canvas/package.json`（**不新增 npm 依赖**）、`docs/` 下除 `docs/results/P5c结果.md` 外的一切、`CLAUDE.md`、`AGENTS.md`。
- **原样迁移范围不动**：页面内桥与样式查看叠层（紫色虚线、测量叠层）、评审标注钉的蓝色与非对称圆角、已登记的行为块。它们只登记进 `design-exemptions.json`，写明来源与原因。

## 第一段（A）：地基与一个竖切面，完成后停下等用户关口

1. **token**：把 `DESIGN.md` 的 `colors`、`typography`、`rounded`、`spacing`、`motion` 落成 `packages/canvas/src/tokens.css` 的 CSS 变量（命名与 `DESIGN.md` 一致）。外壳样式只读变量，不写字面量。
2. **原语层** `packages/canvas/src/ui/`：`Panel`、`PanelHeader`、`SectionHeader`、`ListRow`、`Field`、`Pill`、`EdgeLabel`、`ToolCapsule`、`ToolButton`、`Segmented`、`EmptyState`。内部可以用 `@astryxdesign/core` 的零件，但对业务组件只暴露原语；**业务组件不得再直接拼基础组件加内联样式**。
3. **密集夹具** `examples/dense-v0/`：满足验收清单 §一的数量要求，确定性生成（给出生成脚本放 `examples/dense-v0/README.md` 里说明，脚本本身不入库，或放在允许改的路径内），能被 `npm start -- --project examples/dense-v0` 打开，且通过 schema 校验。
4. **普查与截图脚本**：`design-census.mjs`（按验收清单 §二）与 `design-screens.mjs`（A 段 16 张、B 段 18 张截图，输出到系统临时目录并打印路径，不入库）。
5. **竖切面**：迁移「左侧场景导航 + 右侧空状态面板 + 连线标签 + 去水印 + 状态栏孤点」这五处到原语与 token，并实现概览档的密度切换（缩放 < 60% 隐藏标签与副标题）。
6. **基线数据**：在迁移前的 `p5a-shell` 尖端先跑一遍普查与截图，数据写入结果文档「整改前」一节，作为对照。

**A 段验收**
- `npm test` 全绿；`npm run test:e2e` 五套全过；`check-verbatim.mjs` 通过。
- `node packages/canvas/e2e/design-census.mjs` 对 S1、S2、S7 三个状态：竖切面涉及的区域无违例，其余区域的违例数如实列出（A 段不要求全清）。
- 截图中 S1、S2、S7 已体现新样式，其余是旧样式，截图路径在汇报里给出。
- `git diff --stat` 只在允许的路径内；`package.json` 与 lock 无变化。

**A 段结束时**：提交、推送，用 `worker_done` 汇报并**停止**。不要自行继续 B 段。Claude 评审、用户看 S1、S2、S7 后，通过 `send` 通知继续。

## 第二段（B）：全面迁移与三道关口（收到继续通知后才做）

1. 迁移剩余界面：检查器（分组折叠、双列、改动标记、仅看已改动）、修改单（按元素分组、旧值到新值、吸底操作）、评审列表（统一行结构、筛选 `Segmented`、状态与元信息）、右侧工具胶囊（三组、统一图标尺寸与描边、悬停提示含快捷键）、状态栏、所有弹窗与菜单。
2. 连线：改圆角折线，标签用 `EdgeLabel`，碰撞时让位，概览档隐藏；**不穿过无关画板属尽力而为**，做不到的情况在结果文档列出，不为此改画布库。
3. 列表分组带计数、可折叠、组头吸顶，折叠状态记在本机；超过 100 行的虚拟滚动**本期不做**，在结果文档里记为遗留。
4. 全部普查违例清零，或进入 `design-exemptions.json` 并写明原因与来源。
5. 补单测：密度档切换逻辑、折叠状态记忆、改动标记计算。

**B 段验收**（全部为命令与期望）
| 检查 | 命令 | 期望 |
| --- | --- | --- |
| 单测 | `npm test` | 全绿，用例数不少于 A 段结束时 |
| 端到端 | `npm run test:e2e` | 五套全过；既有断言无删减（`git diff` 可核） |
| 原样度 | `node packages/canvas/check-verbatim.mjs` | 通过，行为块仍 ≥ 90% |
| 运行时样式普查 | `node packages/canvas/e2e/design-census.mjs --strict` | 退出码 0，8 个状态 × 2 个视口全部通过 |
| 截图 | `node packages/canvas/e2e/design-screens.mjs` | 生成 18 张，路径写进汇报 |
| 范围 | `git diff --stat p5a-shell...HEAD` | 只在允许的路径内，无新依赖 |

## 评审与关口（Claude 负责，不是 Codex 的任务）

B 段汇报后：Claude 跑上表命令；另派一个 claude 只读 agent 按验收清单 §三打分，写 `docs/results/P5c视觉评审.md`；最后给用户看 S1、S2、S4、S6 四张图。**未经用户过目，不并入 `main`。**

## 约束

`CLAUDE.md`「共同约束」全部适用。本次特有：

- 不得为了过普查而放宽阈值或扩大豁免；阈值只能由规范改。
- 发现规范有缺口或与原样度冲突时，停下用 `ask` 汇报，不自行取舍。
- 画布库去水印前，先 `npm view` 核对其许可证对隐藏署名的要求，结论写进汇报；不明确就保留水印并上报。
- 不用 heredoc；多行内容用文件工具写。
- 结论标注实测或推测：普查数字与命令结果是实测；"看起来更好"不是结论，不写。

## 产出

结果写入 `docs/results/P5c结果.md`：整改前后普查对照、原语清单、豁免清单（含来源）、未做与遗留、命令输出摘要。提交到 `p5c-polish` 并推送，标题简短中文，末尾加 `Co-Authored-By: <你自己的模型名> <noreply@anthropic.com 或对应地址>`。
