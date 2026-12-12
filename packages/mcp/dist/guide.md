# MiYoo ux Canvas MCP 使用说明书

## 1. 画布是什么与层级对应

MiYoo ux Canvas 是嵌入式实时界面画布。画布中的层级结构为：**分组（group）⊃ 页面（page）⊃ 场景 / 画板（scene / board）**，与项目结构对应如下：

- **分组（group）**：对应业务流程或功能模块（`kind` 可为 `flow`、`state`、`free`）。
- **页面（page）**：可选中间层，对应路由页面或同组内的一组状态变体。
- **场景 / 画板（scene / board）**：画布上最小展示单元，对应项目中的真实路由页面及其参数、主题、设备或交互状态（如默认态、加载态、空态、异常态）。
- **连线（link）**：表达画板间的跳转、状态切换、数据或事件关联（`navigate`、`state`、`data`、`event`）。

## 2. 什么时候该用哪些工具

- **初始化骨架**：新项目或尚未接入的项目，先调用 `miyoo_init_project` 生成项目内 `canvas/` 空骨架与本机 `~/.miyoo/projects/<id>/profile.json`，并按需拉起或重新指向画布服务。
- **查看状态与自查**：调用 `miyoo_status` 查看画布服务状态、端口、指向项目、画板数量与校验诊断信息；调用 `miyoo_get_state` 读取当前分组、页面、画板、连线及坐标。
- **增量添加与更新**：调用 `miyoo_upsert_board` 新增或更新画板；调用 `miyoo_upsert_link` 新增或更新连线（可附带页面元素 `anchor`，见第 9 节）。
- **调整布局与属性**：用 `miyoo_upsert_board` 修改坐标（`x`、`y`）、标题（`title`）、设备（`device`）、状态（`x-agent-status` / `status`）或更换父节点（`parent`）。
- **删除内容**：调用 `miyoo_remove` 删除画板、连线、页面或分组（删除分组必须显式传 `cascade: true`，默认拒绝）。
- **协作光标**：长耗时构建时可用 `miyoo_set_presence` / `miyoo_clear_presence` 显示或清除 Agent 光标。
- **多工作树并行预览**：在子工作树独立端口运行开发服务时，调用 `miyoo_register_preview` / `miyoo_unregister_preview` 管理内存预览登记，并在 `miyoo_upsert_board` 中传 `preview`（或传 `null` 解绑回主预览）。

## 3. 两种内容来源的标准做法

1. **已有页面**：先读项目路由与开发服务配置，确认真实访问地址（服务 ID `service` + 路径 `path` + 必要查询或路径参数），例如 `{ "kind": "url", "service": "web", "path": "/checkout?step=confirm" }`，再调用 `miyoo_upsert_board` 建板。
2. **新做页面**：
   - 先调用 `miyoo_upsert_board` 建占位板（省略 `source` 或传 `{ "kind": "placeholder" }`），并设置 `x-agent-status: "building"`（构建中）；
   - 完成页面代码编写与路由接入后，再次调用 `miyoo_upsert_board` 更新为真实地址 `{ "kind": "url", "service": ..., "path": ... }`，并将 `x-agent-status` 更新为 `"ready"`（就绪）。

## 4. ID 命名规则与输入上限

- 所有分组、页面、画板与连线 ID（`boardId`、`parent`、`linkId`、`from`、`to`、`id`）必须满足 `^[a-z][a-z0-9_-]{1,63}$`（长度 2–64 字符），优先使用简短小写 `kebab-case`（如 `checkout-flow`、`order-confirm`）。
- **禁止一次铺满整个项目**：每次只添加当前用户明确要求的功能范围或单个页面，按需求增量生长，不要自动扫描整个仓库一次性建满所有页面。
- **字段与载荷上限**（Unicode 码点数计长）：
  - `title` / `parentTitle` ≤ 120 字符；`label` ≤ 80 字符；`agentName` / `name` / 设备名 ≤ 40 字符；`agentId` ≤ 64 字符；`serviceId` / `previewId` ≤ 30 字符。
  - `project` 相对路径 ≤ 260 字符；`canvasDir` ≤ 64 字符；`serviceOrigin` / `serviceUrl` / `origin` / `command` ≤ 512 字符；`anchor.selector` / `anchor.route` ≤ 512 字符；`anchor.text` ≤ 200 字符；`sceneId` ≤ 128 字符。
  - 容器上限：`services` ≤ 16 项、深度 ≤ 6、序列化 ≤ 16 KiB（单项 ≤ 4 KiB、≤ 16 个属性、字符串 ≤ 1024 字符）；`source` 深度 ≤ 4、≤ 16 个属性、≤ 16 项、字符串 ≤ 1024 字符、≤ 4 KiB；`device` 对象深度 ≤ 1、≤ 4 个属性、≤ 256 B；`context` 深度 ≤ 5、≤ 16 个属性、≤ 16 项、字符串 ≤ 1024 字符、≤ 8 KiB；`anchor` 深度 ≤ 2、≤ 5 个属性、≤ 2 KiB。
  - stdio 单行 JSON-RPC 请求 ≤ 1 MiB（`1,048,576` 字节），超限将丢弃该行并返回错误，不影响后续请求。

## 5. 设备选择规则与 App 容器上下文（不要一律用默认手机）

建板时必须根据页面的目标端选择 `device` 参数，**禁止所有页面一律使用默认手机**：

- **手机端（mobile）**：
  - `phone`（`390×844`，手机兼容预设）
  - `phone-small`（`360×640`，小屏手机）
  - `iphone-se`（`375×667`，iPhone SE）
  - `iphone-13-mini`（`375×812`，iPhone 13 mini）
  - `iphone-14`（`390×844`，iPhone 14）
  - `iphone-15-pro`（`393×852`，iPhone 15 Pro）
  - `iphone-15-pro-max`（`430×932`，iPhone 15 Pro Max）
  - `iphone-16-pro`（`402×874`，iPhone 16 Pro）
  - `iphone-16-pro-max`（`440×956`，iPhone 16 Pro Max）
  - `iphone-air`（`420×912`，iPhone Air，安全区为推测）
  - `iphone-duo-outer`（`466×678`，iPhone Duo 外屏，状态栏在右侧竖排，默认竖屏，支持横竖屏切换，旧原型画布取值）
  - `iphone-duo-unfolded`（`951×669`，iPhone Duo 内屏，状态栏在右侧竖排，默认横屏 `landscape`，支持横竖屏切换，旧原型画布取值）
  - `pixel-8`（`412×915`，Pixel 8）
  - `galaxy-s24`（`360×780`，Galaxy S24）
- **平板端（tablet）**：
  - `tablet`（`768×1024`，平板兼容预设）
  - `ipad-mini`（`744×1133`，iPad mini）
  - `ipad-air-11`（`820×1180`，iPad Air 11"）
  - `ipad-pro-13`（`1032×1376`，iPad Pro 13"）
- **桌面端（pc）**：
  - `desktop`（`1440×900`，桌面）
  - `desktop-wide`（`1920×1080`，宽屏桌面）
- **自定义尺寸**：`{ "w": 宽, "h": 高 }`（正数像素）

### 设备与 App 容器上下文（`context`）

`miyoo_upsert_board` 支持 `context` 参数（对象或 `null` 清除，对象内任意单键传 `null` 可删除该键，并支持 `x-*` 扩展键）：

- **`orientation`**：`portrait`（竖屏，大多数移动端/平板预设默认）或 `landscape`（横屏，非 PC 设备切换方向时自动互换宽高与横屏安全区；例外：`iphone-duo-unfolded` 默认 `landscape`）。
- **`host`**：宿主类型，如 `app-ios`、`app-android`、`browser` 或自定义字符串。当设备为手机或平板、源为真实页面且 `host` 为 `app-ios` / `app-android` 时启用 App 容器模式。
- **`navigation`**：`stack`（默认，点击页面内同源链接压入二级页面栈，上限 8 层）或 `single`（仅单层，不拦截压栈）。
- **`statusBarColor`**：`#RGB` 或 `#RRGGBB`，覆盖主层状态栏底色；二级页面不继承宿主 `tabBar` 与 `statusBarColor`。
- **`safeArea`**：`{ top?, right?, bottom?, left? }`（非负数 px，传 `null` 删除单边或整组）。
- **`safeAreaMode`**：安全区由谁负责。`auto`（默认）自动判定——页面用了 `env(safe-area-inset-*)` 或声明了 `viewport-fit=cover` 的边由页面自理，其余由画布代垫；`page` 页面自理（状态栏、底部横条叠在页面上，页面写死高度或用 JSBridge 读状态栏高度时用它）；`host` 画布代垫（内容区缩进，页面里的安全区写在跨域样式里时用它）。画板上的设置优先于页面自己的声明和服务配置；检查器的「安全区」区块可看到当前判定与来源并手动切换。
- **`clientType` / `version`**：配合服务的「容器适配器」（本机 profile 的 `services[].container`）使用，作为 `${clientType}`、`${version}` 的取值，例如 `ios`、`3000`；适配器会把画板模拟成真实 App 容器（URL 参数、本地缓存、JSBridge 桩），写法见 `examples/container-adapters/README.md`。
- **`tabBar`**：底部 Tab 配置 `{ items: [{ id, label, icon, path? }], active? }`（2–5 项）：
  - `id` 在 `items` 内唯一；`active` 指向默认高亮项 `id`（缺省或无效时回退首项并给出 warning）。
  - `path` 为同服务根相对路径（以 `/` 开头，如 `"/home"`、`"/bag?sort=hot"`）；缺省或非法时点击提示未配置页面。
  - `icon` 仅支持画布内置图标键名（未知名自动回退 `LayoutGrid` 并给出 warning），完整可用键名：`Activity`, `AlignCenter`, `AlignJustify`, `AlignLeft`, `AlignRight`, `ArrowDownUp`, `ArrowLeft`, `ArrowLeftRight`, `ArrowRight`, `ArrowUp`, `BetweenHorizontalStart`, `Bold`, `Check`, `ChevronDown`, `ChevronRight`, `CircleHelp`, `ClipboardCheck`, `Clock`, `Code`, `Copy`, `Crosshair`, `Ellipsis`, `Eraser`, `ExternalLink`, `Eye`, `EyeOff`, `FileText`, `Film`, `Focus`, `Folder`, `FolderOpen`, `Hand`, `ImagePlus`, `Layers`, `LayoutGrid`, `Link`, `Link2`, `List`, `LockKeyhole`, `Menu`, `MessageSquare`, `MessageSquarePlus`, `MessagesSquare`, `Monitor`, `Moon`, `MousePointer2`, `Navigation`, `PaintbrushVertical`, `PaintBucket`, `Palette`, `PanelRight`, `Paperclip`, `PictureInPicture2`, `Pencil`, `Pin`, `PinOff`, `Plus`, `Redo2`, `RefreshCw`, `RotateCcw`, `Scan`, `Search`, `SeparatorHorizontal`, `SeparatorVertical`, `Share`, `ShoppingBag`, `Square`, `SquareDashed`, `SquareSquare`, `Sun`, `Tags`, `Trash2`, `Type`, `Undo2`, `User`, `Users`, `Workflow`, `X`。

## 6. 默认摆放规则与调整办法

调用 `miyoo_upsert_board` 且未传 `x` / `y` 坐标时，系统按以下默认规则自动摆放：

- **不重叠**：新板不会与同一父节点下的其他已有画板重叠（检测包含画板本体及上方 `44px` 标题带）。
- **同行左到右与换行**：同一父节点内从左到右排列，固定水平间距 **`160px`**，行宽上限 **`2400px`**，超出时自动换行，固定垂直行间距 **`120px`**（含 `44px` 标题带占位）。
- **连线右侧优先**：若新板被某条连线（`link.to === boardId`）指向且源板已有位置，优先摆在源板右侧（`source.x + source.w + 160`）。
- **自动建父节点**：若指定的 `parent` 分组不存在且提供了 `parentTitle`（可选 `parentKind`），会先自动创建该父分组再建板。
- **按需调整**：若需调整位置、标题、设备或父节点，直接调用 `miyoo_upsert_board` 传入对应字段；若需删除元素，调用 `miyoo_remove`。

## 7. 改完自查

每次批量或单次修改后，务必：
1. 调用 `miyoo_get_state` 核对新增/修改的画板、连线、父子关系与坐标是否符合预期；
2. 调用 `miyoo_status` 检查画布服务是否运行、当前指向项目是否正确，以及诊断信息（`diagnostics`）是否有 `error`。

## 8. 多工作树并行预览与绑定规则

多个 Agent 在不同子工作树并行开发时，画布描述文件始终写回主检出目录 `canvas/`，本地服务通过独立「预览」隔离展示：

1. **登记与续期预览**：调用 `miyoo_register_preview({ serviceId, origin, agentName, label, previewId?, ttlMs? })` 向画布服务登记纯内存预览（默认 TTL `60s`，支持 `5_000..300_000` ms 心跳续期）。返回 `previewId`、反代二级子域 `proxyOrigin`（`<previewId>.<service>--<project>.miyoo.localhost:<port>`）以及可用空闲端口建议 `suggestedPort`。
2. **绑定到画板**：调用 `miyoo_upsert_board` 时传 `preview: "<previewId>"` 写入 `board['x-preview']`；未绑定的画板继续使用主预览。
3. **解绑回主预览**：合入主分支或改用主服务时，传 `preview: null` 移除 `x-preview`；省略 `preview` 参数则保持原有绑定不变。
4. **掉线与恢复行为**：预览 TTL 过期或调用 `miyoo_unregister_preview` 下线后，绑定该预览的画板会明确显示「预览已下线」，**不会自动改绑回主预览或清理画板**；使用相同 `previewId` 重新登记后会自动恢复显示。

## 9. 连线元素锚点规则（anchor）

调用 `miyoo_upsert_link` 时，**连线要从触发它的元素连出**，通过 `anchor`（支持 `selector`、`text`、`point`、`side`、`route`）定位源画板内元素外缘四向中点：

1. **尽量给稳定的 `selector`**：优先使用稳定的 `data-*` 属性（如 `[data-testid="submit-order"]`），其次使用唯一 `id`（如 `#cta`），避免依赖易变的 DOM 层级路径（如 `div > div:nth-child(3)`）；同源嵌套子帧可使用 `miyoo-frame:["#frame","#target"]`。无法定位选择器时再退而使用 `text` 或归一化坐标 `point`（`x` / `y` ∈ `[0, 1]`）；多路由画板可用 `route` 限定匹配路由。
2. **默认留空才走板边**：**无法确定触发元素时才不写 `anchor`**（此时从源画板边缘连出）。
3. **出口方向按需指定 `side`**：默认按目标画板方位与最短引线原则自动选侧；需要强制指定从元素哪一侧连出时写 `side`（`top` / `right` / `bottom` / `left`）。
4. **增量更新与清除**：后续调用 `miyoo_upsert_link` 传入 `anchor` 时仅合并更新本次传入的字段（未传字段与已有 `anchor` 均保留）；传 `anchor: null` 可清除整条连线的锚点。
