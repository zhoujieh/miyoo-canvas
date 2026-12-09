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

## C 段返工

B 段独立评审为 8/12，概览重叠触发否决。C 段按更新后的规范与 12 个状态验收。

| 项 | 实测整改与截图证据 |
| --- | --- |
| 1 评审列表 | S6 两种视口恢复每行序号、作者、相对时间，附件显示回形针和数量。筛选显示全部 36、未处理 30、已处理 6。状态图标只出现在全部列表，未处理条目沿用画布标注编号。 |
| 2 连线 | S1 的「电子发票」标题旁已空出。避障框包含画板标题区，密集夹具的 21 条边无穿板，水平段无共线重叠。S2、S3 标签用独立上层渲染，只在没有其他走线经过且有足够长度的自身线段上显示。新增的压标题、压他线标签检查均为 0。 |
| 3 修改单侧栏 | S5a 中属性名独占一行，旧值、箭头和完整新值允许换行。颜色项保留原始值并展示 12px 色样。 |
| 4 检查器标题 | S4a、S4b 标题显示「商品和配送」，次行等宽灰字为 `p · #detail-1`。关闭按钮在标题同行最右，重做入口移至第二行。S4c 核对独立的画板属性面板。 |
| 5 组头层级 | S4a、S4b 组头为 label 加 text-secondary，字段标签为 caption 加 text-tertiary。S5b 元素标题展示名称，旁边的标签与选择器使用等宽字。 |
| 6 修改单弹窗 | S5b 的属性列约 96px，旧值、箭头、新值并排靠拢。关闭标题区域的重复分隔。 |
| 7 改动标记 | S4a、S4b 的字号改动圆点位于输入区域左缘内，重置悬停或键盘聚焦时在右侧出现。内边距的重置避开双列与 CSS 模式切换按钮。 |
| 8 空项目 | S7 画布中央显示空态及下一步，空修改单的两个按钮均禁用。 |
| 9 协作者 | S8 两种视口实际投影三个协作者，标签与可见标注钉无重叠，标注钉仍在上层。未匹配色板的外部颜色按协作者身份稳定分配。 |
| 10 交互细节 | S1 左缘不再显示无标签箭头，原贴边与键盘入口保留，互动时出现「场景目录」提示。S4a、S4b 用 Segmented 切换字段。S6 作者入口有「设置评论作者」悬停提示。S9 先实测鼠标悬停工具显示 `C`，再悬停评审行显示操作，截图由工具键盘焦点保留提示。 |

**实测**：协作者色板的六色及换算色相为 `#858C3A` 65.12°、`#66852E` 81.38°、`#4F8A34` 101.16°、`#377837` 120.00°、`#3E4B94` 230.93°、`#6365AD` 238.38°。均避开五个语义色各 ±25°。

### 标注端到端复现与根因

**实测**：从三个提交分别导出到独立临时目录。每个目录先运行 `npm run build`，再分别运行 `node packages/canvas/e2e/annotations.mjs` 三次，使用同一安装依赖。

| 提交 | 通过 | 失败位置 |
| --- | ---: | --- |
| `ccd7a4d` | 3/3 | 本机这一组未复现，负责人另有该提交的超时复现 |
| `d770624` | 1/3 | 两次均为第 332 行 |
| `7e9ca7c` | 2/3 | 本机一次在第 215 行。负责人复跑 0/4，均在第 332 行，两处都在点击关闭后等待浮层消失 |

**实测**：在刚构建的 A 段快照额外记录真实点击目标。失败时原坐标最终命中「在画板上标注 确认订单」，同一点击路径命中「关闭标注」的两次均成功。失败时点击后的开放对话框数为 0。现象在独立重建后复现，已排除旧构建产物作为这次复现的原因。

**推测**：删除后浮层尺寸与锚点位置重算，使得脚本提前取得的坐标落到下方画板。磁盘回收成功与关闭动画结束之间也没有顺序保证。**实测**：修复脚本先等待确认对话框关闭，再于鼠标移动后的下一次绘制检测命中真实关闭按钮，随后真实点击。两个关闭场景仍断言浮层消失。

### C 段命令验收

| 命令 | 实测结果 |
| --- | --- |
| `npm test` | 88 条通过，Schema 43、Canvas 18、Server 25、MCP 2 |
| `npm run build && npm run test:e2e`，第一轮 | 六套退出 0，含标注关闭回归 |
| `npm run test:e2e`，第二轮 | 连续第二轮六套退出 0，根脚本先重建 |
| `node packages/canvas/check-verbatim.mjs <来源 app 目录>` | 25 个行为块全达标 |
| `node packages/canvas/e2e/design-census.mjs --strict` | 24 个组合零违例，阈值和豁免维持 |
| `node packages/canvas/e2e/design-screens.mjs` | 12 个状态各两视口，24 张 |
| `git diff --stat 7e9ca7c...HEAD` | 仅 Canvas、验收脚本及结果文档路径，依赖清单和锁文件无变化 |

[历史复跑日志](/var/folders/0t/zlv7qkpd72jcxwdh_9kkrcmw0000gn/T/p5c-history.3chMLTTf1D) · [端到端第一轮](/tmp/miyoo-p5c-c-final-e2e-1.log) · [端到端第二轮](/tmp/miyoo-p5c-c-final-e2e-2.log) · [严格普查 JSON](/var/folders/0t/zlv7qkpd72jcxwdh_9kkrcmw0000gn/T/miyoo-design-census-168rGz/design-census.json) · [24 张截图](/var/folders/0t/zlv7qkpd72jcxwdh_9kkrcmw0000gn/T/miyoo-design-screens-B5QS2p)

在 `p5c-polish` 启动已校验的独立夹具副本：

```sh
npm start -- --project /var/folders/0t/zlv7qkpd72jcxwdh_9kkrcmw0000gn/T/miyoo-p5c-c-preview.ogeAslokoe/dense-v0 --port 0
```

### C 段未做与遗留

- **实测**：虚拟滚动仍为后续事项。独立截图评分与用户终验待负责人执行。
- **推测**：拥挤布局中可能没有标签可用的独占线段，此时路由保留，标签让位。密集夹具当前已验证的标题与标签没有被连线压过。
