# 任务书 P24b：设备容器（下）——App 底部 Tab、二级页面导航栈

选用：antigravity / gemini-4-hydrogen / high / 理由：要在画板内用「多层 iframe」模拟 App 的页面栈，涉及页面桥拦截导航、层间状态隔离、转场与返回、画布菜单联动，并与 P24a 的安全区、状态栏协商叠加；状态机较复杂，但不涉及安全边界，用 high。

## 目标与为什么

用户要把画布当真实 App 容器：手机或平板画板里，**主 Tab 页面带底部 Tab**，页面里点链接进入**二级页面时，像 App 新开一个 WebView 那样压栈**，可以返回，并保持每一层的安全区与状态栏正确。

起点依赖：**P24a 合入 `main` 之后的 `main`**（本任务复用 P24a 的安全区协商与状态栏取色；两者都改 `device-frame.jsx`，不能并行）。P24a 已合入 `main`（`85ed253`），起点就是当前 `main`；P25（元素锚点连线）、P23c 也已合入，注意 P25 的锚点坐标换算要在 Tab 占位与二级页面层下仍正确。

## 已确认的决策与参考做法

用户 2026-12-10 确认两项一起做，并指定参考旧画板的实现。以下是对旧画板做法的只读调研摘要（**只读文档与源码得出，未运行**，已去除旧项目名称，**不得照搬其私有协议名与宿主脚本**，一律用 `miyoo` 前缀的新名字）：

- **页面栈**：仅对手机与平板、「设备外壳」形态的真实页面生效。栈里每一层是一个独立 iframe（模拟一个新的 WebView）；当前层可交互，下一层保持挂载但不可交互（`inert`），更下面的层停放。同文档内的 hash 路由切换沿用该层的历史；**整页导航到另一个文档**才压栈。
- **压栈触发**：由页面桥上报「要进入新页面」（页面自己路由时发 `push`，目标限制在同源、同服务、不带私有参数、不带账号信息）；**返回**先消费栈顶页面自己的历史，没有了再弹栈；也可由画板右键菜单「返回上一页」触发。
- **转场**：压栈与弹栈约 320ms 的横向近似转场，**浏览器里只是近似效果**，遵守 `prefers-reduced-motion`；结果文档里要写明与真机的差距。
- **二级页面不继承宿主的 Tab 与状态栏声明色**；每一层有自己的安全区与取色。
- **切换设备时**保留栈里各层的目标页面，并按新设备重新建立每层的安全区与桥。
- **底部 Tab**：主 Tab 页面在画板里带宿主 Tab，Tab 区**独立占位并保留底部安全区**；Tab 已消费底部高度时，页面底边为 0；进入后续页面按宿主规则决定是否继续显示 Tab。Tab 的名称、顺序、图标、选中项由配置给出。

## 范围

新建子工作树，分支 `p24b-app-host`，用 `new-child` 挂在主检出目录下。

允许改：
- `packages/canvas/src/board/`（`device-frame.jsx`、`board-bridge.jsx`、`board-context`（右键菜单里的返回项）及新增文件，新增须登记 `PROVENANCE.md`）。
- `packages/server/bridge.js`（导航拦截与上报）、`proxy.mjs`（仅当需要）及测试；重新构建 `dist/`。
- `packages/schema/`：只做**增量、向后兼容**的字段（见下）。
- `packages/canvas/test/`、`packages/canvas/e2e/`（新增 `app-host.mjs` 与夹具状态 S22，纳入 `npm run test:e2e`）；夹具页放 `examples/` 的夹具目录。
- 重新构建 `packages/canvas/dist/`、`packages/server/dist/`。
- 结果文档：`docs/results/canvas/P24b结果.md`。
- **`packages/mcp/` 仅限以下增量（H 节）**：`server.mjs` 里 `miyoo_upsert_board` 的 `device` 参数描述与校验、新增 `orientation`、`tabBar`、`navigation`、`host`、`statusBarColor` 等 `context` 参数，以及 `guide.md` 的设备章节；不许动 P23c 的输入上限、进程与锁逻辑。

不许碰：连线路由与画板拖动逻辑、`docs/` 下一切文档、`worker/`、`orca-plugin.json`、P24a 已定的安全区与状态栏取色的既有行为（只复用，不改语义）。

改 `packages/canvas/src/` 界面前先读 `DESIGN.md`、`组件库与设计规范索引.md`、`设计验收清单.md`；Tab 外壳属于画板内容，沿用现有 token，不新增风格。

## 要做的事

### A. 宿主与 schema 增量字段

`scene.context.host` 取 `app-ios` / `app-android` 时启用 App 容器行为（页面栈、Tab），缺省 `browser` 不启用；新增向后兼容的可选字段：
- `scene.context.tabBar`：`{ "items": [{ "id", "label", "icon" }], "active": "<id>" }`；`icon` 取自画布现有图标集的名字，未知名字回退通用图标并给 warning；`items` 数量 2–5。
- `scene.context.navigation`：`"stack"` | `"single"`，缺省在 `app-*` 宿主下为 `stack`，在 `browser` 宿主下为 `single`。

字段名与取值以上为准；**`schema-v0.md` 由我同步**，你不要改。旧文件校验结果不变。

### B. 底部 Tab

1. Tab 在画板内独立占位，位于页面下方、底部横条之上或之内（遵循机型表的底部安全区）；选中项高亮；平板同样支持。
2. 点击 Tab 项：切换到该项对应的页面（顶层替换，栈清空）；Tab 配置里没有对应页面的，只切换高亮并在诊断里提示「该 Tab 未配置页面」。
3. **每条边只占位一次**：Tab 占用底部时，页面底边安全区为 0，不再重复缩进；与 P24a 的 `safeAreaAck` 协商兼容。
4. 二级页面默认不显示 Tab（可由配置指定某些路由保留 Tab，先不做，写进后续）。

### C. 二级页面栈

1. 页面桥拦截**整页导航**：同服务内的点击链接、`location.assign` / `location.href` 赋值、`window.open(url, '_blank')`；**hash 与 `history.pushState` 的同文档路由不拦截**。拦截条件与参数过滤沿用「参考做法」里的限制；被拦截的导航在新层 iframe 里打开，原层保持挂载。拦截失败或不确定时放行为原生导航，不破坏页面。
2. 栈规则：当前层可交互，下一层 `inert`，更下层停放；栈深上限 8，超限时拒绝压栈并在诊断里提示。
3. 返回：①画板右键菜单「返回上一页」（原有菜单里加一项，栈深 > 1 时可用）；②页面内 `history.back()` 先消费该层历史，用尽后弹栈；③键盘与手势入口先不做，写进后续。
4. 转场：压栈、弹栈约 320ms 横向近似转场，`prefers-reduced-motion` 下取消位移只留透明度；沿用 `ui/motion` 的原语，**不得另写 `transition` / `@keyframes`**。
5. 每层独立：各自的安全区协商（沿用 P24a）、各自的状态栏取色、各自的页面桥口令；二级层不继承 Tab 与 `statusBarColor`。
6. 状态保持：画板切换设备、横竖屏、缩放档位变化时，栈里各层的目标页面保留并重建；刷新当前画板只刷新栈顶层；画板卸载（像素预算降级）后再加载，只恢复栈顶层并在诊断里记录栈深。
7. 标注与元素检查**跟随当前层**：标注的 `route` 记录该层页面路径；样式检查器与测量叠层只作用于栈顶层。

### H. MCP 同步（让 AI 知道怎么选设备、横竖屏与 App 容器）

现状（**实测**，读 `main`）：`miyoo_upsert_board` 的 `device` 参数描述只列 5 个旧预设名，没有任何 `context` 参数，AI 无法通过 MCP 设置横竖屏、宿主、Tab、状态栏色。要做：

1. `device` 的参数描述与 `guide.md` 设备章节改为按三大类列出全部预设键（手机、平板、PC），说明「按页面目标端选类，再选机型；PC 页面不要用手机」。预设键清单从 `packages/canvas/src/board/devices.mjs` 同步，**不要手抄**——写一条单测，断言 MCP 描述里的键集合与 `devices.mjs` 一致，以后加机型漏同步会变红。
2. 新增可选参数 `context`（对象，字段白名单：`orientation`、`host`、`statusBarColor`、`tabBar`、`navigation`，沿用 P23c 的字段与容器上限写法）。语义是**按键合并**，传 `null` 值删除该键；其它未知键拒绝（`x-` 前缀键放行）。写入前走既有校验。
3. `guide.md` 增一节「设备与 App 容器」：何时用 `app-ios` / `app-android`、何时带 Tab、二级页面何时用栈、横竖屏怎么设、状态栏颜色默认自动不用设；与 P24a、P24b 实现一致，不写没做的能力。
4. `miyoo_get_state` 回出每块板的 `device` 与 `context`，便于 AI 读后增量改。
5. 测试：`packages/mcp/test/` 增量，覆盖合并、删除键、非法值拒绝、键集合一致性，并做反向验证（临时在 `devices.mjs` 加一个键而不同步，单测应变红）。

## 约束

- `AGENTS.md`「共同约束」全部适用；不引入新依赖。
- 仓库内（含结果文档、夹具、注释）**不得出现旧项目名称、私有路径、内网域名**；协议、消息、字段名一律 `miyoo` 前缀。
- 拦截导航必须**可关闭且默认只在 `app-*` 宿主下开启**；页面栈不得影响 `browser` 宿主画板的任何现有行为。
- 性能：栈里最多同时挂载 3 层，更深的层卸载并只保留 URL；画板平移缩放与拖动期间帧间隔口径同 Motion 一节。
- 不往 `design-exemptions.json` 加条目。

## 验收标准

结论分「实测」和「推测」写。

1. `npm run build`、`npm test`、`npm run check:decoupled` 通过；既有 `npm run test:e2e` 的失败项与基线逐项对照，不得新增；P24a 的 `device-container.mjs` 全过。
2. **单测**：栈状态机（压栈、弹栈、栈深上限、同文档路由不入栈、切设备保留目标、卸载后恢复）；导航拦截的条件判断（同源同服务通过、跨源、带账号信息、私有参数、`javascript:` 链接均被放行为原生或拒绝，按规则）；Tab 配置校验（数量、未知图标）。
3. **端到端 `app-host.mjs`**（临时端口、独立 `MIYOO_HOME`，不占用 `47631`）：
   - 手机与平板画板带 Tab：占位正确、选中高亮、点击切换页面、页面底边没有被占两次；
   - 页面内点击整页链接压栈：新层可交互、旧层 `inert`、状态栏与安全区各层独立正确；hash 路由不压栈；
   - 返回：菜单项与 `history.back()` 两条路径，先消费层内历史再弹栈；
   - 转场：`prefers-reduced-motion` 开关两种情形；转场期间帧间隔 P95 ≤ 33ms；
   - 切设备与横竖屏后栈保留；`browser` 宿主画板行为与现状一致（逐项对照）；
   - 标注在二级层创建后，`route` 记录该层路径，回到下层不显示该标注。
4. **MCP（H 节）**：`packages/mcp` 单测全过，含键集合一致性单测的反向验证；用真实 MCP 调用建一块 `iphone-15-pro` 横屏、`app-ios`、带 Tab 的画板，`miyoo_get_state` 读回一致。
5. 夹具状态 S22（带 Tab 的主页、压栈中的二级页、转场中、浅深各一套），沿用既有普查不新增违规。
6. 如实写出：与真机转场的差距、没做的返回入口、没测的情形（如 Safari 对多层 iframe 的表现）、依赖推测的结论，一条不漏。

## 产出位置

- 分支 `p24b-app-host`（从 P24a 合入后的 `main` 起，`new-child` 挂在主检出目录下），提交并推送该分支，不在 `main` 上提交，不强推。
- 结果文档 `docs/results/canvas/P24b结果.md`：改动文件、验收命令与实测输出、转场与真机差距、性能数据与测量方法、未解决问题。
- 提交标题用简短中文，如 `P24b：App 底部 Tab 与二级页面导航栈`，末尾 `Co-Authored-By:` 写你自己的模型名。
