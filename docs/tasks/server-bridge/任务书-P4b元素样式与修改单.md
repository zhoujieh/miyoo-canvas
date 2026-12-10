# 任务书：P4-b 页面元素点选、样式草稿与修改单界面重构（执行者：Codex）

**选用**：codex / gpt-6.2-sol / high / 理由：跨模块实现（页面内桥元素检查与样式覆写、画布编辑态元素样式编辑器、按 `@astryxdesign/core` 设计组件规范重构的修改单界面及 CDP 端到端验证），安全底座已在 P4-a 验收完成。

## 目标与原因

P4-a 已落地 H 形态同站反向代理、`miyoo-bridge/1` 帧级口令桥、真实页面接入与真实坐标标注。本任务（P4-b）在 P4-a 底座上完成 P4 剩余核心能力：

1. **页面元素悬停与点选**：通过桥在真实页面内悬停高亮、点选元素，读取稳定选择器与计算样式快照。
2. **样式草稿实时编辑与还原**：在检查器中修改选中元素的视觉样式，实时经桥生效，支持单属性还原、元素重置与会话内撤销/重做。
3. **重构修改单界面（按设计组件规范）**：用户明确要求按设计组件规范重构修改单界面——**不拷贝旧工程的样式交接视图**，全部基于已安装的 `@astryxdesign/core` 组件库与 `@astryxdesign/theme-neutral` 令牌重新设计并实现侧栏修改单工作台与完整交接弹窗（结构化清单 / Markdown / JSON 三视图，支持备注、反向高亮定位、一键复制）。

## 范围与环境

- 分支与起点：当前工作区为 `p4-bridge`（基线包含 P4-a 提交 `1654690` 及本任务书提交）。在当前工作区干活，完成后分多次提交到 `p4-bridge` 并推送 `origin p4-bridge`，不动 `main`，不强推。
- 允许改：`packages/server/bridge.js`（仅扩展桥指令与页面内高亮/样式覆写，不弱化 P4-a 安全鉴权）、`packages/server/test/`（如有补充桥静态检查或协议测试）、`packages/canvas/`、`PROVENANCE.md`（若新增自建文件需保持 `check-provenance` 通过）、`README.md`、根 `package.json`（仅 `scripts`，不新增依赖）、`.gitignore`。
- 不许碰：`docs/plan/`、`docs/tasks/`、`docs/conventions/`、`packages/schema/`、`packages/server/proxy.mjs`、`packages/server/server.mjs`、`packages/server/edits.mjs`、`packages/server/project.mjs`（除非发现必须修的阻塞问题，先停下汇报）、`probes/`、`worker/`、`lib/`、`mcp/`、`server/probe-server.mjs`、`orca-plugin.json`、`examples/`（测试一律在临时拷贝上跑）。
- 依赖：**不新增任何 npm 依赖**，完全使用已安装的 `@astryxdesign/core`（0.7.11）、`@astryxdesign/theme-neutral`、`lucide-react`、React 19。
- 解耦与规范：不从旧工程拷贝样式交接代码，全部按本任务书全新实现；不得出现旧项目词表与用户目录绝对路径；先读 `CLAUDE.md` 与 `AGENTS.md`，全部「共同约束」均适用。

## 要做的事

### 1. 扩展页面内桥脚本（`packages/server/bridge.js`）

沿用 P4-a 的 `miyoo-bridge/1` 帧级口令鉴权（严禁放宽 `event.source` / `origin` / `frameId` / `token` 校验），在 `commands` 注册表中新增：

- **点选模式与高亮覆层**：
  - `setInspectMode({ active })`：
    - `active: true` 时在页面捕获阶段拦截 `pointermove`、`pointerdown`、`click`（阻止默认跳转与业务点击副作用，保持页面只选不触发业务操作；`Space` 拖动平移仍按既有逻辑透传给画布）。
    - 在 `document.documentElement` 下挂载独立高亮覆层（带 `data-miyoo-overlay` 标记、`pointer-events: none`、极高 `z-index`），区分**悬停虚线/浅色框**与**选中实线框**并显示简短标签（如 `button · 120×40`）；选取元素时跳过所有 `[data-miyoo-overlay]` 节点。
    - 悬停与点击元素时向画布发送 `inspect-hover` / `inspect-select` 事件；窗口 `scroll`/`resize` 时实时同步选中高亮框位置。
    - `active: false` 时立即卸除事件监听与高亮覆层，页面恢复正常点击交互。
  - `pickAt({ x, y })`：按视口坐标选取元素并设为选中，返回元素描述符（便于键盘/测试触发）。
  - `selectElement({ selector })`：按选择器找到目标元素（若存在则滚动入视口并高亮选中），返回最新元素描述符；找不到时返回 `null`。
  - `clearSelection()`：清除当前元素选中框。
- **元素描述符与计算样式快照**：
  - 生成稳定且可读的 `selector`：优先 `#id`（需唯一且合法）、`[data-testid="..."]`、语义 `tag.class` + 必要时 `nth-of-type` 组合路径，并确保 `document.querySelector(selector) === el`（否则逐级上溯直至唯一）。
  - 返回 `{ selector, tag, id, classes, text, rect, styles }`：
    - `text`：元素可见文本裁剪至 ≤ 80 字符；
    - `rect`：`{ x, y, w, h }`；
    - `styles`：包含以下 4 组核心属性的计算值（`computed`）与内联覆盖值（`inline`）：
      - 排版：`fontSize`、`fontWeight`、`lineHeight`、`color`、`textAlign`
      - 间距与尺寸：`width`、`height`、`padding`、`margin`
      - 外观：`backgroundColor`、`borderRadius`、`border`、`opacity`
      - 布局：`display`、`gap`
- **样式草稿安全覆写与精准还原**：
  - `applyStyles({ selector, patch, reset })`：
    - 仅允许白名单 CSS 属性（上述 4 组核心属性）；对值做基本安全校验（拒绝含 `url(`、`expression(`、`javascript:`、分号注入或控制字符的值）。
    - 用 `WeakMap<Element, Map<prop, { hadInline, prevValue, prevPriority, baselineComputed }>>` 记录每个元素首次修改前的原始状态。
    - `patch` 中某属性值为 `null` 或空串表示还原该属性；`reset: true` 还原该元素的全部已改属性。还原时：若原本没有内联样式则 `el.style.removeProperty(...)`，有则恢复原值与原 priority，**绝不残留脏内联样式**。
    - 返回最新元素快照与有效改动列表（若改回基线则不计入脏改动）。
  - `resetAllStyles()`：遍历还原当前文档内所有已改元素，恢复初始样式。
  - 兼容沙箱页（`window.origin === 'null'`）。

### 2. 画布编辑态集成：元素点选与样式编辑器（`packages/canvas/`）

- **右栏检查器结构（仅 `edit` 模式扩展，不破坏 P3 `preview`/`comment`/`edit` 既有行为）**：
  - 在 `edit` 模式下，右栏检查器顶部使用 `@astryxdesign/core/SegmentedControl` 提供三个分栏：
    1. **画板**（默认激活，完整保留 P3 `BoardProperties` 与 `edit.mjs` 所有选择器/行为/快捷键）；
    2. **元素**（实时页元素点选与分组样式编辑）；
    3. **修改单**（带改动条目数 `@astryxdesign/core/Badge`，集中查看、备注、定位、还原与导出样式修改单）。
  - 切离 `edit` 模式或切回「画板」/「修改单」或切换画板时，自动关闭目标页面的 `inspectMode`（防止页面卡在不可点击状态）。
  - `Esc` 逐层关闭：若修改单弹窗打开先关弹窗；若处于元素点选/已选中元素先退出元素点选；再按 P3 逻辑回预览。
  - 快捷键一览（`review-tools.jsx`）补充元素点选与修改单说明（不冲突现有键位，保留 `R` 键无行为）。
- **「元素」分栏设计（全 `@astryxdesign/core` 组件）**：
  - 若当前选中画板不是桥就绪的实时页（如占位板、图片板、直连无桥板、未就绪）：用 `@astryxdesign/core/EmptyState` 清晰说明原因并提供引导（如切回画板属性或等待页面加载）。
  - 顶部元素选取条：提供「点选页面元素」开关按钮（激活态明确，提示「在画板内悬停并点击元素」）；选中元素后展示目标元素概要卡片（标签名、唯一选择器 `@astryxdesign/core/Code`、文本摘要、尺寸 `w × h`、重选/重置按钮）。
  - 分组样式表单（使用 `@astryxdesign/core/Collapsible` 或分组标题 + `@astryxdesign/core/Divider`、`TextInput`、`Selector`/`SegmentedControl`、`HStack`/`VStack`）：
    - **排版**：字号（`fontSize`）、字重（`fontWeight`）、行高（`lineHeight`）、文字色（`color`，配颜色色块指示 + 文本输入）、对齐（`textAlign` 用 `SegmentedControl`）；
    - **间距与尺寸**：宽（`width`）、高（`height`）、内边距（`padding`）、外边距（`margin`）；
    - **外观**：背景色（`backgroundColor`，配颜色色块指示）、圆角（`borderRadius`）、边框（`border`）、不透明度（`opacity`）；
    - **布局**：显示方式（`display`）、间距（`gap`）。
  - 已修改属性旁显示清晰改动指示（如 `@astryxdesign/core/StatusDot` 或 `@astryxdesign/core/Badge`）与单属性「还原」图标按钮。
  - **会话内撤销 / 重做**：样式草稿独立维护 undo/redo 历史栈；在「元素」或「修改单」分栏时，检查器顶部的撤销/重做按钮与 `⌘/Ctrl+Z`、`⌘/Ctrl+Shift+Z` 操作样式草稿并同步通过桥回放到真实页面；在「画板」分栏时仍操作 P3 画板属性历史，互不冲突。
  - 页面刷新后若仍存在该画板的样式草稿，在检查器里提示「页面已刷新」并提供「重新应用草稿」按钮（逐项按选择器回放 `applyStyles`）。

### 3. 按设计组件规范重构修改单界面（核心交付，`packages/canvas/`）

**必须直接查看 `node_modules/@astryxdesign/core/dist/*/*.d.ts` 确认每个组件的真实 props 与导出路径，不猜 API、不手写大量脱离主题的 CSS。**

- **修改单数据结构（独立纯模块，如 `packages/canvas/src/style-handoff-model.mjs`，方便单测与复用）**：
  - 记录按画板分组的元素改动：
    - 页面元信息：`sceneId`、`sceneTitle`、`route`、`device`（`w × h`）、`code`（若 `scene.code` 存在，一并携带 `path`/`line` 供 Agent 直接定位源码）；
    - 元素项：`id`、`selector`、`tag`、`text`、`note`（用户填写的修改意图备注）；
    - 差异项：`changes: [{ prop, label, before, after }]`（自动过滤 `before === after` 的无效项，当某元素所有属性都还原时自动从修改单移除）。
  - 导出生成器（纯函数）：
    - `formatHandoffMarkdown(handoff)`：生成结构清晰、可直接粘贴给开发 Agent 执行的 Markdown（标题、时间与总计、按页面分节含路由/尺寸/代码路径、每元素含选择器/备注/属性 Before → After 表格）；
    - `formatHandoffJson(handoff)`：生成规范 2 空格缩进的机器可读 JSON（带 `schema: "miyoo-style-handoff/1"`、`generatedAt`、`summary`、`pages`）。
- **界面重构（双视图，全 `@astryxdesign/core` + `@astryxdesign/theme-neutral` 令牌）**：
  1. **右栏「修改单」工作台**：
     - 顶部摘要卡（`Card`）：以紧凑指标展示改动范围（页面数、元素数、属性数，`Badge`），主按钮「查看与导出」（打开完整修改单弹窗），次按钮「清空」（弹出 `AlertDialog` 二次确认，确认后逐页 `resetAllStyles` 并清空草稿）。
     - 空态：无改动时用 `EmptyState`（图标 + 简明文案 + 「去选择元素」按钮直接切到「元素」分栏并开启点选）。
     - 按页面分组（`Collapsible` / 页面小节头带 `sceneTitle`、`route` 与计数 `Badge`）：
       - 每个改动元素一张 `Card`：
         - 顶部：`tag` + 等宽 `selector`（`Code`，单行省略、悬停显示完整选择器）+ 快捷 `IconButton`（定位并高亮页面元素、切到元素编辑、还原该元素）。
         - 差异列表：每条属性清晰展示「属性中文名」「原值（次要色+删除线） → 新值（主色强调）」+ 单项还原 `IconButton`。
         - 修改备注：轻量行内 `TextInput`（占位「补充修改意图，将写入修改单…」），失焦或输入实时同步。
  2. **完整「样式修改单」弹窗（`Dialog` + `Layout` + `DialogHeader`）**：
     - 宽屏可读布局（例如 `width={760}`，响应式适配窄屏）。
     - 顶部工具条：`SegmentedControl` 在 **结构化清单** / **Markdown** / **JSON** 三视图之间切换，右侧显示总计 `Badge`。
     - **结构化清单视图**：按页面分节，使用 `MetadataList`（或语义化元信息行）展示页面标题、路由、视口尺寸、关联代码文件，下方为元素改动 `Card` 列表（含选择器 `Code`、修改意图备注、清晰对齐的 Before → After 属性表）。
     - **Markdown 视图**与**JSON 视图**：使用 `@astryxdesign/core/CodeBlock` 展示对应导出文本。
     - 底部操作栏：状态提示区（复制成功反馈 `role="status"`）+ 次按钮「下载文件」（导出 `.md` 或 `.json`）+ 主按钮「复制当前格式」（优先 `navigator.clipboard.writeText`，不可用时降级 textarea 选区复制并给出明确结果提示）。
- **样式约束**：
  - 优先使用 Astryx 组件自身的 `gap`、`padding`、`elevation`、`variant`、`size`、`color` 属性与 `@astryxdesign/theme-neutral` CSS 变量；
  - `workspace.css` 仅补充极少量 Astryx 未覆盖的微调（如删除线、色块圆点、等宽截断），严禁硬编码脱离主题的色值或破坏 P2/P3 既有布局。

### 4. 测试与视觉验收

- **纯逻辑单测（`node:test`）**：
  - 新增 `packages/canvas/test/style-handoff.test.mjs`（或并入现有测试执行并挂进根 `npm test`）：测试修改单模型增改删、自动去重/改回原值自动移除、撤销/重做历史、Markdown 与 JSON 导出格式（含 `scene.code`、备注与特殊字符转义）。
- **CDP 端到端测试（`packages/canvas/e2e/style-handoff.mjs`，纳入 `npm run test:e2e`）**：
  - 使用临时项目副本、临时端口与内置测试上游页（含带 `id`/`data-testid`/类名按钮、标题、卡片、可跳转链接以及沙箱隔离页）：
    1. 进入 `edit` 模式，确认默认「画板」分栏下 P3 属性编辑不受影响；
    2. 切到「元素」分栏并开启点选 → 鼠标移动触发页面内悬停高亮框 → 点击页面内带跳转的链接/按钮，断言**未发生页面跳转**且成功选中元素、读回真实计算样式；
    3. 修改至少 3 项样式（如 `fontSize`、`color`、`borderRadius`、`padding`）→ 断言页面真实 DOM 的 `getComputedStyle` 立即更新；
    4. 测试单属性还原、撤销（`⌘Z`）、重做（`⌘⇧Z`），断言 DOM 样式与修改单同步变化且还原后无残留脏内联属性；
    5. 切到「修改单」分栏 → 填写元素修改备注 → 点击卡片定位按钮验证页面重新高亮该元素 → 打开「样式修改单」弹窗 → 依次切换「结构化清单」「Markdown」「JSON」三视图，断言修改备注、路由、选择器、Before/After 差异与 `scene.code` 全部准确出现 → 点击「复制当前格式」验证成功反馈；
    6. 验证「清空」按钮触发 `AlertDialog` 确认后全部样式还原为初始计算值且修改单回到 `EmptyState`；
    7. 验证沙箱隔离页（`CSP: sandbox allow-scripts`）同样支持元素点选与样式实时修改；
    8. 保存视觉验收截图到 `$TMPDIR/miyoo-p4b/shots/`：
       - `element-inspect.png`（页面内元素高亮框 + 右栏「元素」样式编辑器）
       - `handoff-sidebar.png`（右栏「修改单」工作台分组卡片与差异展示）
       - `handoff-dialog-structured.png`（完整修改单弹窗 · 结构化清单视图）
       - `handoff-dialog-markdown.png`（完整修改单弹窗 · Markdown 视图）
  - 既有 `packages/canvas/e2e/edit.mjs` 与 `packages/canvas/e2e/bridge.mjs` 必须继续 100% 通过。

## 验收标准

每条给出命令与实际输出，结论标注 **实测** 或 **推测**：

1. 构建与全量测试：`npm run build`、`npm test`（schema + server + 新增修改单模型单测全部通过）、`npm run test:e2e`（`edit.mjs`、`bridge.mjs`、`style-handoff.mjs` 三套全部通过）均退出 0。
2. 来源与解耦核查：`node packages/canvas/check-provenance.mjs`（如无旧工程路径参数请核对自建文件登记格式）正常；确认未引入任何旧工程拷贝代码与用户目录绝对路径（私有完整词表仍注明待补充 `MIYOO_DECOUPLE_WORDLIST`）。
3. 仓库洁净：跑完所有测试后 `git status` 干净，未改动 `examples/` 及任何不许碰的路径；无新增依赖（`package-lock.json` 未变动）。
4. 桥安全不退化：P4-a 全部 17 项 server 单测与 `bridge.mjs` 鉴权测试继续通过；非法 CSS 值（如 `url(...)`）被桥拒绝。
5. 设计组件规范与视觉核查：列出修改单界面实际使用的 `@astryxdesign/core` 组件清单与新增 CSS 行数，提供 `$TMPDIR/miyoo-p4b/shots/` 全部 4 张截图路径与视觉自查结论。

## 产出位置

- 代码分多次提交到 `p4-bridge`（例如：桥元素检查与样式指令 / 元素点选与样式编辑器 / 重构修改单界面与导出 / 单测与端到端测试），提交标题用简短中文，末尾加 `Co-Authored-By: <你的模型名> <对应地址>`，推送 `origin p4-bridge`。
- 汇总写到 `packages/canvas/.summary-p4b.md`（加入 `.gitignore`，不入库），并在终端输出要点：改动文件、桥新增指令、修改单使用的 Astryx 组件清单、验收命令输出与截图路径、遗留问题。

Placement: this machine (local), the user confirmed to proceed here.
