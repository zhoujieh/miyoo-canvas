# 文档目录与管理规则

本文件是 `docs/` 根目录的**唯一文件**，承载整个仓库的文档地图、二维分类白名单、唯一真相源（SSOT）与日常管理规则。`docs/` 下其余所有文档一律进入对应的分类子目录。

---

## 1. 唯一真相源矩阵（SSOT）

每个问题只允许一份主文档；其余文档只做路径引用，不抄录全文。

| 要回答的问题 | 唯一真相源 |
| --- | --- |
| 协作分工、派发 Worker、验收与共同约束 | 仓库根 [`AGENTS.md`](../AGENTS.md)（`CLAUDE.md`、`GEMINI.md` 仅为指针） |
| 文档分类、归属与生命周期规则 | 本文 `docs/README.md` |
| 全场景命名规范（分支/PR/提交/文档/代码/协议/MCP/插件） | [`docs/conventions/命名规范.md`](conventions/命名规范.md) |
| 分支、工作树、常驻预览与回收 | [`docs/conventions/分支与工作树管理约定.md`](conventions/分支与工作树管理约定.md) |
| 产品定位、技术路线、架构决策与总阶段计划 | [`docs/plan/方案v5.md`](plan/方案v5.md) |
| 描述文件 Schema v0 规格 | [`docs/plan/schema/schema-v0.md`](plan/schema/schema-v0.md) |
| 画布外壳视觉规范与 Token | [`docs/conventions/canvas/DESIGN.md`](conventions/canvas/DESIGN.md) |
| DESIGN.md 的收录范围、改动流程与篇幅上限 | [`docs/conventions/canvas/DESIGN维护规则.md`](conventions/canvas/DESIGN维护规则.md)（变更历史见同目录 `DESIGN变更记录.md`；拆分方案见 [`docs/plan/canvas/DESIGN拆分方案.md`](plan/canvas/DESIGN拆分方案.md)） |
| 组件库三层结构、原语一览与新增界面清单 | [`docs/conventions/canvas/组件库与设计规范索引.md`](conventions/canvas/组件库与设计规范索引.md) |
| 设计验收三道关口、状态清单与普查指标 | [`docs/conventions/canvas/设计验收清单.md`](conventions/canvas/设计验收清单.md) |
| 代码借用登记与原样度守卫 | 仓库根 [`PROVENANCE.md`](../PROVENANCE.md)、`packages/canvas/check-verbatim.json` |

---

## 2. 二维目录结构（文档角色 × 大模块）

目录按**第一维「文档角色」× 第二维「大模块」**组织：

```text
docs/
├── README.md                  # 本文件（docs/ 根目录唯一文件）
├── plan/                      # 方案与规格：当前有效的设计与口径
│   ├── 方案v5.md              # 跨模块总纲放角色根
│   ├── canvas/                # 画布框架、界面层级等模块方案
│   ├── schema/                # 描述文件 Schema 规格
│   ├── server-bridge/         # （按需）本地服务与页面内桥方案
│   └── runtime-mcp/           # （按需）插件外壳与 MCP 接入方案
├── conventions/               # 长期生效的规范与治理约定
│   ├── 分支与工作树管理约定.md # 工程治理放角色根
│   ├── 命名规范.md            # 全场景命名规范放角色根
│   └── canvas/                # DESIGN.md、DESIGN维护规则.md、DESIGN变更记录.md、组件库与设计规范索引.md、设计验收清单.md
├── tasks/                     # 给 Worker 的一次性任务书
│   ├── canvas/
│   ├── server-bridge/
│   ├── schema/
│   └── runtime-mcp/
├── results/                   # 实测汇总、独立评审与核查（只存 .md，不存截图）
│   ├── canvas/
│   ├── server-bridge/
│   ├── schema/
│   └── runtime-mcp/
└── local/                     # 私有补充（.gitignore，永不入库，严禁改动或公开引用）
```

### 大模块白名单（与 4 个 `packages/*` 一一对应）

| 模块目录 | 对应代码域 | 归属内容 |
| --- | --- | --- |
| *(角色根)* | 全局 / 跨模块 | 总方案、全局工程治理、跨模块全仓合流与评审 |
| `canvas/` | `packages/canvas/` | 画布渲染、画板交互、连线与布局、外壳 UI / 设计规范 / 组件库 / 动效、协作光标展示、视觉评审与普查、S1 渲染选型探针 |
| `server-bridge/` | `packages/server/` | 本地画布服务、反代注入、页面内桥（`bridge.js`）、元素样式检查与修改单、评审媒体、实时快照、S1d 站点探针 |
| `schema/` | `packages/schema/`、`examples/` | 描述文件 Schema 规格、校验器、原子存储、示例与密集夹具 |
| `runtime-mcp/` | `packages/mcp/`、`worker/`、`orca-plugin.json`、`scripts/` | Orca 插件壳、MCP 服务、接入闭环（初始化/说明书/预览登记）、演示命令、S0 探针 |

**归属规则**：
1. **白名单准入**：二级模块目录只允许上述 4 个名称；确需新增模块时，须先更新本表。
2. **单一归属**：一份文档只属于一个目录，不放副本。跨模块任务以**主设计责任模块**为准；仅真正的全仓级方案或全局治理文档留角色根。
3. **同阶段对齐**：同一阶段的任务书与结果文档落入相同的模块目录（如 `tasks/runtime-mcp/` ↔ `results/runtime-mcp/`）。

---

## 3. 文档管理硬规则

遵循本仓「规则只留有全局收益的部分，不与 Orca 设置重叠」原则，只保留以下 6 条硬规则：

1. **写入权边界（与 `AGENTS.md` 对齐）**
   - **负责人**维护 `docs/README.md`、`plan/`、`conventions/`、`tasks/` 及根目录规则文件，纯文字改动可直接提交到 `main`（提交时按路径 `git add`，不碰工作区里的业务代码改动）。
   - **Worker** 仅在任务书明确要求时写入 `docs/results/<模块>/`；**只读独立评审禁止写或新建任何文件**，结论随 `worker_done` 回报，由负责人决定是否落盘。
   - `docs/local/` 永不入库（`.gitignore` 与 `scripts/check-decoupled.mjs` 依赖它），禁止移出或取消忽略。

2. **阶段编号全局唯一（严禁撞号）**
   - `S<n>`（探针）与 `P<n>`（产品阶段）全仓**全局单调递增且唯一**，不按模块重新编号。
   - 同一阶段内的并行或分步子项加小写字母后缀：`P<n>a`、`P<n>b`、`P<n>c`。
   - 新建任务书前必须先核对 `docs/tasks/` 下已有最大编号，严禁两个不同主题共用同一编号。

3. **内容格式与真实性底线**
   - **任务书**必须具备 `AGENTS.md` 规定的 6 项（选用、目标与为什么、范围、约束、验收标准、产出位置），**禁止引用本机临时路径**（如 `/private/tmp/...`）。
   - **结果文档**统一四段式：**任务 → 结果 → 证据 → 未解决问题**。
   - 所有文档的技术结论必须明确标注 **实测**（本机命令或文件直接验证）或 **推测**（据文档或旁证推断）。

4. **二进制媒体资产红线（截图/录屏不入库）**
   - 验收截图、对比图、动效录屏等二进制资产**禁止提交进 git 仓库**（避免撑大仓库体积并污染 Orca 插件安装包）。
   - E2E 与设计验收截图脚本统一输出到仓库根 `.artifacts/shots/<阶段小写>/`（已被 `.gitignore` 忽略），供本地验收与人工查看；需跨机留档的里程碑截图放仓库外或 Release/PR 附件。

5. **生命周期与滞后清理**
   - `plan/` 与 `conventions/` 遵循**改口径即同步**：规则或架构变化时就地更新，失效条款当场标注替代处或删除，不允许新旧口径并存打架。
   - `tasks/` 与 `results/` 在阶段合入后保持**只读不改**；当单个模块下文件数超过 25 份或打里程碑标签（`v0.0.<n>`）时，可将已完成的历史阶段整体归档至该模块下的 `archive/` 子目录。

6. **搬迁与解耦卫生**
   - 任何文档重命名或目录迁移，必须同步修正全仓路径引用（`AGENTS.md`、`README.md`、`docs/` 内部及代码注释/配置）。
   - 所有入库文档须通过 `npm run check:decoupled` 检查，不得包含旧项目词表、内部域名或他人密钥/Cookie。
