# 任务书：P4-e 页面内桥「样式查看」原样迁移与标注补齐（执行者：Codex）

**选用**：codex / gpt-6.2-sol / xhigh / 理由：要把一千多行的页面内桥原样迁进 `miyoo-bridge/1`，同时不能削弱帧级口令鉴权、`CSS.supports` 校验与沙箱 `null` 来源兼容；涉及跨源消息、事件拦截与安全边界，一次做错代价大。

## 目标与原因

用户的原话：「属性样式查看的全部交互都没有按照原画板里我已经优化好的完整迁移过来」「标注的功能也都是缺斤少两」。逐文件对读后（见 `docs/results/P4e缺口清单.md`），缺口主体在**页面内桥**：原版 1321 行，本仓 504 行，测量叠层、悬停高亮、点选归并与选父、画布输入隔离、键盘转发、嵌套 iframe、样式再对账、顶层弹窗提升均未迁。

**这次的做法与前几轮相反：不是「参考原版去重写」，而是「以原版代码为底原样拷贝，只在清单内允许的地方改」。** 原版已经调好的，一行一行搬，不重新设计。

## 为什么前几轮没拦住（执行者须知，避免重蹈）

1. 任务书写成「改造 / 去耦重写」，执行时就是重写。
2. 功能清单是规划者读源码后列的，没列到的整块丢失。
3. 验收只看端到端断言通过与来源哈希登记，没人拿原版行为逐项比对。

本任务因此加两道机械关口：**原样度检查脚本**（验收 2）与**逐块对照表**（验收 3）。

## 范围与环境

- 分支：当前工作区 `p4-bridge`（基线含本任务书提交）。分多次提交到 `p4-bridge` 并推送 `origin p4-bridge`，不动 `main`，不强推。
- 原画板只读参考目录：路径见本机 `docs/local/p4c-source.txt`（已忽略）。**严禁修改原目录内任何文件**；**严禁把原目录绝对路径或旧项目词表写入任何已跟踪文件**。
- 允许改：`packages/server/bridge.js`、`packages/server/test/`、`packages/canvas/`、`PROVENANCE.md`、`README.md`、`.gitignore`、根 `package.json`（仅 `scripts`）。
- 不许碰：`docs/`、`packages/schema/`、`packages/server/proxy.mjs`、`packages/server/server.mjs`、`packages/server/edits.mjs`、`packages/server/project.mjs`、`probes/`、`worker/`、`lib/`、`mcp/`、`server/probe-server.mjs`、`orca-plugin.json`、`examples/`、`package-lock.json`。
- 依赖：**不新增任何 npm 依赖**。
- 先读 `CLAUDE.md` 与 `AGENTS.md`，全部「共同约束」适用。

## 原样拷贝规则（本任务的核心）

1. **以原版函数为单位拷贝**，保持原文（含变量名、常量、分支顺序、注释的含义）。不许「顺手整理」「换种写法」「按现有风格重排」。
2. 只允许下列四类改动，每处都要在对照表里写明类别：
   - **词汇**：旧项目名称、路径、内网域名、专属全局变量/属性前缀 → `miyoo` 前缀（例：`data-wego-canvas-hover` → `data-miyoo-canvas-hover`）。
   - **协议适配**：把原版 `postMessage({type:'wego-review', kind, …})` 的收发，换成本仓 `miyoo-bridge/1` 的 `signal(type, detail)` 与 `commands` 分发；**保留**现有帧口令鉴权、`event.source/origin/channel` 校验、沙箱 `null` 来源兼容。
   - **删除业务**：原版中属于「不迁」清单的代码块整块删除，不留半截。
   - **安全加固**：不削弱现有 `applyStyles` 的值校验（`unsafeValue`、`CSS.supports`、`var(--*)` 白名单）；这条是**加严不减**。
3. 不在清单里的差异一律视为违规，需要改回原文，或在汇总里单列「偏离项」并写明理由，等评审决定。
4. **不迁清单**（整块删，不要留壳）：旧框架专属令牌与共享样式来源、`feedback-freeze`、状态回放、iOS 导航、`opaque-v1` 通道、录音与回放、`R` 键。

## 要做的事

### 一、页面内桥原样迁入（`packages/server/bridge.js`，必做）

对照 `docs/results/P4e缺口清单.md` A1–A8，原版位置见该表：

- **A1 测量叠层**：`renderMeasurement` 及其样式（`.measure-label`、`.measure-label.size`、padding/gap 斜纹 `pattern`）。`#9533ec` 描边、尺寸标签 `名称 · W × H px`、标签避让、旋转/倾斜祖先跳过、像素吸附，**全部原样**。
- **A2 悬停高亮**：`setCanvasHover` 与 `outline: 1px dashed #9533ec`，`edit`/`comment` 两种模式都生效。**替换**现有蓝色（`#1761b5`/`#2876cc`）悬停框，不并存。
- **A3 点选规则**：`pickedElement`（图标/内部 `span` 归并到控件）、`selectForHit`（同一元素再点选父级）、`canvas-select-parent` 命令与 `canSelectParent` 字段。
- **A4 画布输入隔离**：`canvasHit`、`block` 及对 `pointerdown`…`wheel` 全套事件的拦截与多指触控抑制；非预览工具时才拦截，预览工具必须完全放行。
- **A5 键盘转发**：页面内聚焦时 `V`、`C`、`Z`、`Esc`、`⌘.`、`⌘0`/`⌘-`/`⌘+`（`canvas-zoom-shortcuts`）、`⌘Z` 均传回画布（`shortcut` 信号）。输入控件内不误触（原版 `input` 判定原样）。
- **A6 嵌套 iframe**：只迁**同源**子 frame 的样式点选与标注穿透；跨源子 frame 保持不穿透。
- **A7 样式再对账**：`reconcileStyles`/`scheduleStyles`，页面 DOM 变化后自动重放草稿；保留 P4-b 的「重新应用草稿」手动入口作兜底。
- **A8 顶层弹窗提升**：`dialog:modal` 打开时把叠层挂进弹窗，关闭后回到 `body`。

### 二、宿主侧适配（`packages/canvas/`，必做）

- `board-bridge.jsx`、`style-drafts.jsx`、`workspace.jsx`、`canvas-review.jsx` 里接住新增信号：`shortcut`（按原版 `onShortcut` 语义分发 `v`/`c`/`z`/`escape`/`toggle-panels`/`zoom-*`/`undo-style`）、`canSelectParent`、选父命令。
- **选父入口的界面不要自己设计**：原版宿主侧如何呈现就怎么呈现（对读 `src/style-inspector.jsx` 与 `src/review-tools.jsx`）；原版没有额外按钮就不加。
- 宿主侧文件同样按「原样拷贝规则」处理：对读原版、只做四类改动。

### 三、标注锚点（用户 2026-12-09 裁决：选「甲」，必做）

标注仍以真实坐标为基准（既有决定不变），另存可选 `x-anchor`：

- 页面内桥迁入原版 `selector`/`locator`/`resolve`/`point`/`scrollState`/`context` 与 `focus` 的**通用部分**（路由、CSS 路径+标签+文本、元素内比例、滚动容器位置、弹窗打开路径、遮挡与裁剪隐藏）。
- 标注新增 `x-anchor` 字段（`x-` 扩展，schema 不改结构）；解析优先 `x-anchor`，失败回退 `point`+`scrollY`；旧数据无 `x-anchor` 时行为与现在完全一致。
- 如需改 `packages/server/edits.mjs` 放行字段，**先在汇总里写明再动**（该路径本任务默认不许碰，需评审同意）。

- 端到端要覆盖：在 `overflow:auto` 滚动容器里落钉，容器滚动后钉子跟随元素；元素被弹窗遮挡时钉子隐藏；点列表行能恢复容器滚动位置并（对「打开路径」里的弹窗）自动打开；没有 `x-anchor` 的旧标注行为不变。

### 三之二、「已处理」后钉子消失（用户 2026-12-09 裁决，必做）

按原版行为：标注标记为已处理后，**画布上的钉子与侧栏列表项一并消失**（原版 `CanvasPins` 与 `CanvasReviewPanel` 都只渲染未处理的标注）。

- 数据层不变：`status: 'resolved'` 照旧写入 `annotations.json`，`reopen` 操作与服务端能力保留。
- P4-c2 里「显示/隐藏已解决」开关随之删除（原版没有）。
- 因此 `annotations.mjs` 里涉及已解决标注可见性的断言要**按新行为改写**（改成断言消失、数据里 `status` 为 `resolved`），不是删掉；其余断言不动。
- 副作用要在汇总里如实写出：消失后界面上没有「重新打开」入口，只能改数据文件或 MCP 恢复。不要自行加入口。

### 三之三、只读核对（不改代码）

原版 `src/workspace.jsx` 里的 `DeviceSelector`、`SizeDialog` 在本仓 `workspace.jsx` 里未见同名函数。请在汇总里写明本仓对应实现的文件与行号；若发现行为与原版有差异，**只列出，不要改**，留给评审决定。

### 四、测试夹具与端到端（`packages/canvas/e2e/`）

新增夹具页（在 `packages/canvas/e2e/fixtures/`）：含 `display:flex; gap:12px` 的容器、带 `padding` 的卡片、带图标的按钮（`button > svg`）、嵌套同源 iframe、一个 `<dialog>` 可 `showModal()`。

新增 `packages/canvas/e2e/inspect-bridge.mjs`，并纳入根 `package.json` 的 `test:e2e`。必须覆盖：

1. 选中卡片后，页面内出现 padding 斜纹带与尺寸标签，文本匹配 `名称 · W × H px`；选中 flex 容器出现 gap 带，数值与 `gap` 一致。
2. 悬停元素 outline 为 `1px dashed rgb(149, 51, 236)`；`edit` 与 `comment` 两种工具下都有。
3. 点按钮内的 `svg`，选中的是 `button`；同一元素再点一次，选中其父级。
4. 焦点在页面 iframe 内时，按 `V`、`C`、`Esc`、`⌘.`、`⌘0` 画布收到对应 `shortcut`；在 `input` 内打字 `v`、`c` 不触发。
5. 非预览工具下，页面内点击不触发页面自身的 `click` 处理器；预览工具下正常触发。
6. `dialog.showModal()` 后叠层仍可见（位于弹窗内），`close()` 后回到 `body`。
7. 改页面 DOM（移动元素）后，已改样式自动重放。
8. 截图到 `$TMPDIR/miyoo-p4e/shots/`：`01-measure-padding-gap.png`、`02-hover-dashed.png`、`03-select-parent.png`、`04-modal-overlay.png`。

同时保持 `edit.mjs`、`bridge.mjs`、`style-handoff.mjs`、`annotations.mjs` 全绿；因 A2 把悬停颜色从蓝改紫而变更的断言，**只改颜色值，不降低其他断言**。

### 五、原样度检查脚本（`packages/canvas/check-verbatim.mjs`，新增，必做）

- 输入：原版只读目录路径（命令行参数）；内部维护「原版函数/行区间 → 本仓落地函数」映射表（JSON，放同目录）。
- 对每一对：把两边文本做**允许的归一化**（只套用本任务书「词汇」类替换表，替换表写在脚本里并可追溯），再按行比对，输出该块的「相同行占比」与差异行数。
- 退出码：任一必迁块相同行占比 < 90% 则退出非 0。
- 映射表要覆盖 A1–A8 每一项，以及宿主侧（若有）改动的每个函数。
- 本脚本是验收的机械关口，**不许为了过关把阈值调低**；低于阈值就回去改成原文。

## 验收标准

每条给出命令与实际输出，结论标注 **实测** 或 **推测**：

1. 构建与测试：`npm run build`、`npm test`、`npm run test:e2e`（含新增 `inspect-bridge.mjs`，共五套）全部退出 0。
2. 原样度：`node packages/canvas/check-verbatim.mjs "$(cat docs/local/p4c-source.txt)"` 退出 0，并贴出逐块占比表。
3. 逐块对照表：汇总文件里每个迁入块一行：`原版文件:行区间 → 落地文件:行区间 → 改动类别（无/词汇/协议适配/删除业务/安全加固）→ 相同行占比`。出现「其他」类即视为未通过。
4. 来源登记：`node packages/canvas/check-provenance.mjs "$(cat docs/local/p4c-source.txt)"` 退出 0；`PROVENANCE.md` 里 `assets/preview-review-bridge.js` 一行由「未拷」改为「改造」，说明里写「迁入通用部分，业务专属块已删」，并注明落地路径与日期。
5. 安全不退化：`packages/server/test/` 里既有的桥与代理安全测试全部通过；**另外实测**一条：非本帧口令的消息被忽略、`url(`/`attr(`/`expression(` 等值仍被拒绝。
6. 仓库洁净：`git status` 干净，未碰禁止路径与 `package-lock.json`；新增行不含用户目录绝对路径与旧项目词表词。
7. 视觉：给出 4 张截图路径与自查结论；**不得自称「像素级一致」**，只写看到了什么（颜色值、标签文本、斜纹是否存在）。
8. 标注：`x-anchor` 与「已处理即消失」的端到端实测通过（见三、三之二），汇总写明消失后无「重新打开」入口这一副作用；`DeviceSelector`/`SizeDialog` 对应实现已列出（三之三）。
9. 未能实跑原版对照（原目录只读、未启动）这一点，**必须在汇总里如实写成局限**，相关视觉一致性标「推测」。

## 产出位置

- 代码分多次提交到 `p4-bridge`（例如：桥迁入测量叠层与悬停 / 迁入点选与输入隔离与键盘转发 / 迁入嵌套与再对账与弹窗提升 / 宿主适配与端到端 / 原样度脚本与来源登记），提交标题简短中文，末尾加 `Co-Authored-By: <你的模型名> <对应地址>`，推送 `origin p4-bridge`。
- 汇总写到 `packages/canvas/.summary-p4e.md`（加入 `.gitignore`，不入库），含验收 1–8 逐条结果与偏离项清单，并在终端输出要点。
