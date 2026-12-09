# P5-c 外壳质感整改结果

P5-c 从 `p5a-shell` 的 `ccd7a4d` 起步。A 段通过关口后，B 段完成外壳迁移与本机自检，交负责人独立评审。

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

- **实测**：A 段保留的曲线路由、外围样式与检查器等问题见下方 B 段验证。
- **实测**：超过 100 行的虚拟滚动本期未实现。

## B 段交付

- **实测**：连线按画板相对位置从四侧候选入口选出短路径，优先采用避开画板的候选路线，转角半径上限为 8px。按当前缩放为标签分配空位，概览默认收起标签并保留悬停。密集夹具全景 21 条边逐条核对，路由器报告穿过无关画板的边为 0 条，S1、S2 截图未见标签、画板相互覆盖，S1、S2、S3 双视口中标签重叠数为 0。
- **实测**：S4a 展开六组，S4b 默认展开布局、排版。两态都录入一个真实改动，验证分组计数与字段圆点。分组折叠状态用本机存储，`仅看已改动` 仅展示包含改动的组和字段。S5 保留 6 个元素、25 项修改及吸底的复制和下载操作。
- **实测**：评审范围沿用所选画板，默认未处理，切换到全部与已处理仍能打开对应标注。S6 用真实筛选核对全部 36 条、未处理 30 条、已处理 6 条，并恢复到未处理态截图。
- **实测**：S7 的右栏宽 280px、高 128px，面板右缘至工具胶囊左缘为 8px。现状和提示分别使用正文次色和小字元信息色。S8 保留三个协作光标及状态栏入口。

### 外壳原语核对

| 界面 | 原语及项目控件 |
| --- | --- |
| 项目入口、场景导航 | Pill、ToolButton、Panel、PanelHeader、SectionHeader、ListRow |
| 顶部标签、Markdown 与网页标签 | 胶囊外观、Button、IconButton、DropdownMenu、TextInput、TextArea、Markdown |
| 右侧工具、底部缩放与撤销、连接状态 | ToolCapsule、ToolButton、Pill、Button、IconButton、DropdownMenu、Tooltip |
| 画板属性、样式检查器、样式变量 | Panel、PanelHeader、SectionHeader、EmptyState、TextInput、NumberInput、Selector、Segmented、Popover |
| 修改单侧栏与查看、导出弹窗 | Panel、PanelHeader、SectionHeader、EmptyState、Segmented、Dialog、TextInput、按钮与差异行 |
| 评审列表、详情及附件 | Panel、PanelHeader、Segmented、ListRow、EmptyState、Card、TextArea、Dialog、AlertDialog、Popover |
| 预览、快捷键、上下文菜单及提示气泡 | Dialog、DialogHeader、ContextMenu、DropdownMenu、Popover、Tooltip |
| 多 Agent 状态栏与连线 | Pill、Button、Tooltip、EdgeLabel |

**实测**：外壳 JSX 从项目 `ui/` 导入 Astryx 控件适配，主题、菜单与布局的项目样式集中在 `ui/` 和 token 样式中。画板、光标、拖拽、标注坐标和颜色取样仍使用运行时数据。本次未扩大设计豁免。

### 普查前后对照

下表是双视口原始发现合计。整改前的 S4 是当时的单一检查器状态。B 段拆成 S4a、S4b，两态各验收双视口。

| 状态 | 整改前 · 实测 | B 段后 · 实测 |
| --- | ---: | ---: |
| S1 | 632 | 0 |
| S2 | 953 | 0 |
| S3 | 715 | 0 |
| S4 | 1868 | S4a 0，S4b 0 |
| S5 | 692 | 0 |
| S6 | 1234 | 0 |
| S7 | 464 | 0 |
| S8 | 1016 | 0 |

### B 段命令验收

| 命令 | 实测结果 |
| --- | --- |
| `npm test` | 87 条通过，比 A 段多 4 条 |
| `npm run test:e2e` | 仓库脚本实际包含六套端到端，全部通过，既有断言保留。测试先等待缩放后的浮动控件可点，再按真实坐标点击，并展开默认收起的属性组 |
| `node packages/canvas/check-verbatim.mjs <来源 app 目录>` | 退出 0，25 个行为块全部 ≥ 90%，仅同步宿主适配块目标行号 |
| `node packages/canvas/e2e/design-census.mjs --strict` | 18 个状态与视口组合全部通过，包含 S4 的两个视图 |
| `node packages/canvas/e2e/design-screens.mjs` | 输出 18 张截图 |
| `git diff --stat p5a-shell...HEAD` | 仅在任务书允许路径，依赖清单和锁文件无变化 |

- **实测**：[B 段严格普查 JSON](/var/folders/0t/zlv7qkpd72jcxwdh_9kkrcmw0000gn/T/miyoo-design-census-0QP700/design-census.json) · [B 段 18 张截图](/var/folders/0t/zlv7qkpd72jcxwdh_9kkrcmw0000gn/T/miyoo-design-screens-05pHZq)

### 启动验收副本

在 `p5c-polish` 工作树运行。预览写入临时项目副本，仓库夹具保持干净。

```sh
npm start -- --project /var/folders/0t/zlv7qkpd72jcxwdh_9kkrcmw0000gn/T/miyoo-p5c-preview.45Oct5D48d/dense-v0 --port 0
```

### B 段遗留

- **推测**：包含互相遮挡或没有相邻空白的画板布局仍可能无法完全避免穿板。若没有可用区域，算法保留走线，允许隐藏无法放置的标签。密集夹具未测得此类边。
- **实测**：补充的解耦词表检查仍缺本机词表。独立截图评分与用户终验由负责人执行。
