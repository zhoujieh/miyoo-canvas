# P5-c 外壳质感整改结果

A 段交付，起点 `p5a-shell` 的 `ccd7a4d`。等待负责人评审与用户确认后进入 B 段。

## 整改前

- **实测**：从 `ccd7a4d` 的源码在临时目录构建旧界面，用最终夹具和同一版普查脚本测得 8 个状态 × 2 个视口。旧界面在 S1 收起导航时同时收起叠层，截图保留该行为，S2 可见旧连线标签。
- **实测**：S7 的 1440×900 视口中，左栏和右栏均为 780px 高。1024×720 视口中两栏均为 600px 高。S2 的 1440×900 视口中测到 1 处连线标签与画板重叠。
- **实测**：[整改前截图目录](/var/folders/0t/zlv7qkpd72jcxwdh_9kkrcmw0000gn/T/miyoo-design-screens-V9V0mh) · [整改前普查 JSON](/var/folders/0t/zlv7qkpd72jcxwdh_9kkrcmw0000gn/T/miyoo-design-census-b72pAo/design-census.json)

## A 段整改后

- **实测**：S1、S2、S7 的导航、右栏空状态、连线标签、画板标题和连接状态区域在两个视口中均为 0 条违例，画布水印已隐藏。S1 在 35% 缩放只收起导航，连线保留，悬停显示标签。S2 在 80% 缩放显示中性标签与副标题。导航默认 240px，右栏默认 280px。S7 左栏高 96px，右栏高 124px。
- **实测**：三个状态中，每个视口剩余违例均来自 A 段之外的外壳，包括 1 处字号、68 处颜色属性和 15 处间距。间距分母按视口全量非零有效属性统计，15 处均超过各对应状态的 5% 阈值。

下表每组数字依次为字号、字重、圆角、颜色、间距、对比度、文字层级、面板高度、标签重叠的违例计数。颜色和间距按属性计数，面板高度和文字层级按面板计数。

| 状态 | 视口 | 整改前 · 实测 | A 段后 · 实测 |
| --- | --- | --- | --- |
| S1 | 1440×900 | 21 / 0 / 15 / 186 / 94 / 0 / 0 / 0 / 0 | 1 / 0 / 0 / 68 / 15 / 0 / 0 / 0 / 0 |
| S1 | 1024×720 | 21 / 0 / 15 / 186 / 94 / 0 / 0 / 0 / 0 | 1 / 0 / 0 / 68 / 15 / 0 / 0 / 0 / 0 |
| S2 | 1440×900 | 49 / 0 / 31 / 357 / 119 / 0 / 0 / 0 / 1 | 1 / 0 / 0 / 68 / 15 / 0 / 0 / 0 / 0 |
| S2 | 1024×720 | 35 / 0 / 20 / 262 / 79 / 0 / 0 / 0 / 0 | 1 / 0 / 0 / 68 / 15 / 0 / 0 / 0 / 0 |
| S7 | 1440×900 | 13 / 0 / 9 / 181 / 26 / 0 / 1 / 2 / 0 | 1 / 0 / 0 / 68 / 15 / 0 / 0 / 0 / 0 |
| S7 | 1024×720 | 13 / 0 / 9 / 181 / 26 / 0 / 1 / 2 / 0 | 1 / 0 / 0 / 68 / 15 / 0 / 0 / 0 / 0 |

- **实测**：[A 段 16 张截图目录](/var/folders/0t/zlv7qkpd72jcxwdh_9kkrcmw0000gn/T/miyoo-design-screens-SoTqR3) · [A 段普查 JSON](/var/folders/0t/zlv7qkpd72jcxwdh_9kkrcmw0000gn/T/miyoo-design-census-8m8NKS/design-census.json)
- **实测**：密集夹具包含 14 个画板、3 个承载画板的组、21 条连线和 10 个标签。场景目录有三组和 18 个入口，包含长名称。36 条标注包含已处理、未处理、附件及长文本。S5 从真实检查器录入 25 项修改，覆盖 6 个元素。S6 维持当期口径，展示所选画板的 30 条未处理标注。S8 通过真实 Presence 接口展示 3 个协作光标。

## 项目级样式与原语

- **实测**：`packages/canvas/src/tokens.css` 落地颜色、字体、圆角、间距和动画，使用更新后的 `text-tertiary` 值 `#6B6B74`。导航、右栏空状态、连线和连接状态通过项目级样式消费 token。
- **实测**：`packages/canvas/src/ui/` 提供 `Panel`、`PanelHeader`、`SectionHeader`、`ListRow`、`Field`、`Pill`、`EdgeLabel`、`ToolCapsule`、`ToolButton`、`Segmented`、`EmptyState`。`Field`、`ToolCapsule`、`Segmented` 已建立，业务入口迁移安排在 B 段。
- **实测**：左上及导航自身按钮只控制导航。原 `⌘.` 与画布 Tab 快捷键继续控制叠层。导航分组吸顶并可折叠，分组折叠状态暂存当前会话组件。

## 原样度与署名

| 登记 | 原因与来源 |
| --- | --- |
| 评审标注钉与聚合钉 | 保留蓝色、非对称圆角和序号样式。来源为 `P4e缺口清单.md` §二 B3、B4 与设计规范 Colors、Shapes |
| 页面内悬停及测量叠层 | 保留紫色虚线和测量样式。来源为 `check-verbatim.json` A1、A2 与 `P4e缺口清单.md` §一。普查范围止于页面 iframe |

- **实测**：`npm view @xyflow/react@13.0.3 license repository.url` 返回 MIT。安装包的 `LICENSE` 要求保留版权及许可文本。使用 React Flow 的 `proOptions.hideAttribution` 关闭页面标记，构建输出 `workspace.css` 保留完整 MIT 声明。[上游署名与支持说明](https://github.com/xyflow/xyflow#attribution-and-support) · [上游 API](https://reactflow.dev/api-reference/types/pro-options)

## 命令验收

| 命令 | 实测结果 |
| --- | --- |
| `npm test` | 83 条通过。Schema 43、Canvas 13、Server 25、MCP 2 |
| `npm run test:e2e` | 根脚本实际串行执行 6 套 CDP（编辑、页面桥、样式交接、标注、检查桥、协作），全部通过，既有断言保持原样 |
| `node packages/canvas/check-verbatim.mjs <来源 app 目录>` | 退出 0，25 个行为块均达 90%，最低 90.00%，24 个适配块。脚本要求显式来源目录 |
| `node packages/schema/src/cli.mjs examples/dense-v0` | 退出 0。未配本机服务只产生 `LOCAL_PROFILE_MISSING` 提示 |
| `npm start -- --project examples/dense-v0 --port 0` | 密集夹具可打开，`/api/canvas` 200 |
| `node packages/canvas/e2e/design-census.mjs S1 S2 S7` | 退出 0，6 个状态的 A 段区域均无违例 |
| `node packages/canvas/e2e/design-screens.mjs` | 退出 0，16 张截图 |
| `git diff --check` 与锁文件差异核对 | 通过。根及 Canvas 依赖清单、锁文件无变化 |
| `npm run check:decoupled` | 补充检查，退出 1。本工作树缺少可信本机词表 `docs/local/decouple-words.txt` |

## 遗留

- **实测**：A 段保留既有曲线路由，S1 仍可见跨画板的走线。B 段处理圆角折线、密集标签相互避让、检查器及修改单、评审筛选、工具胶囊与弹窗迁移，以及折叠状态本机记忆。
- **实测**：A 段 S4 每视口一张，S6 仍用现有未处理列表。全状态严格普查、18 张 B 段截图和独立评审留在用户关口之后。
- **实测**：超过 100 行的虚拟滚动本期未实现。
