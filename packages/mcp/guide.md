# MiYoo Canvas MCP 使用说明书

> **最高铁律：严禁为画布展示修改真实业务代码**
> 画布只负责把内容无侵入摆出来供查看与验收走查：连接项目、把已有页面/弹窗/多状态摆上墙、配置或录制 Mock、多端采集与环境整备、收录浏览组件库时，**业务项目源码（`src/`、组件、路由、接口、鉴权）及工程构建/依赖配置 100% 只读，严禁修改（也禁止向用户提议修改业务文件，禁止往业务代码里塞画布专属 URL 参数后门、环境变量或判断分支）**；若某状态或模拟器无法直达，直接用无侵入截图兜底或如实返回阻塞原因。**仅当用户明确提出业务功能开发需求或提交画布修改单（`changes`）时，才按业务需求修改业务代码**。

## 1. 画布是什么与层级对应

MiYoo Canvas 是嵌入式实时界面画布。画布中的层级结构为：**分组（group）⊃ 页面（page）⊃ 场景 / 画板（scene / board）**，与项目结构对应如下：

- **分组（group）**分为两类角色：
  - **顶层左侧导航场景（`role: "scene"`，`nav !== false`）**：画布左侧菜单的一级场景入口。放画板前请先调用 `miyoo_get_state` 查看已有顶层场景，**默认按语义自动归入最匹配的顶层场景（含 0 画板空场景 `empty: true`）作为 `parent`**；若无匹配场景或场景列表为空，传入新 `parent` 与 `parentTitle` 自动新建顶层场景再放入画板，不要默认裸丢到未分组画布。
  - **场景内部子框（`role: "section"`，`kind: "section"` 或嵌套 `parent`）**：用于同一场景内划分多子模块的可选视觉容器。**默认不要主动套内部 Section**，仅在用户明确要求划分内部子框或归入已有子框时才使用。
- **页面（page）**：可选中间层，对应路由页面或同组内的一组状态变体。
- **场景 / 画板（scene / board）**：画布上最小展示单元，对应项目中的真实路由页面及其参数、主题、设备或交互状态（如默认态、加载态、空态、异常态）。
- **连线（link）**：表达画板间的跳转、状态切换、数据或事件关联（`navigate`、`state`、`data`、`event`）。**AI 仅在同一 Section / 同一场景内建连线，不要跨 Section 建连线**（画布会自动隐藏跨 Section / 跨场景连线，原始数据保留不删除）。

## 2. 什么时候该用哪些工具

- **共享进程与多项目路由（可选 `project` 参数）**：在共享 MCP 进程或多项目会话下，服务会按「单次调用 `project` 参数 > MCP 会话 `roots` > 启动参数 `--project` / `MIYOO_PROJECT` > 当前工作目录」动态路由到对应项目的画布服务，并在不同项目间严格隔离目标端口与本机 `profileDir`。若会话运行在家目录等宽泛目录或包含多个项目，请在操作项目的工具调用中传入目标项目目录的绝对路径 `project`（例如 `{ "project": "/path/to/your-project" }`）。
- **初始化骨架**：新项目或尚未接入的项目，先调用 `miyoo_init_project` 生成项目内 `canvas/` 空骨架与本机 `~/.miyoo/projects/<id>/profile.json`，并按需登记到多项目画布服务（不重启其他项目，地址为 `miyoo.localhost:<port>/<slug>/`）。当项目目录名含中文、非英文或语义不清时，请按项目语义传入英文短名 `slug`（2–24 个小写字母/数字/单连字符）。
- **查看状态与自查**：调用 `miyoo_status` 查看画布服务状态、端口、指向项目、画板数量与校验诊断信息；调用 `miyoo_get_state` 渐进式读取画布状态（推荐先传 `scope: "summary"` 获取 `< 4KB` 的场景树、各端画板计数与服务/模拟摘要，再按需传 `scope: "scene"` + `sceneId` 获取目标场景内画板与连线；不传 `scope` 默认兼容全量返回并附轻量 `summary`）。
- **配置本机服务与容器**：调用 `miyoo_configure_service` 新增或更新本机 `profile.json` 中 `services[]` 的服务地址（`origin`）、名称（`label`）、别名（`aliases`）、容器参数（`container`）、快捷登录路径（`loginPath`，须为 `/` 开头的站内相对路径，支持 SPA `#/login`）与登录态 Cookie 名（`loggedInCookie`，仅填 Cookie 名称如 `token`/`sid`，严禁填凭证值；以上可选字段均支持传 `null` 清除）。首次调用不传 `confirm`（或 `confirm: false`）先返回变更差异与 `diffHash` 供用户确认，确认后必须同时传入 `confirm: true` 与匹配的 `diffHash`（缺失或漂移时拒绝落盘并返回最新差异与 `diffHash`）原子落盘并立即热生效；**仅当纯新增本机回环 HTTP 服务（`127.0.0.1`/`localhost`/`[::1]` 且带显式端口）且不涉及 `container` 时，允许传入 `confirm: true`（省略 `diffHash`）单步落盘**（若显式传错 `diffHash` 依然拒绝）。严禁修改 `codeRoot`、项目身份或写入任何账号、密码、Cookie、Token 等敏感凭证，且配置只落本机 `profile.json`、绝不写入业务项目目录或其任意子目录。
- **增量添加与更新**：**【已有页面直上墙，严禁先摆空板】** 当目标页面在项目代码中已存在时，必须先完成本机服务落盘，再直接用 `miyoo_batch_mutate` 或 `miyoo_upsert_board` 一次性写入真实 `source`，严禁对已有页面先铺 `building` 空占位板，严禁在等待确认期间先落空板。仅在从零编写或大改多页新代码、需要展示逐页编码进度时，才先调用 `miyoo_plan_boards` 一次摆好空画板；多块画板（支持 `web` / `miniapp` / `native-app` 含 `uiTree`）、多条连线 `links` 与分区 `sections` 推荐一次调用 `miyoo_batch_mutate` 单事务原子落盘（在线直通内存状态机 0ms 推 SSE 并写 `op_log`，离线自动回退单事务文件直写）；单板新增或更新调用 `miyoo_upsert_board`；单条连线调用 `miyoo_upsert_link`（可附带页面元素 `anchor`，见第 9 节）。
- **真实入口起排与同路由多弹窗三层解法**：业务流程画板必须从真实上游入口页起排（主线 `row: 0`，分支/弹窗用 `branchOf`）；已绑定启用代理 Web 服务的项目，**严禁用 `kind: "image"` 静态截图冒充真实页面**（写入时将返回非阻断 `WEB_PROJECT_IMAGE_BOARD` warning，仅标注 `status: "draft"` 或 `context["x-image-role"]: "design-ref"` 的设计参考稿免提醒）。同路由多弹窗/多状态按三层无侵入确定性解法处理：① 接口驱动态走 `miyoo_upsert_mock` / `miyoo_record_mock` 代理层拦截；② 仅当原业务路由已原生支持 URL 参数/Hash 直达时传既有参数（严禁为上画布去改业务代码新增查询参数后门）；③ 纯前端内部交互态无法直达时允许无侵入辅助定格图或直接说明阻塞原因。
- **显式重排/收紧 Section 外框（`miyoo_arrange_section`，慎用）**：**仅在用户明确要求整理、重排指定分组（Section）或收紧其外框时才允许调用**；常规新增/更新画板严禁擅自调用，以免破坏用户手动拖拽的布局。支持传 `sectionId` 或 `sectionIds`；默认 `fitOnly: false` 复用排版引擎重排内部画板并按四周 `100px` 内边距收紧外框（必要时联动兄弟 Section 避让，不动其他未指定 Section 内部排布）；传 `fitOnly: true` 仅收紧外框宽高，不移动内部画板相对坐标。
- **原生与小程序采集上墙**：调用 `miyoo_capture_surface` 一键接入多端页面——传 `mode: "probe"` 探测本机已启动的 iOS 模拟器、Android `adb` 设备、HarmonyOS `hdc` 设备与项目小程序工程；传 `mode: "ios-simulator" | "android-adb" | "harmony-hdc"` 自动抓图入 `canvas/assets/` 并尽力采集原生控件树（`pt/dp/vp`）上墙；传 `mode: "miniapp"` 自动读取 `project.config.json`、`app.json` 与页面 `.wxml` 识别 `appId`/`tabBar`/导航配置，支持挂接活页服务（`service + path` 或 `url`，元素编辑模式 `V` 自动以 `rpx` 双向换算）或快照+控件树，并自动返回右上角 `87×32` 胶囊禁区碰撞报告。开发者也可在终端运行 `npm run capture -- --probe` 或传入 `--screenshot` / `--tree` 手动导入。
- **多端环境体检与分级授权整备**：调用 `miyoo_doctor` 在上墙前完成体检与安全收尾——`action: "diagnose"` 只读检测各端工具链与可用模拟器并输出三档清单；`action: "auto_prepare"` 零风险自动拉起已安装的 iOS 模拟器或 Android AVD；`action: "install_tool"` 仅白名单补装（`ios_idb` / `android_platform_tools` / `cocoapods`），必须先获取 `planHash` 经用户明确同意后再传 `confirm: true` 与匹配 `planHash` 执行；`action: "cleanup_resources"` 采集后关闭模拟器释放内存（绝不关闭物理真机）。
- **更新属性与归属**：用 `miyoo_upsert_board` 修改标题（`title`）、设备（`device`）、状态（`x-agent-status` / `status`）或更换父节点（`parent`）。已有画板坐标由用户掌控（同父容器更新时传入 `x`、`y` 会被忽略并返回 warning），严禁直接编辑 `canvas/layout.json` 或先删再建已有画板。
- **删除内容**：调用 `miyoo_remove` 删除画板、连线、页面或分组（删除分组必须显式传 `cascade: true`，默认拒绝）。
- **协作光标与元素流光**：接单（`miyoo_ack_changes`）、逐项回执（`miyoo_report_changes`）及画板写入（`miyoo_upsert_board`）会自动驱动协作光标与元素流光显示、切换和离开，**无需 Agent 手动调用**；同一会话改多块画板或单画板多任务时会自动展开为多个光标并在 `targets[]` 中合并维护。**当 Agent 在宿主直接对话修改某几块画板对应的业务源码（非画布修改单唤醒）时**，动手前应调用 `miyoo_set_presence({ boardIds: [...], action: 'editing', mergeTargets: true })` 点亮对应画板光效与光标，全部改完后可调用 `miyoo_clear_presence` 清除或由宿主完成态自动收口。如需精确定位或剔除单个目标，也支持 `targets[]`、`removeBoardIds[]` / `removeTargetKeys[]`。
- **多工作树并行预览**：在子工作树独立端口运行开发服务时，调用 `miyoo_register_preview` / `miyoo_unregister_preview` 管理内存预览登记，并在 `miyoo_upsert_board` 中传 `preview`（或传 `null` 解绑回主预览）。
- **处理画布修改单**：收到修改单唤醒后，依次调用 `miyoo_get_changes` 获取最新批次与 `payloadHash`、`miyoo_ack_changes` 确认接单（建议传入 `payloadHash`），并在改完后调用 `miyoo_report_changes` 回传逐项状态（见第 10 节）。
- **场景账号与代理层接口模拟**：
  - 调用 `miyoo_manage_identity` 管理场景账号身份元信息（`upsert` / `delete` 仅写 `canvas/canvas.json`）及本机登录凭据（`set_credentials` / `clear_credentials` 仅写本机 `profile.json`，绝不入仓，返回结果严格脱敏）；
  - 调用 `miyoo_upsert_mock` 在 `canvas/mocks/<mockId>.json` 创建/更新代理层模拟方案（支持 `replace` 整包替换、`patch` 深层字段覆盖、`fault` 慢网/断网/HTTP 与业务错误码），可同时挂载到画板；
  - 调用 `miyoo_record_mock` 脱敏录制真实接口返回为底稿（自动剥离 `Cookie`、`Set-Cookie`、`Authorization`、`Token`、`password` 等敏感头与字段）；
  - 调用 `miyoo_upsert_board` 可通过 `identity` 与 `mock` 参数为单块画板绑定或解绑场景身份与模拟方案（绑定后自动启用画板级代理子域隔离）。
- **提交问题反馈**：调用 `miyoo_report_feedback` 填写问题类型（`category`）、标题（`title`）、触发步骤（`steps`）、预期表现（`expected`）与实际表现（`actual`），自动采集本机画布运行态诊断并严格脱敏（移除账号密码、Cookie、Authorization、Token、本机绝对路径与内网域名），生成标准 Markdown 反馈正文与指向 `zhoujieh/miyoo-canvas` 的 GitHub Issue 预填新建链接（默认导向 Backlog，绝不自动打 `ready` 标签，不依赖本机 `gh` 登录态，也不修改业务项目代码）。

## 3. 两种内容来源的标准做法

### 真实页面与真实数据硬红线（严禁另造假页面）

- **必须优先读取并接入项目主应用既有真实路由、真实组件与真实接口数据源**；新增页面须挂入主应用真实路由体系并复用项目真实服务/状态层；
- **严禁另起独立静态假 `.html` 入口或手写假数据壳敷衍**；
- **如需在画板上展示特定状态（空态、异常态、加载态、审核态、不同身份态），一律通过 `miyoo_upsert_mock` / `miyoo_record_mock` 代理层模拟方案或项目真实路由参数驱动，严禁篡改或伪造脱离主应用的静态演示页**。

1. **已有页面**：先读项目路由与开发服务配置，确认真实访问地址（服务 ID `service` + 路径 `path` + 必要查询或路径参数），例如 `{ "kind": "url", "service": "web", "path": "/checkout?step=confirm" }`，再调用 `miyoo_upsert_board` 建板。
   - **已登记服务的 URL 自动规整**：若传入 `{ "kind": "url", "url": "http://127.0.0.1:5173/checkout?step=2#confirm" }` 且其 `origin` 已命中本机 `profile.json` 中已登记的代理服务，`miyoo_upsert_board` 会自动规整为 `{ "kind": "url", "service": ..., "path": "/checkout?step=2#confirm" }`（保留完整路径、查询串与 hash）走画布代理，并在返回结果 `warnings` 中提示。
   - **绝对 URL 无桥直连限制与本机服务接入**：未走代理的绝对 `source.url`（或未登记 `service` / `proxy: false`）处于**无桥直连**模式，无法向页面注入画布桥，因此**不支持元素拾取与属性编辑、修改单元素级标注、Mock 状态切换与 `app-*` 原生容器能力**；跨站外部地址还会受第三方 Cookie 隔离限制（无法携带 `SameSite=Lax` Cookie）。
     - 若需代理接入本机回环开发服务（`http://127.0.0.1:<port>`、`localhost`、`[::1]`），可在 `miyoo_init_project` 时通过 `serviceOrigin` 登记、调用 `miyoo_configure_service`（先预览差异经用户确认后落盘本机 `profile.json` 并热生效），或在画布中按 `V` / 进入元素编辑模式后点击「一键接入代理」由用户显式确认接入（画布不会凭不可信 `canvas.json` 静默反代本机端口）。
   - **代理写请求与同源边界**：经画布反向代理打开的页面默认放行来自该服务代理域的同源写请求（`POST`、`PUT`、`PATCH`、`DELETE` 等直接转发上游，行为与浏览器直开一致），外站跨站写请求仍被拒绝；本机 `profile.json` 中的旧字段 `services[].writes`（`mode` / `allow`）仅保留兼容读取，不再起拦截作用。
2. **新做 / 重做页面（两种标准节奏）**：
   - 动笔写业务代码前，先调用 `miyoo_get_state` 选定最匹配的顶层导航场景（含 0 画板空场景 `empty: true`）作 `parent`，再按任务方式选用对应节奏：
   - **串行逐页做（干一点放一点）**：先调用 `miyoo_plan_boards({ parent, mode: "sequential", boards: [...] })` 一次性把全部空画板摆上画布（自动整齐排布不重叠，第 1 块自动亮起流光与光标，其余以 `x-agent-status: "building"` 骨架屏就位）；随后**每写完 1 页代码与路由立刻调用 `miyoo_upsert_board`** 传入真实地址 `{ "kind": "url", "service": ..., "path": ... }` 与 `x-agent-status: "ready"` 点亮这一页（光标会自动接力滑向下一块空画板；复用已运行开发服的热更新，严禁全部页面写完最后才一起建板或最后才重启服务）。
   - **并行一起做（先全摆好板再出）**：动笔前先调用 `miyoo_plan_boards({ parent, mode: "parallel", boards: [...] })` 一次把全部空画板摆上画布并同时点亮全部流光与光标，各页写完后各自立刻调用 `miyoo_upsert_board` 传入真实 `url` 与 `x-agent-status: "ready"` 点亮对应画板。
   - **单页增量**：仅新做 1 页时，也可直接调 `miyoo_upsert_board`（`x-agent-status: "building"`）先建占位板，写完后再二次调用更新真实 `url` 与 `x-agent-status: "ready"`。
3. **小程序与原生 App 页面**：
   - **小程序活页容器（支持多画板并发）**：`source.kind: "miniapp"` 支持与 Web 一致的 `service + path`（经画布代理注入桥与 `--miyoo-capsule-*` 安全区变量，支持 `b--` 子域账号身份/Mock 隔离、快照与多画板预算池并发预览），或 `url` 直连预览服（如 `wxa-runner` / Taro / uni-app 本地预览）；元素编辑模式（`V`）自动以 `rpx` 显示与交付修改单；
   - **原生 App 实时交互容器（每端单共享模拟器）**：`source.kind: "native-app"`（`ios` / `android` / `harmony`）通过 `miyoo_capture_surface`（或 `npm run capture`）抓取首帧图、控件树（`pt/dp/vp`）与 `liveAttach` 启动参数上墙。在预览模式下**点击哪块原生画板就实时激活哪块**（支持点击、拖拽/滚轮滑动、键盘与中文输入；切到 `V` / `C` 时实时同步当前屏幕控件树供点选提单），同一端后台最多运行 1 台共享模拟器，未激活画板保持最新定格帧（零 CPU/内存开销），空闲 5 分钟自动休眠释放资源。
   - **零口令多端自动同步**：用户只需描述功能或修改需求（无需提醒上墙或重抓截图）；Agent 写完/跑起页面后自动同步点亮（Web 填真实 `url`，小程序调 `miyoo_capture_surface(mode="miniapp")` 自动绑已登记活页服务，原生 App 抓最新首帧与启动参数点亮；修改单调 `miyoo_report_changes` 时若设备在线也会自动静默刷新受影响的原生画板）。
   - **多端环境三档安全红线（严禁为画布采集改动业务代码）**：
     1. **第 1 档（零风险自动处理）**：工具路径自动发现、拉起已安装模拟器（`auto_prepare`）、同一端共享单台模拟器并空闲自动休眠/按需关闭（`cleanup_resources`），绝不碰业务文件或物理真机；
     2. **第 2 档（仅限本机白名单工具补装，需先征求同意）**：补装本机工具（`install_tool`）必须先拿 `planHash` 说明安装内容与体积并获用户同意；**严禁为运行模拟器或未登录直达页面修改（或提议修改）任何业务项目文件与工程配置**，无法直达时直接退回请用户手动打开目标页面、仅无侵入抓图上墙，或如实返回阻塞原因；
     3. **第 3 档（需人工协助）**：系统隐私权限、Xcode 首次授权与镜像下载、手机 USB 调试信任弹窗、微信开发者工具登录与服务端口、内网 VPN 与私有凭证/授权文件缺失时，按 `manualGuides` 用大白话引导用户完成，严禁伪造登录态、删除鉴权或把凭证写入仓库。

## 4. ID 命名规则与输入上限

- **禁止一次铺满整个项目**：每次只添加当前用户明确要求的功能范围或单个页面，按需求增量生长，不要自动扫描整个仓库一次性建满所有页面。

<!-- limits -->
- 分组、页面、画板与连线 ID 须符合 `^[a-z][a-z0-9_-]{1,63}$`，优先用简短小写 `kebab-case`。
- 字符串上限（Unicode 码点）
  - `color` ≤ 7。
  - `method` ≤ 16。
  - `slug`、`snapshot.kpis[].unit` ≤ 24。
  - `services[].id`、`serviceId`、`preview`、`service`、`previewId`、`projectId` ≤ 30。
  - `device`、`theme`、`agentName`、`boards[].device`、`boards[].theme`、`name` ≤ 40。
  - `options[].id`、`snapshot.kpis[].deltaLabel` ≤ 48。
  - `components[].matchHints.keywords[]`、`components[].matchHints.slots[]` ≤ 60。
  - `iteration`、`canvasDir`、`diffHash`、`identityId`、`name`、`mockId`、`boardIds[]`、`boardId`、`ruleId`、`sceneId`、`parent`、`after`、`identity`、`mock`、`agentId`、`boards[].boardId`、`boards[].after`、`boards[].branchOf`、`sectionId`、`sectionIds[]`、`linkId`、`from`、`to`、`planHash`、`id`、`targets[].boardId`、`removeBoardIds[]`、`snapshot.capturedAt`、`snapshot.kpis[].baselineValue`、`snapshot.kpis[].targetValue`、`snapshot.kpis[].currentValue`、`snapshot.charts[].launchMarker`、`snapshot.charts[].categories[]`、`snapshot.charts[].series[].name`、`source.version`、`pageIds[]`、`targetSceneId` ≤ 64。
  - `services[].label`、`label`、`name`、`targets[].label`、`snapshotId`、`overview.scopeItems[].id`、`tracking[].id`、`references[].id`、`snapshot.id`、`snapshot.kpis[].id`、`snapshot.charts[].id`、`snapshot.charts[].items[].label`、`componentIds[]`、`category`、`categories[].id`、`categories[].label`、`components[].id`、`components[].zhName`、`components[].category`、`components[].props[].name`、`components[].previewDemos[].label`、`components[].previewImages[].label`、`components[].rules[].id`、`components[].matchHints.legacyNames[]`、`removeComponentIds[]`、`recommend.items[].componentId` ≤ 80。
  - `title`、`parentTitle`、`boards[].title`、`options[].label`、`snapshot.label`、`snapshot.windowLabel`、`snapshot.kpis[].label`、`snapshot.charts[].title`、`source.name`、`source.standard`、`components[].name` ≤ 120。
  - `services[].loggedInCookie`、`loggedInCookie`、`deviceId`、`appId`、`bundleId`、`sceneId`、`targets[].sceneId`、`batchId`、`payloadHash`、`anchorId`、`turnId`、`overview.scopeItems[].linkedSceneId`、`overview.scopeItems[].linkedBoardId` ≤ 128。
  - `overview.scopeItems[].title`、`tracking[].event`、`references[].title`、`components[].props[].type`、`components[].props[].defaultValue` ≤ 160。
  - `description`、`note`、`anchor.text`、`query`、`components[].whenToUse[]`、`components[].whenNotToUse[]` ≤ 200。
  - `options[].description`、`snapshot.sourceSummary`、`snapshot.charts[].subtitle`、`categories[].description`、`recommend.items[].reason` ≤ 240。
  - `launchArgs[]`、`targets[].targetKey`、`targets[].route`、`removeTargetKeys[]`、`itemId` ≤ 256。
  - `project`、`miniappDir` ≤ 260。
  - `description`、`overview.goals[]`、`components[].summary`、`components[].rules[].summary` ≤ 300。
  - `source.manifestPath`、`components[].sourceFile`、`components[].docFile` ≤ 320。
  - `overview.scopeItems[].summary`、`snapshot.charts[].items[].detail`、`components[].props[].description` ≤ 400。
  - `note`、`question`、`overview.summary`、`tracking[].description`、`recommend.query` ≤ 500。
  - `services[].origin`、`services[].command`、`services[].loginPath`、`serviceOrigin`、`serviceUrl`、`origin`、`aliases[]`、`loginPath`、`path`、`anchor.selector`、`anchor.route`、`route`、`scheme`、`entryPath`、`url`、`snapshotSrc`、`targets[].selector`、`results[].id` ≤ 512。
  - `results[].summary`、`expected`、`actual` ≤ 1000。
  - `project`、`localMount.repoPath` ≤ 1024。
  - `overview.currentState`、`overview.progress`、`snapshot.summaryNote` ≤ 1500。
  - `steps`、`notes`、`snapshot.kpis[].detail` ≤ 2000。
  - `targets[].itemId`、`references[].url`、`localMount.localPreviewBaseUrl`、`source.previewBaseUrl`、`source.docsUrl`、`components[].previewUrl`、`components[].previewDemos[].url`、`components[].previewImages[].url`、`components[].docUrl`、`url` ≤ 2048。
  - `tracking[].detail` ≤ 3000。
  - `overview.background`、`overview.scopeItems[].detail`、`components[].usageNotes`、`components[].usageExample` ≤ 4000。
  - `overview.notes` ≤ 6000。
  - `cookies` ≤ 16384。
  - `overview.markdown` ≤ 64000。
  - `uiTree` ≤ 65536。
- 容器上限
  - `services` 深度 ≤ 6、属性数 ≤ 16、项数 ≤ 16、字符串长度 ≤ 1024、字节数 ≤ 16384。
  - `services[]` 深度 ≤ 5、属性数 ≤ 16、字符串长度 ≤ 1024、字节数 ≤ 4096。
  - `aliases` 深度 ≤ 2、项数 ≤ 16、字符串长度 ≤ 512、字节数 ≤ 4096。
  - `container` 深度 ≤ 7、属性数 ≤ 32、项数 ≤ 32、字符串长度 ≤ 1024、字节数 ≤ 16384。
  - `cookies` 深度 ≤ 2、属性数 ≤ 64、字符串长度 ≤ 4096、字节数 ≤ 16384。
  - `headers` 深度 ≤ 2、属性数 ≤ 32、字符串长度 ≤ 4096、字节数 ≤ 16384。
  - `rules` 深度 ≤ 8、属性数 ≤ 64、项数 ≤ 100、字符串长度 ≤ 16384、字节数 ≤ 131072。
  - `boardIds` 深度 ≤ 2、项数 ≤ 32、字符串长度 ≤ 64、字节数 ≤ 4096。
  - `source` 深度 ≤ 4、属性数 ≤ 16、项数 ≤ 16、字符串长度 ≤ 1024、字节数 ≤ 4096。
  - `source` 深度 ≤ 8、属性数 ≤ 32、项数 ≤ 128、字符串长度 ≤ 1024、字节数 ≤ 65536。
  - `source` 深度 ≤ 4、属性数 ≤ 16、项数 ≤ 16、字符串长度 ≤ 524288、字节数 ≤ 524288。
  - `device` 深度 ≤ 1、属性数 ≤ 4、字符串长度 ≤ 40、字节数 ≤ 256。
  - `context` 深度 ≤ 5、属性数 ≤ 16、项数 ≤ 16、字符串长度 ≤ 4096、字节数 ≤ 16384。
  - `boards` 深度 ≤ 7、属性数 ≤ 32、项数 ≤ 20、字符串长度 ≤ 1024、字节数 ≤ 32768。
  - `boards[].device` 深度 ≤ 1、属性数 ≤ 4、字符串长度 ≤ 40、字节数 ≤ 256。
  - `boards[].context` 深度 ≤ 5、属性数 ≤ 16、项数 ≤ 16、字符串长度 ≤ 4096、字节数 ≤ 16384。
  - `anchor` 深度 ≤ 2、属性数 ≤ 5、字节数 ≤ 2048。
  - `anchor.point` 深度 ≤ 2、属性数 ≤ 2、字节数 ≤ 128。
  - `ops` 深度 ≤ 11、属性数 ≤ 64、项数 ≤ 64、字符串长度 ≤ 262144、字节数 ≤ 524288。
  - `ops[]` 深度 ≤ 10、属性数 ≤ 32、项数 ≤ 128、字符串长度 ≤ 262144、字节数 ≤ 524288。
  - `ops[].args` 深度 ≤ 9、属性数 ≤ 32、项数 ≤ 128、字符串长度 ≤ 262144、字节数 ≤ 524288。
  - `sections` 深度 ≤ 4、属性数 ≤ 16、项数 ≤ 32、字符串长度 ≤ 512、字节数 ≤ 32768。
  - `boards` 深度 ≤ 10、属性数 ≤ 32、项数 ≤ 32、字符串长度 ≤ 262144、字节数 ≤ 524288。
  - `links` 深度 ≤ 5、属性数 ≤ 16、项数 ≤ 64、字符串长度 ≤ 512、字节数 ≤ 65536。
  - `elements` 深度 ≤ 4、属性数 ≤ 16、项数 ≤ 64、字符串长度 ≤ 20480、字节数 ≤ 131072。
  - `launchArgs` 深度 ≤ 2、项数 ≤ 16、字符串长度 ≤ 256、字节数 ≤ 4096。
  - `uiTree` 深度 ≤ 8、属性数 ≤ 32、项数 ≤ 128、字符串长度 ≤ 1024、字节数 ≤ 65536。
  - `targets` 深度 ≤ 5、属性数 ≤ 16、项数 ≤ 20、字符串长度 ≤ 2048、字节数 ≤ 65536。
  - `targets[]` 深度 ≤ 4、属性数 ≤ 16、字符串长度 ≤ 2048、字节数 ≤ 8192。
  - `results` 深度 ≤ 4、项数 ≤ 64、字节数 ≤ 32768。
  - `options` 深度 ≤ 4、项数 ≤ 8、字节数 ≤ 16384。
  - `snapshot.charts[].detailRows` 深度 ≤ 3、属性数 ≤ 20、项数 ≤ 120、字符串长度 ≤ 240、字节数 ≤ 65536。
- stdio 单行 JSON-RPC 请求 ≤ 1048576 字节。超限丢弃该行并返回错误，不影响后续请求。
<!-- /limits -->

## 5. 设备选择规则与 App 容器上下文（不要一律用默认手机）

建板时必须根据页面的目标端选择 `device` 参数，**禁止所有页面一律使用默认手机**：

<!-- devices -->
- `phone`（`390×844`，mobile，手机）
- `phone-small`（`360×640`，mobile，小屏手机）
- `tablet`（`768×1024`，tablet，平板）
- `desktop`（`1440×900`，pc，桌面）
- `desktop-wide`（`1920×1080`，pc，宽屏桌面）
- `iphone-se`（`375×667`，mobile，iPhone SE）
- `iphone-13-mini`（`375×812`，mobile，iPhone 13 mini）
- `iphone-14`（`390×844`，mobile，iPhone 14）
- `iphone-15-pro`（`393×852`，mobile，iPhone 15 Pro）
- `iphone-15-pro-max`（`430×932`，mobile，iPhone 15 Pro Max）
- `iphone-16-pro`（`402×874`，mobile，iPhone 16 Pro）
- `iphone-16-pro-max`（`440×956`，mobile，iPhone 16 Pro Max）
- `iphone-air`（`420×912`，mobile，iPhone Air）
- `iphone-duo-outer`（`466×678`，mobile，iPhone Duo 外屏）
- `iphone-duo-unfolded`（`951×669`，mobile，iPhone Duo 内屏）
- `pixel-8`（`412×915`，mobile，Pixel 8）
- `galaxy-s24`（`360×780`，mobile，Galaxy S24）
- `ipad-mini`（`744×1133`，tablet，iPad mini）
- `ipad-air-11`（`820×1180`，tablet，iPad Air 11"）
- `ipad-pro-13`（`1032×1376`，tablet，iPad Pro 13"）
<!-- /devices -->

iPhone Air 安全区为推测。iPhone Duo 内外屏沿用旧原型画布取值，状态栏在右侧竖排，均可切换方向。外屏默认竖屏，内屏默认横屏。

- **自定义尺寸**：`{ "w": 宽, "h": 高 }`（正数像素）

### 设备与 App 容器上下文（`context`）

`miyoo_upsert_board` 支持 `context` 参数（对象或 `null` 清除，对象内任意单键传 `null` 可删除该键，并支持 `x-*` 扩展键）：

- **`orientation`**：`portrait`（竖屏，大多数移动端/平板预设默认）或 `landscape`（横屏，非 PC 设备切换方向时自动互换宽高与横屏安全区；例外：`iphone-duo-unfolded` 默认 `landscape`）。
- **`host`**：宿主类型，如 `app-ios`、`app-android`、`browser` 或自定义字符串。当设备为手机或平板、源为真实页面且 `host` 为 `app-ios` / `app-android` 时启用 App 容器模式。
- **`navigation`**：`stack`（默认，点击页面内同源链接压入二级页面栈，上限 8 层）或 `single`（仅单层，不拦截压栈）。
- **`statusBarColor`**：`#RGB` 或 `#RRGGBB`，覆盖主层状态栏底色；二级页面不继承宿主 `tabBar` 与 `statusBarColor`。
- **`safeArea`**：`{ top?, right?, bottom?, left? }`（非负数 px，传 `null` 删除单边或整组）。
- **`safeAreaMode`**：`auto`（默认）、`inset`（画板外壳留白并清零注入变量）或 `cover`（全屏铺底并注入 `--miyoo-safe-*` 变量）。
- **`safeAreaAdapt`**（兜底，传 `null` 清除）：仅用于改不动业务代码且因顶部通顶封面无法切 `inset` 的 Web 存量页，支持 `{ rules?: [{ selector, edge, mode, base? }], css? }`；仅在移动端 Web 的 `cover` 模式生效，`mode` 支持 `padding` / `margin` / `offset` / `translate` / `height-add`，`css` 严禁 `@import` / `url()` / `expression()` / 反斜杠转义 / `</` 等危险语法，推荐引用 `var(--miyoo-safe-top, 0px)` 等动态变量。
- **`clientType` / `version`**：配合服务的「容器适配器」（本机 profile 的 `services[].container`）使用，作为 `${clientType}`、`${version}` 的取值，例如 `ios`、`3000`；适配器会把画板模拟成真实 App 容器（URL 参数、本地缓存、JSBridge 桩），写法见 `docs/conventions/server-bridge/container-adapters/README.md`。
- **`tabBar`**：底部 Tab 配置 `{ items: [{ id, label, icon, path? }], active? }`（2–5 项）：
  - `id` 在 `items` 内唯一；`active` 指向默认高亮项 `id`（缺省或无效时回退首项并给出 warning）。
  - `path` 为同服务根相对路径（以 `/` 开头，如 `"/home"`、`"/bag?sort=hot"`）；缺省或非法时点击提示未配置页面。
  - `icon` 仅支持画布内置图标键名（未知名自动回退 `LayoutGrid` 并给出 warning），完整可用键名：<!-- icons -->`Activity`, `AlignCenter`, `AlignCenterHorizontal`, `AlignCenterVertical`, `AlignEndHorizontal`, `AlignEndVertical`, `AlignHorizontalSpaceBetween`, `AlignJustify`, `AlignLeft`, `AlignRight`, `AlignStartHorizontal`, `AlignStartVertical`, `AlignVerticalSpaceBetween`, `ArrowDown`, `ArrowDownUp`, `ArrowLeft`, `ArrowLeftRight`, `ArrowRight`, `ArrowUp`, `BarChart3`, `Bell`, `BetweenHorizontalStart`, `Bold`, `Bookmark`, `BookOpen`, `Briefcase`, `Calendar`, `Camera`, `Check`, `ChevronDown`, `ChevronRight`, `ChevronsLeft`, `ChevronsRight`, `CircleHelp`, `ClipboardCheck`, `Clock`, `Cloud`, `Code`, `Compass`, `Component`, `Cpu`, `CreditCard`, `Copy`, `Crosshair`, `Database`, `Download`, `Ellipsis`, `Eraser`, `ExternalLink`, `Eye`, `EyeOff`, `FileText`, `Film`, `Flag`, `Focus`, `Folder`, `FolderOpen`, `Gift`, `Globe`, `Hand`, `Heart`, `Home`, `ImagePlus`, `Info`, `Layers`, `LayoutGrid`, `Link`, `Link2`, `List`, `ListTodo`, `LockKeyhole`, `Mail`, `MapPin`, `Maximize2`, `Menu`, `MessageSquare`, `MessageSquarePlus`, `MessagesSquare`, `Minimize2`, `Minus`, `Monitor`, `MonitorSmartphone`, `Moon`, `MousePointer2`, `Music`, `Navigation`, `Package`, `PaintbrushVertical`, `PaintBucket`, `Palette`, `PanelLeft`, `PanelLeftClose`, `PanelLeftOpen`, `PanelRight`, `Paperclip`, `Phone`, `PictureInPicture2`, `Pencil`, `Pin`, `PinOff`, `Plug`, `Plus`, `RectangleHorizontal`, `RectangleVertical`, `Redo2`, `RefreshCw`, `Rocket`, `RotateCcw`, `Scan`, `Search`, `SendHorizontal`, `SeparatorHorizontal`, `SeparatorVertical`, `Settings`, `Share`, `Shield`, `ShoppingBag`, `ShoppingCart`, `SlidersHorizontal`, `Smartphone`, `Sparkles`, `Square`, `SquareDashed`, `SquareSquare`, `Star`, `Store`, `Sun`, `Tablet`, `Tags`, `Terminal`, `Ticket`, `Trash2`, `Tv`, `Type`, `Undo2`, `Upload`, `User`, `Users`, `Video`, `Wallet`, `Wifi`, `Workflow`, `X`, `Zap`<!-- /icons -->。

## 6. 默认摆放规则与语义相对定位

调用 `miyoo_upsert_board` 时**不推荐传绝对坐标 `x` / `y`**，请直接省略坐标（由容器自动落位）或传 `after: "<boardId>"` 语义相对定位：

<!-- layout -->
- 避开同一父节点（Section / 页面）下已有画板和上方 44px 标题带，水平间距 160px，垂直间距 120px（含标题带）。
- 落位优先顺序：语义相对定位 `after` 指定画板右侧 → 连线来源画板右侧 → 最近新增兄弟右侧 → 容器现有内容下方。
- 换行宽度按所属容器（Section）的实际宽度计算，且换行左缘与容器左缘对齐（无固定行宽硬截断，不硬回 `x = 0`）。
- 不推荐主动传绝对坐标 `x` / `y`；需要紧跟某块画板时传 `after: "<boardId>"`（省略 `parent` 时自动继承参考画板所属容器）。
<!-- /layout -->
- **主线第一排 + 分支多行排版铁律（`miyoo_plan_boards`）**：
  - **第一排（`row: 0`）固定定位核心主线流程，从左往右排布**；
  - **分支流程、弹窗/二级子页、异常/辅助状态页必须通过 `branchOf: "<sourceBoardId>"` 或 `row: 1, 2...` 往下分多行排布，禁止把所有页面无脑排成一长排**；
  - 传入 `branchOf` 且未显式指定 `row` 时，自动将其分配到分叉源画板的下一行（`sourceRow + 1`，同源多分支依次往下分行 `sourceRow + 1, +2, ...`）且默认 X 坐标对齐分叉源画板；
  - 若整批画板均未传 `row` / `branchOf` / `x` / `y` 且单行数量超过 5 块，也会自动折行向下排布，避免拉成长蛇。
- **顶层场景默认归入、内部子框按需创建**：调用 `miyoo_upsert_board` 前先查 `miyoo_get_state`，**默认选择语义最匹配的顶层左侧导航场景（`role: "scene"`，含 0 画板空场景）作为 `parent`**（无匹配时搭配 `parentTitle` 自动新建顶层场景）；仅在用户明确要求划分场景内部视觉子框（`role: "section"`）时才套内部 Section。
- **按需调整**：若需调整标题、设备（变大时会自动避让邻居并按需外扩显式 Section）、状态或更换父节点，直接调用 `miyoo_upsert_board` 传入对应字段；若需删除元素，调用 `miyoo_remove`。
- **坐标保护红线**：已有画板坐标由用户掌控，同父容器更新时传入 `x` / `y` / `after` 会被忽略并返回 warning（仅新建画板或更换 `parent` 时落位）；整体重排仅由用户在画布主动触发「自动整理」，**严禁直接编辑 `canvas/layout.json`，严禁为调整位置先删再建已有画板**。

## 7. 改完自查

每次批量或单次修改后，务必：
1. 调用 `miyoo_get_state` 核对新增/修改的画板、连线、父子关系与坐标是否符合预期；
2. 调用 `miyoo_status` 检查画布服务是否运行、当前指向项目是否正确，以及诊断信息（`diagnostics`）是否有 `error`。

## 8. 多工作树并行预览与绑定规则

多个 Agent 在不同子工作树并行开发时，画布描述文件始终写回主检出目录 `canvas/`，本地服务通过独立「预览」隔离展示：

1. **登记与续期预览**：调用 `miyoo_register_preview({ serviceId, origin, agentName, label, previewId?, ttlMs? })` 向画布服务登记纯内存预览（默认 TTL `60s`，支持 `5_000..300_000` ms 心跳续期）。返回 `previewId`、反代三级子域 `proxyOrigin`（`<previewId>.<service>.<slug>.miyoo.localhost:<port>`）以及可用空闲端口建议 `suggestedPort`。
2. **绑定到画板**：调用 `miyoo_upsert_board` 时传 `preview: "<previewId>"` 写入 `board['x-preview']`；未绑定的画板继续使用主预览。
3. **解绑回主预览**：合入主分支或改用主服务时，传 `preview: null` 移除 `x-preview`；省略 `preview` 参数则保持原有绑定不变。
4. **掉线与恢复行为**：预览 TTL 过期或调用 `miyoo_unregister_preview` 下线后，绑定该预览的画板会明确显示「预览已下线」，**不会自动改绑回主预览或清理画板**；使用相同 `previewId` 重新登记后会自动恢复显示。

## 9. 连线元素锚点规则（anchor）

调用 `miyoo_upsert_link` 时，**仅在同一 Section / 同一场景内建连线（不跨 Section 建连线）**，且**连线要从触发它的元素连出**，通过 `anchor`（支持 `selector`、`text`、`point`、`side`、`route`）定位源画板内元素外缘四向中点：

1. **尽量给稳定的 `selector`**：优先使用稳定的 `data-*` 属性（如 `[data-testid="submit-order"]`），其次使用唯一 `id`（如 `#cta`），避免依赖易变的 DOM 层级路径（如 `div > div:nth-child(3)`）；同源嵌套子帧可使用 `miyoo-frame:["#frame","#target"]`。无法定位选择器时再退而使用 `text` 或归一化坐标 `point`（`x` / `y` ∈ `[0, 1]`）；多路由画板可用 `route` 限定匹配路由。
2. **默认留空才走板边**：**无法确定触发元素时才不写 `anchor`**（此时从源画板边缘连出）。
3. **出口方向按需指定 `side`**：默认按目标画板方位与最短引线原则自动选侧；需要强制指定从元素哪一侧连出时写 `side`（`top` / `right` / `bottom` / `left`）。
4. **增量更新与清除**：后续调用 `miyoo_upsert_link` 传入 `anchor` 时仅合并更新本次传入的字段（未传字段与已有 `anchor` 均保留）；传 `anchor: null` 可清除整条连线的锚点。

## 10. 接收画布修改单与回执闭环

0. **强制走 MCP 工具（严禁直接读写 `canvas/changes.json`）**：必须通过 `miyoo_get_changes` / `miyoo_ack_changes` / `miyoo_report_changes` 领取和回报修改单（在宿主挂载环境中请从 `<mcp_servers>` 查找 `miyoo-canvas` 开头的服务器名，如 `miyoo-canvas_xxxx`，切勿硬猜 `miyoo`），**禁止绕过工具直接读取或修改 `canvas/changes.json`**（否则画板无法显示进度、光效与完成态，且会导致修改单卡死）。
1. **读取最新批次**：收到宿主唤醒通知后，先调用 `miyoo_get_changes` 获取指定 `batchId`（或当前会话自动定位的活动批次）的最新 `items` 与 `payloadHash`。因用户在接单前可能继续直发或撤回条目，**一律以 `miyoo_get_changes` 和 `miyoo_ack_changes` 返回的 `items` 为准**，勿依赖唤醒文案猜想条目数量。若返回条目带有 `sharedGuidance`（共享样式修改），请按其指引修改共享源头（组件、样式类或设计变量，勿在元素上硬写）；若 `note` 明确要求只改这一个，以 `note` 为准。
2. **携带 `payloadHash` 确认接单**：调用 `miyoo_ack_changes({ batchId, payloadHash })` 确认接单（同时自动亮起协作光标并定位到第 1 条待处理画板/元素）。若期间批次发生合并或撤回改写，工具将返回 `409 BATCH_PAYLOAD_CHANGED` 并附带最新 `items` 与 `payloadHash`（批次状态保持不变）；此时请先调用 `miyoo_get_changes` 重读最新内容后再重新接单。
3. **逐项改完回执与接力下一批**：完成修改后，调用 `miyoo_report_changes` 按批次中各条目的 `id` 与 `revision` 上报改完（最高推进至待验证 `done`，不可自行标为 `verified`）。每回执一项，光标与元素流光会自动平滑切换到同批次下一条未完成条目，整批完成后自然淡出；`miyoo_get_changes` 等只读查询不会触发光标。若返回结果包含 `nextBatchIds`（或 `pendingBatchCount > 0`），说明已有后续排队批次，请继续调用 `miyoo_get_changes` 领取下一批处理。

## 11. 业务项目设计系统 3 级按需识别与启用指引

在业务项目中搭建或改造页面时，先识别项目当前的设计系统状态，再按以下 3 级策略执行（禁止一刀切注入外部组件库）：

1. **存量项目（已有自有组件库或自定义规范）**：检测到项目已安装自有 UI 组件库依赖（如 Ant Design、MUI、shadcn/ui、Element Plus、Arco 等）或存在自定义 `DESIGN.md` / 工程设计规范时，**严格沿用原项目技术栈与组件体系，不注入 `@zhoujieh/miyoo-design` 或 `@astryxdesign/*`**。
2. **已接入 `miyoo-design` 的项目**：检测到项目依赖 `@zhoujieh/miyoo-design`（如官方演示项目或配置了自定义项目主题包的新项目）时，**先调用项目内 Astryx CLI 检索基础与扩展组件、页面模板及项目主题再写代码**，勿凭记忆猜测组件 API（支持 `--zh --dense --json`）：
   - 检索组件与文档：`npx astryx search <关键词> --json`、`npx astryx component <组件名> --zh --dense`、`npx astryx docs miyoo-adoption`；
   - 检索模板与主题：`npx astryx template list --json`、`npx astryx theme list --json`。
3. **空白新项目（未指定组件库）**：当用户从零搭建页面且未指定技术栈/组件库时，默认引导按需安装**固定精确版本**的 Astryx 底座（`0.7.28`）与开源 `@zhoujieh/miyoo-design`（通过公开 GitHub Release `.tgz` 分发，可选用内置 `miyoo` / `canvas` 主题或基于 `defineTheme()` 新建项目主题包）：
   - 锁版安装依赖：`@astryxdesign/core@0.7.28`、`@astryxdesign/theme-neutral@0.7.28`、`https://github.com/zhoujieh/miyoo-design/releases/download/miyoo-design-v0.2.0/zhoujieh-miyoo-design-0.2.0.tgz` 及开发依赖 `@astryxdesign/cli@0.7.28`（不留 `^`/`~` 浮动前缀，并在 `astryx.config.mjs` 注册 `integrations: ['@zhoujieh/miyoo-design']`）；
   - 同时为项目生成一份轻量 `DESIGN.md` 红线页（记录所选主题/主色、字阶与圆角规则、组件边界），后续页面开发与修改单均以该 `DESIGN.md` 与 CLI 检索结果为准。

## 12. 需求看板与多期指标快照

项目支持通用需求看板文档（`canvas/requirement-board.json`）与多期指标快照（`canvas/metrics-snapshots.json`）分离存储，互不覆盖：

1. **读取现状**：调用 `miyoo_get_requirement_board` 查看当前看板内容与各期快照摘要；传入 `snapshotId` 可获取单期完整 KPI 与图表数据。
2. **写入或局部更新需求概览**：调用 `miyoo_upsert_requirement_board`（默认 `merge: true` 局部合并更新，避免误清空未传入的 `overview`、`tracking` 或 `references`；外部链接仅允许 `http:` / `https:`）。概览写作须严格遵守以下 5 条规范：
   - **4 要素必填分工**：`overview.background`（背景）1–2 句讲清为什么做（≤ 20 字/条）；`overview.currentState`（现状）1–2 句讲清目前卡点或当前版本现状（≤ 20 字/条）；`overview.goals`（目标）2–3 条动词开头、可核验的产出结果（≤ 20 字/条）；`overview.progress`（当前进度）1–2 句讲清正在做什么、做到哪一步、还差什么（≤ 20 字/条）；`overview.markdown` 为可选精简补充，仅放「核心改动（3–4 条）」与「边界与不做（1–2 条）」；`overview.scopeItems` 只给精简短标题（≤ 12 字）与定位字段（`linkedSceneId`/`linkedBoardId`），不写与正文重复的长副标题
   - **极简控字**：整篇概览精简克制，每条要点 ≤ 1 句（尽量 ≤ 20 字，侧栏 1 行扫完不折行），不复述 PRD 流水账、不写像素值/字段名/细节交互说明
   - **排版硬禁令**：`overview.markdown` 只允许 `##` 二级标题与一级短要点（或 2–3 列简表），严禁多层嵌套缩进列表、严禁超过 2 行的长段落、单个章节不超过 5 条
   - **不重复**：`background` / `currentState` / `goals` / `progress` 已写的内容，不要在 `markdown` 中重复再写一遍
   - **标点风格**：短句与条目末尾不加中文句号
3. **新增或更新单期数据快照**：调用 `miyoo_upsert_metrics_snapshot({ snapshot })`，按 `snapshot.id` 幂等更新一期快照（保留历史期次，支持 `comparison-bar` / `trend-line` / `distribution-bar` / `funnel` 四类通用图表）。
4. **刷新机制**：当画布服务在线时，工具优先走本地 HTTP API 写入并通过 SSE 实时刷新所有打开该项目的客户端；服务离线时自动回退原子落盘 `canvas/`。

## 13. 项目组件库

项目组件库通过四层存储实现跨项目复用、跨机共享与真实源码直连：本机挂载指针 `component-library.local.json`（L0，`profileDir`）、只读仓内清单 `manifestPath`（L1）、本机跨项目共享索引 `~/.miyoo/component-libraries/<key>.json`（L2，加锁防并发覆盖）以及项目级脱敏快照 `canvas/component-library.json`（L3，禁止含 `repoPath` 等宿主机绝对路径）。

1. **单一最新基准原则**：多端或多库项目只收录业务认定的唯一最新基准库（如跨端项目以最终基准端组件库为准），严禁混收旧库与待淘汰老封装；废弃组件通过 `removeComponentIds` 显式下架。
2. **真实源码直连与零污染**：本机源码目录通过 `localMount.repoPath` 写入 `profileDir`（L0），共享索引存于 `~/.miyoo/component-libraries/`（L2），绝不往组件库仓库写入任何未跟踪配置文件，也绝不把宿主机绝对路径写入项目 Git 快照 `canvas/component-library.json`。
3. **面向场景组织内容**：`source.name` 精炼简短；每个组件必须写清一句话 `summary`、适用场景 `whenToUse` 与不适用 `whenNotToUse`（每条 ≤ 20 字、段尾不加句号、不写空泛套话）；有独立演示页 URL 填 `previewUrl`，有样图存入项目 `canvas/assets/components/` 并填入相对路径。
4. **双向迭代闭环**：查选型时先调 `miyoo_get_component_library`（默认返回紧凑目录摘要，避免大库爆上下文；传 `componentIds` 可拉取完整 `props`/`usageExample`/`rules` 及实时 `docContent`）再作答，并通过 `miyoo_upsert_component_library({ recommend })` 广播内存瞬态推荐（TTL 30 分钟，零写盘）；仅在用户明确要求新增或改造组件时，才修改 `repoPath` 内组件源码与文档（仅接入或查看组件库时严禁改动组件源码），完成后调用 `miyoo_upsert_component_library` 刷新索引。

### 组件旁挂舞台规范

1. **旁挂目录与零侵入**：独立舞台统一放在业务项目 `canvas/stage/` 并配套独立 dev 配置（如 `vite.stage.config.ts` / webpack 旁挂），严禁改动业务 `src/`，严禁进入生产构建产物
2. **复用 `miyoo-stage-kit` 基座**：引入 `@miyoo/mcp` 提供的 `stage-kit/miyoo-stage-kit.js` 与 `miyoo-stage-kit.css`（`mountMiyooStage({ root, stories })`），支持 `?c=<storyId>&variant=<id>&theme=<light|dark>`；若支持双主题，在 `source.stage` 中显式声明 `{ viewport?: "auto" | "mobile", themes?: ["light", "dark"] }`
3. **旋钮收敛与真组件驱动**：每个组件只声明 2–5 个核心视觉或状态旋钮（`enum` / `boolean` / `text` / `action`），同进程直接调用真实组件渲染，严禁手画假组件、严禁自画顶栏或调试日志
4. **兜底策略**：依赖登录态、真实后端接口或原生桥接的组件不强行搭舞台，改用 `previewImages` 样图或文档兜底
