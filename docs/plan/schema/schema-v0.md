# 描述文件 schema v0（已定稿；实现与验证见 `packages/schema/`）

日期：2026-12-09　状态：**已定稿 v0**（S2）。草案 1 经独立评审（Opus 5.5，5 阻断 / 9 重要 / 10 建议）后重写为草案 2；Codex 在 `packages/schema/` 实现了五份 JSON Schema、校验器、原子读写库与本机覆盖层（32 项测试全过，10 个反例各得预期错误），并把真实场景 A（69 板、2 连线、6 分组、27 子分组、8 个本机访客覆盖）完整转换通过；转换暴露的问题已并入本文（见 §11）。取代方案 v5 §3 的示意。标记 **实测**（有仓库内证据）/ **推测**（待验证）。

## 0. 设计原则

1. **极少必填，其余可选，未知字段原样保留**。层级用到哪层写哪层。
2. **ID 稳定、与标题无关**，所有引用用 ID；改名、挪位置、重排都不换 ID；「删除后不复用」只是**尽力而为**（工具生成的 ID 带随机后缀；人手写的语义 ID 被复用时，标注靠快照提示，见 §5）。
3. **内容与布局分文件**是**默认分工**，不是硬隔离：人与 Agent 默认改内容，画布界面默认改布局，但两边都可能写两个文件。
4. **并发令牌 = 磁盘上文件字节的哈希（etag）**，不是文件里的计数器；文件里**没有 `rev`**（见 §6）。
5. **单位**：长度一律 CSS px；世界坐标原点左上，x 向右、y 向下；归一化坐标取 0～1。
6. **只存事实与意图，不存派生物**：缩略图、截图、元素检查结果放缓存目录，不进描述文件。
7. **严格 JSON**：不支持注释；**新文件与新增值**用规范格式（2 空格缩进、结尾换行）；**对已有文件做局部编辑时保留原格式、键序与未改字段的字节**（diff 最小）；整文件重排格式是一个显式操作，不在普通写入里发生；校验器检测**重复键**（`JSON.parse` 会静默取最后一个）。
8. **兼容规则**：版本串 `miyoo/0`；同一主版本内只增加**可选字段**，且新增字段必须能被旧读者安全忽略，否则升主版本；**所有枚举都是开放的**——读到未知取值给 warning 并按「回退行为」处理，不报 error；读到更高主版本时**拒绝写入**，只读打开并提示升级。
9. **扩展命名空间**：用户或第三方自加字段必须以 `x-` 开头（可放在任意对象上，原样保留）；**不带前缀的未知字段保留给官方后续使用**，校验器给 info（`UNKNOWN_FIELD`）而非 error。

## 1. 文件与信任边界

```
~/.miyoo/projects/<project-id>/            只在本机，可信
  profile.json     项目身份、服务登记、代理策略
  overrides.json   本机覆盖层（可选）
  thumbs/          缓存，永不进项目仓、不进安装包
<descDir>/                                 默认 ~/.miyoo/projects/<id>/canvas/，profile.canvasDir 可改（可在项目仓内）
  canvas.json      内容
  layout.json      布局
  annotations.json 坐标标注（可选）
```

- **哪些文件可以进项目仓**：只有 `descDir` 下的三个文件。`profile.json`、`overrides.json`、`thumbs/`、`~/.miyoo/config.json` **只在本机**。
- **信任边界**：`profile.json` 只能来自本机的 `~/.miyoo`；若在 `descDir`（项目仓）里发现 `profile.json`/`overrides.json`，校验器报 error `PROFILE_IN_REPO`，**不加载**。克隆来的仓库因此无法让代理去访问任意地址、改写策略或指定代码根。
- 项目 ID 在本机由目录名唯一保证；创建时检测重名。

## 2. `profile.json`

| 字段 | 必填 | 说明 |
| --- | --- | --- |
| `schema` | 是 | `"miyoo/0"` |
| `id` | 是 | 项目 ID，满足 **DNS 标签规则**：`^[a-z0-9]([a-z0-9]*(-[a-z0-9]+)*)$`，长度 2～30，**不含连续连字符 `--`、不以连字符开头结尾、不以 `xn-` 开头**，保留字（`canvas`、`www`、`api`、`miyoo`）不可用；创建后不改 |
| `name` | 否 | 显示名 |
| `codeRoot` | 否 | 代码根，**信任锚点**：绝对路径，或相对 profile 目录的路径（可含 `..`）；校验器只规范化，不报穿越；相对路径含 `..` 时给 warning `CODEROOT_RELATIVE_ESCAPE` |
| `canvasDir` | 否 | 描述文件目录，默认 `<profile 目录>/canvas` |
| `services[]` | 否 | 预览服务登记，见下 |
| `policy` | 否 | `stripFrameHeaders`（默认 `true`，剥掉 `frame-ancestors`、`X-Frame-Options`）；`stripCspSandbox`（默认 `false`）；`liveBudget` 覆盖全局默认（`{ "areaRatio": 0.14, "maxFrames": 4 }`，`areaRatio` 指占视口面积的比例） |
| `devices` | 否 | 自定义命名设备预设 `{ "name": {w,h} }` |

`services[]` 每项：

| 字段 | 必填 | 说明 |
| --- | --- | --- |
| `id` | 是 | 服务 ID，同项目 ID 的 DNS 标签规则 |
| `origin` | 是 | **纯来源**：`new URL(x).origin === x`（拒绝 userinfo、路径、尾斜杠）；**默认只允许回环地址**（`127.0.0.1`、`localhost`、`[::1]`），非回环须在 `~/.miyoo/config.json` 里 `allowNonLoopback` 显式确认；匹配一律比较解析后的 origin，**不做字符串前缀比较** |
| `aliases` | 否 | 同一上游的其他来源写法（如 `localhost` 与 `127.0.0.1`），用于改写 `Location`、判定同服务 |
| `label` / `command` | 否 | 显示名；启动命令（只记录，**不自动执行**） |
| `proxy` | 否 | 默认 `true`（走 H 形态代理，有桥）；`false` 直连，无桥，且跨站会丢 `SameSite=Lax` 登录 Cookie（S0-b 实测），校验器给提示 `DIRECT_LOSES_LAX_COOKIES` |
| `writes` | 否 | 写请求策略：`{ "mode": "block" | "allow", "allow": [ { "method": "POST", "path": "/login", "match": "exact" | "prefix" } ] }`，默认 `block`（只读）；**只覆盖经代理的同源请求**，页面直连的跨域 API 管不到；真正的保护是只读测试账号 |
| `originAgentCluster` | 否 | 默认 `true`（S1d 实测：画布长任务降为 0，但帧率不稳）；项目不兼容时可关 |
| `themeVia` | 否 | 怎么施加主题：`query`（`themeParam` 指定参数名）/ `bridge` / `color-scheme`；空则不支持主题 |
| `safeAreaRewrite` | 否 | 是否由代理把页面里的 `env(safe-area-inset-*)` / `constant(...)` 改写为画布提供的安全区变量；缺省手机与平板开启、PC 不改写；`false` 保留原样（页面自己处理）。仅改写 HTML/CSS 响应，单个响应超过 5 MiB 不改写并在画布提示；JS 动态写入的样式由页面桥补充改写，覆盖范围见 `docs/results/canvas/P24a结果.md`（**实测**常见路径，Shadow DOM 内部未覆盖） |

**代理主机名（已定）**：`<服务id>--<项目id>.miyoo.localhost:<固定端口>`（**单层**子域，用 `--` 连接；两个 ID 都禁用 `--`，所以可无歧义拆分）。依据：S0-b/S1c-2c 实测 `<label>.canvas.localhost` 同站成立（探针当时用的主机名是 `canvas`；2026-12-10 用户要求对外地址统一 `miyoo` 前缀，P26 已换为 `miyoo.localhost`，`*.localhost` 由浏览器本地解析的机制相同，**推测**换名不影响同站结论）；单层避免多层 `*.localhost` 的未测风险（**推测**多层可行，留待 P2 小探针，通过后可改为 `<服务>.<项目>.miyoo.localhost`）。每个服务独立主机，Cookie 与本地存储按服务隔离。总长度每段 ≤ 63。

## 3. `canvas.json`：内容

```json
{
  "schema": "miyoo/0",
  "title": "示例商城",
  "defaults": { "device": "phone", "theme": "light" },
  "groups": [ { "id": "flow-order", "title": "下单流程", "kind": "flow" } ],
  "pages":  [ { "id": "confirm", "parent": "flow-order", "title": "确认订单" } ],
  "scenes": [ { "id": "confirm-default-k3f9", "parent": "confirm", "title": "默认",
                "source": { "kind": "url", "service": "web", "path": "/confirm?state=default#/step1" },
                "status": "ready" } ],
  "links":  [ { "id": "l-submit-4m2x", "kind": "navigate", "from": "confirm-default-k3f9", "to": "paid-q7d1", "label": "提交订单",
                "anchor": { "selector": "button.submit" } } ]
}
```

### 3.1 层级、父子与顺序

- 平铺数组 + `parent` 引用：`pages[].parent` 指向分组；`scenes[].parent` 指向页面**或**分组（**可省**，省略即无归属，落在「未分组」）；`groups[].parent` **预留**（v0 校验禁止非空，以后放开即分组嵌套，不改数据形状）。
- **数组顺序就是同一父节点下的显示顺序**（真实源数据有分组排序，S1c-2b 实测）。同一分组下页面与直接挂载的场景混排时，**先页面（按 `pages` 数组顺序），后直接场景（按 `scenes` 数组顺序）**；有布局坐标的节点以坐标为准。转换时若源的全局数组顺序与子分组内顺序不同，**以子分组内顺序为准**（S2 真实场景转换中有 3 个子分组出现此情况，实测）。
- `group.kind`：`flow` / `state` / `free`（默认），开放枚举，未知按 `free`；只影响默认排布与连线样式。
- 区块、元素层不进 v0（二期随元素检查设计）。

### 3.2 场景 `scenes[]`

| 字段 | 必填 | 说明 |
| --- | --- | --- |
| `id` | 是 | `^[a-z][a-z0-9_-]{1,63}$`；**groups/pages/scenes/links 共用一个 ID 空间**，全文件唯一。工具生成格式：`<标题的英文或拼音 slug>-<4～6 位 base32 随机>`；人手写可用语义 ID；**不强制类型前缀** |
| `parent` | 否 | 见 §3.1 |
| `title` | 否 | 纯文本 |
| `source` | 是 | 见下 |
| `device` | 否 | 预设名或 `{ "w": 390, "h": 844 }`，缺省取 `defaults.device`，再缺省 `phone` |
| `theme` | 否 | `light` / `dark`（开放枚举）；缺省取 `defaults.theme`；预留 `locale`（字符串，v0 不使用） |
| `data` | 否 | `{ "mode": "real" | "mock", "note": "…" }`，默认 `real`；`mock` 在 v0 **只占位**：渲染同 `real`，加「模拟」徽标；规则字段（`rules`）二期以新增可选字段加入；`mock` 需要桥，只对经代理的场景生效，直连给 warning |
| `status` | 否 | **工作流状态**：`draft`（默认）/ `ready` / `todo` / `deprecated`；与 `source.kind` **互相独立**：`todo` + `url` = 实时页加「待接入」徽标；`todo` + `placeholder` = 占位框；未知值按 `draft` |
| `context` | 否 | 宿主上下文，**与 `device` 分开**：`{ "host": "<宿主 ID>", "safeArea": {top,bottom,left,right}, "clientType": "…", "version": "…", "orientation": "portrait|landscape", "statusBarColor": "#RRGGBB", "navigation": "stack|single", "tabBar": { "items": [{ "id": "…", "label": "…", "icon": "…", "path": "/…" }], "active": "<id>" } }`。**`host` 是用户可声明的宿主 ID（任意字符串，不报 `ENUM_UNKNOWN`）**，内置识别 `browser`（缺省）、`app-android`、`app-ios`，其余宿主由可信运行时（代理/桥）按 ID 适配；命名安全区预设等写 `x-` 前缀键（如 `x-safe-area-preset`）；用户自加键用 `x-` 前缀；**`orientation`**（开放枚举，大多数移动端与平板预设缺省 `portrait`，例外：`iphone-duo-unfolded` 缺省 `landscape`；仅手机与平板生效，PC 忽略；切换方向时互换宽高并换用对应方向安全区，页面不重载）；**`statusBarColor`**（`#RGB` / `#RRGGBB`，显式指定缩进模式下状态栏色带底色，缺省自动取页面顶部颜色，图标深浅随对比度自动反色）。**App 容器（`host` 为 `app-ios` / `app-android` 且设备为手机或平板时生效，PC 与 `browser` 宿主保持原行为）**：**`navigation`**（开放枚举 `stack` / `single`，缺省 `stack`：页面内同源整页导航压入多 iframe 页面栈，最多 8 层、同时挂载至多 3 层；`single` 禁用压栈；未知值报 `ENUM_UNKNOWN` 并按 `stack` 处理）；**`tabBar`**（底部 Tab，固定 49px，占据自身空间，仅出现在首页主层，二级页不继承）：`items` 2–5 项，每项 `{ id, label, icon, path? }`；`icon` 只认前端图标库键名（78 个，来源 `packages/canvas/src/ui/icon-names.mjs`），未知键名回退 `LayoutGrid`；`path` 须为以 `/` 开头、非 `//`、无 userinfo 与空白、控制符、反斜杠的同服务相对路径，缺省或非法时点击提示「该 Tab 未配置页面」且不切换；`active` 为默认激活项 `id`，缺省、重复或未命中时回退第一项；`items` 与 `tabBar` 内支持 `x-` 扩展键。私有参数 URL（含 userinfo、`__miyoo*` 前缀、所属服务 `themeParam`，或参数名分词后命中 `token`、`auth`、`session`、`sid`、`ticket`、`password`、`secret`、`signature`、`code`、`key` 等敏感词）一律不压栈，放行为当前层原生跳转，且不记录 query 原文。二级页面状态栏与安全区由各层页面桥独立协商，不继承宿主 `tabBar` 与 `statusBarColor`。**设备预设**：`device` 除原 5 个键外新增 12 个机型键（`iphone-se`、`iphone-13-mini`、`iphone-14`、`iphone-15-pro`、`iphone-15-pro-max`、`iphone-16-pro`、`iphone-16-pro-max`、`pixel-8`、`galaxy-s24`、`ipad-mini`、`ipad-air-11`、`ipad-pro-13`），每个预设属于 `mobile` / `tablet` / `pc` 三类之一，自带竖屏与横屏安全区；Android 机型安全区为 **推测**（低置信度），iPhone 与 iPad 为文档核对。 |
| `embed` | 否 | **仅覆盖**：`{ "bridge": false, "inspect": false }`；**传输方式（代理/直连）由 service 决定，场景不写**；沙箱页由代理在运行时检测，不在这里声明 |
| `readyWhen` | 否 | 渲染就绪信号：`{ "selector": "…" }` / `{ "event": "…" }` / `{ "delayMs": 800 }`（旧草案叫 `ready`，与 `status: "ready"` 易混，已改名） |
| `poster` | 否 | 参考图（设计稿/截图）路径或 http(s) URL，属事实而非派生物；缩略图拿不到时兜底 |
| `variantOf` | 否 | 指向另一个场景 ID，表示同一页面的不同设备/主题变体；v0 仅做关联，不影响渲染 |
| `code` | 否 | `[ { "path": "src/pages/confirm.tsx", "line": 12, "hash": "sha1:…" } ]`，`path` 相对 `codeRoot`；`hash` 由工具写入，过期提示（P6）用 |
| `notes` | 否 | 纯文本 |

`source`（判别字段 `kind`，开放枚举；未知值按 `placeholder` 渲染）：

- **`{ "kind": "url", "service": "web", "path": "/confirm?state=default#/step1" }`**：实时页。`path` 以 `/` 开头，**包含 search 与 hash**（哈希路由的参数就在 hash 里），**v0 不设 `params`**，也不允许自定义请求头（iframe 导航带不了请求头，代理按主机路由区分不了场景，且可能把令牌提交进仓库）。
- `{ "kind": "url", "url": "http://…" }`：**仅用于未登记的来源**；直连、无桥，校验器给 warning `SOURCE_DIRECT_URL`。`service`+`path` 与 `url` **二选一**。
- `{ "kind": "image", "src": "assets/confirm.svg" }`：静态图；`src` 为相对 `descDir` 的相对路径，或 `http(s)` URL；不得是绝对文件系统路径；相对路径**先 `realpath` 再检查**不越出 `descDir`；SVG 一律用 `<img>` 渲染，直接提供文件时加 `Content-Security-Policy: sandbox` 与 `X-Content-Type-Options: nosniff`。
- `{ "kind": "placeholder", "reason": "…" }`：占位。

**文本与注入**：`title`、`notes`、`label`、`reason`、`annotations[].text` 一律按**纯文本**渲染；描述文件来自不可信仓库时，MCP 把这些字段当**数据**返回给 Agent，不当作指令。

### 3.3 内置设备预设（CSS px）

`phone` 390×844、`phone-small` 360×640、`tablet` 768×1024、`desktop` 1440×900、`desktop-wide` 1920×1080。**预设名一经发布，尺寸不再修改**（改尺寸会让场景与标注一起漂移），新尺寸用新名字。

### 3.4 连线 `links[]`

`id`（**必填**，MCP 按它定位）、`kind`（`navigate` / `state` / `data` / `event`，开放枚举，未知按 `navigate` 样式画）、`from`、`to`（**必须是场景 ID**；全景档的分组间连线由场景连线聚合得到）、`label`、`anchor`（可选，触发元素：`{ "selector": "…", "text": "…", "route": "…", "side": "top|right|bottom|left", "point": {x,y} }`，`point` 为相对场景视口的归一化坐标，用于没有可靠选择器时；`side` 为开放枚举，指定从元素哪一侧外缘中点连出，缺省按目标方位与最短引线自动选侧，未知值报 warning 并按缺省处理；解析优先级 `selector` > `text` > `point`，`selector` 可用 `miyoo-frame:["#frame","#target"]` 表示同源嵌套子帧；元素找不到或不可见时回退板边起点）。

## 4. `layout.json`：布局

```json
{
  "schema": "miyoo/0",
  "nodes": {
    "flow-order": { "x": -40, "y": -80, "collapsed": false },
    "confirm":    { "x": 0, "y": 0 },
    "confirm-default-k3f9": { "x": 20, "y": 40 }
  },
  "view": { "x": 0, "y": 0, "zoom": 0.5, "focus": "confirm-default-k3f9" }
}
```

- **一个 `nodes` 表，以任意 ID（分组、页面、场景）为键**；值 `{ x, y, w?, h?, collapsed? }`。
- **子节点坐标相对其父容器的左上角**（挪动一个分组不需要改写子节点）；无父节点的节点为世界坐标。容器的 `w`/`h` 可省，省略时按子节点自动包络；场景的 `w`/`h` 缺省取设备尺寸。
- 没有位置的节点由画布按父容器和 `kind` 自动排布，**不写回**，除非用户拖动。布局里指向不存在 ID 的键是 warning，下次写 layout 时清理。
- `view` 是最近视图，可选。**没有 `canvasRev`**：布局是否落后于内容，靠悬空键与缺失键推断。

## 5. `annotations.json`：坐标标注

```json
{ "schema": "miyoo/0",
  "items": [ { "id": "a-8h2k", "scene": "confirm-default-k3f9", "point": {"x": 0.42, "y": 0.18},
               "text": "按钮太靠上", "author": "me", "createdAt": "2026-12-09T08:00:00Z",
               "status": "open", "route": "#/step1",
               "device": {"w": 390, "h": 844}, "scrollY": 0, "sceneTitle": "默认" } ] }
```

- `point` 归一化，**相对创建时的设备尺寸与滚动位置**；`device`、`scrollY`、`sceneTitle` 是创建时快照：设备变了、`sceneTitle` 与现在不同时，画布提示「标注可能已漂移或已换对象」。长页面用 `scrollY`（文档坐标 = `scrollY` + 视口坐标）。
- `status`：`open` / `resolved` / `orphaned`（开放枚举）。**场景被删除时标注不删，标为 `orphaned` 保留**。
- **`items[].id` 在本文件内唯一**（与 `canvas.json` 的 ID 空间相互独立，不要求跨文件唯一）。重复是 error `ID_DUPLICATE`（2026-12-09 P3 评审后补定）。`text` 必须是去掉首尾空白后非空的字符串（空评论由写接口拒绝，校验器对既有文件只报 warning）。

## 6. 并发写入与跨文件一致

1. **令牌 = 文件内容哈希**：读返回 `{ data, etag }`（`etag = sha256(文件字节)`）；写带 `expectedEtag`，在文件锁内**重新读盘算哈希再比较**，一致则写**同目录临时文件再原子 `rename`**；不一致返回冲突（含当前 etag 与差异摘要），**不自动覆盖**。外部修改（Agent 的文件编辑、`git checkout/merge`）因此一定能被发现；服务监听文件变化，发现外部修改就重新加载，**不判定为回滚**。
2. **文件里不放计数器**：描述目录放进项目仓时，不会每次写入都改同一行造成分支冲突。
3. **MCP 提供语义操作**（`upsertScene`、`updateLink`、`moveNodes`、`deleteNode`…），在服务端加锁后对**最新内容**执行，只在**同一实体**被并发修改时报冲突（实体级内容哈希）；MCP 进程是 HTTP 服务的**薄客户端**，不自己持文件锁。`layout.json` 的批量位置更新按键**合并**（merge patch），不做整文件比较并替换。
4. **删除一个场景**：服务依序处理 `canvas.json`（含指向它的连线）→ `layout.json`（清键）→ `annotations.json`（标 `orphaned`）；每个文件各自比较并替换，中途崩溃只留悬空引用（warning），可自愈。

## 7. 校验

两层：**结构**用 JSON Schema（Draft 2020-12，`packages/schema/schema/`）；**引用与安全**用代码。输出列表 `{ level, path, code, message }`，`code` 稳定可测。主要检查：

- error：`ID_DUPLICATE`（全局 ID 空间）、`REF_DANGLING`（`parent`、`link.from/to`、`variantOf`、`defaults` 等）、`LINK_ENDPOINT_NOT_SCENE`、`PARENT_INVALID`（场景的 parent 必须是页面或分组；页面的 parent 必须是分组；分组 parent 在 v0 必须为空）、`DUPLICATE_KEY`（重复键）、`SCHEMA_MAJOR_UNSUPPORTED`、`PROFILE_IN_REPO`、`SOURCE_BOTH_FORMS`（`service+path` 与 `url` 同时给）、`PATH_ESCAPES_BASE`（`image.src`/`code[].path` 先 `realpath` 后越出基目录，或是绝对文件系统路径）、`ORIGIN_NOT_PURE`、`ORIGIN_NOT_LOOPBACK`（未被本机配置允许）。
- warning：`SERVICE_UNREGISTERED`（场景引用的服务不在 `profile.services`；**canvas.json 的合法性不依赖本机 profile**，渲染为占位）、`SOURCE_DIRECT_URL`、`DIRECT_LOSES_LAX_COOKIES`、`LAYOUT_KEY_DANGLING`、`ANNOTATION_SCENE_MISSING`、`ENUM_UNKNOWN`（未知枚举值及其回退行为，含 `context.orientation`、`context.navigation`）、`CODEROOT_RELATIVE_ESCAPE`、`MOCK_WITHOUT_BRIDGE`、`DEVICE_PRESET_UNKNOWN`、`TAB_ID_DUPLICATE`（Tab `id` 重复，取首项）、`TAB_ICON_UNKNOWN`（未知图标键，回退 `LayoutGrid`）、`TAB_ITEM_PATH_INVALID`（Tab 路径不是同服务相对路径，按未配置页面处理）、`TAB_ACTIVE_UNKNOWN`（`tabBar.active` 未命中任何项，回退第一项）。
- info：`UNKNOWN_FIELD`（不带 `x-` 前缀的未知字段）。

## 8. 与真实场景 A 的映射（验证用）

- 源「场景」→ `groups`（`flow`/`state`）；源「板」→ `scenes`；源页面地址→ 转换器按 `host:port` 生成 `profile.services`，场景写 `service + path`；静态素材→ `image`；「待接入」→ `status: todo` + `placeholder`；设备预设→ `device`；App 宿主、安全区、客户端类型→ `context`；连线→ `links`，元素锚点→ `anchor`；源截图素材→ `poster`；沙箱隔离状态页→ **无需字段**（运行时检测）。
- **本机覆盖层**：真实场景有「基础配置 + 本机访客覆盖」（41 个地址的基础配置里 28 块待接入，覆盖后 8 块变成可导航 H5，S1c-2b 实测）。用 `overrides.json`（只在本机，只能来自可信 profile 目录）表达：`{ "scenes": { "<场景ID>": { "source": {…}, "status": "…", "theme": "…", "device": …, "context": {…} } } }`，**只允许覆盖这五项**（`source` 整体替换，`status`/`theme`/`device` 按字段覆盖，`context` 按键合并），**禁止改身份、父子关系、连线**；不进项目仓。S2 实测：覆盖层能还原这 8 块板的来源与状态；真实访客视图还会同时改变设备、命名安全区、评审标题、桥设置与一条连线，其中**连线、评审标题、桥协议不进覆盖层**——真正需要「同一页面的另一套环境视图」时，用 `variantOf` 另建一个场景。
- 源缺失的：持久世界坐标 → `layout.json`（转换时按分组推导，相对父容器）；统一板类型 → `source.kind`；就绪信号 → `readyWhen`（转换时留空）；标注坐标 → `annotations.json`（转换时无）。
- 源没有 `page` 层：不生成 `pages`，场景直接 `parent` 到分组。

## 9. 服务端与代理的约束（非 schema，记入这里供 P5 使用）

- **画布写接口只开在精确主机** `miyoo.localhost:<端口>`，写请求同时校验 **`Origin` 精确相等 + 随机口令**，不能依赖 `SameSite`（所有项目主机都与 `miyoo.localhost` 同站，被代理页面发出的请求会带上画布的 Lax Cookie，**推测**）。项目主机上只保留只读的 `/__miyoo/` 资源；**未知子域一律 404**（S0-b 探针里未匹配主机会落到画布处理，正式版不能照搬）；Host 白名单防 DNS rebinding。
- **桥的消息校验**：父页面只在 `event.source === 该 iframe 的 contentWindow` 且消息带该帧独立的随机口令时接受；沙箱页（来源 `"null"`）同样需要这两条，否则页面里任何嵌套的沙箱 iframe 都能冒充桥。
- **重定向**：上游 302 到外部 SSO 时 iframe 会离开代理主机（桥与 Cookie 丢失），是预期限制，写进用户文档；`aliases` 用于改写 `Location`。
- **缩略图缓存键** = 场景 ID + 解析后的 URL + 设备 + 主题 + locale + `context` + `data.mode` + 来源版本（来源版本：服务端对上游响应的 `ETag`/`Last-Modified` 或页面就绪后的内容哈希，P5 定）。
- **画布性能参数**（`liveBudget`、`areaRatio`）全局默认放 `~/.miyoo/config.json`，profile 只允许覆盖。

## 10. 草案 1 评审 §9 五个未决问题的结论

1. ID 生成：工具生成 `<slug>-<4～6 位 base32>`；不强制类型前缀；「不复用」尽力而为。
2. `params.headers`：**删除**；`params` 整体**删除**，参数写进 `path`；需要注入请求头时以后用服务级、本机专用的 `inject.headers` 放 `profile`，不进 `canvas.json`。
3. `data.mode: mock`：**保留占位**，三个前提见 §3.2。
4. 子域：`<服务>--<项目>.miyoo.localhost`（§2）；同一服务同时多实例（多工作区）v0 不支持，切换工作区即改本机运行时配置，需要时以后加实例标签。
5. `$schema`：**允许**，可选，原样保留，不参与版本判断；工具只在 `descDir` 位于仓库内时写指向本地 schema 文件的相对路径，不写网络地址。

## 11. S2 实现与真实场景转换后的补充结论

1. **实测**：五份 schema + 校验器 + 读写库 + 覆盖层已实现，`cd packages/schema && npm ci && npm test` 32 项全绿；CLI 对中性样例（`examples/schema-v0/`，约 80 KB）退出 0，10 个反例各得预期 error。唯一依赖 `ajv@8.20.0`（MIT，传递依赖 MIT/BSD-3-Clause）。最低 Node 22.13 未单独实跑（验证用 Node 24.19，**推测**可行）。
2. **实测**：真实场景 A 完整转换：69 板、2 连线、6 分组、27 页面（**子分组 → `pages`**，v0 不需要分组嵌套）、102 个布局节点；3 个登记服务全为回环；按默认策略校验无 error，仅 1 条 `ENUM_UNKNOWN`（宿主类型串，已通过 §3.2 对 `context.host` 的改动消除）。
3. **源数据里没有专用字段、走 `x-` 扩展保留的**：评审标题（22）、命名安全区（16，用 `context.x-safe-area-preset`）、桥协议/隔离语义（20，由可信运行时处理，不进描述文件）、布局提示（40）、状态栏颜色（4）、导航图标与分区标签、迭代与负责人元数据、认证入口与会话端点（**认证相关一律不写入描述文件**，只在本机 profile）。
4. **服务端与代理要补的契约（P5）**：跨服务 `aliases`/`origin` 重叠要拒绝；代理在**实际连接与跟随重定向时复验来源**，不只信场景里的服务 ID；校验是静态判断，服务打开文件时必须**再做一次 `realpath` 边界检查**（校验后符号链接可能被改）；etag 只约束遵守锁协议的写者，**外部编辑发生在最后一次校验与 `rename` 之间仍可能竞争**，etag 按字节相等定义（改回完全相同的字节得到同一令牌）。
5. **手写体验**：单一 `parent` 消除了草案 1 的双亲歧义；手写时仍要在连线、布局、标注与覆盖层之间反复抄 ID——编辑器要提供 ID 与服务补全，README 保留「本机目录 + 描述目录」双目录示例；`$schema` 可选，本地编辑器集成要能解析覆盖层 schema 对内容 schema 的引用。
6. **留给后续**：代理单层子域 `<服务>--<项目>.miyoo.localhost`（P2 小探针验证）；跨文件悬空键的清理由服务层的语义操作负责（需要内容快照）；`data.mode: mock` 的规则、请求头注入、实体级 MCP 并发控制均属 P5 之后。

## 12. P3 实现后的补充结论（2026-12-09）

1. **实测·存储层缺陷与修复**：`updateJson` 原先按数组下标匹配新旧条目，删除或在开头插入一条后，后面条目的未知扩展字段与原始缩进会被重新序列化。修复（`f163fa9`，授权范围仅 `packages/schema/src/json.mjs`）：两侧数组的条目**全部是带唯一字符串 `id` 的对象**时按 `id` 匹配；否则（任一侧无 id、id 重复、非对象或 id 非字符串）整个数组退回按下标。存储 API 与 schema 语义不变，schema 测试 34 → 37 项。
2. **规格缺口：回复无标准字段。** v0 §5 有作者、创建时间、状态（含 `resolved`、`orphaned`），但没有回复。P3 暂用 `x-replies: [{id,text,author,createdAt}]`。待定：是否升为标准字段、校验规则、操作语义（回复能否单独编辑或删除、回复对「已解决」的影响）。
3. **标注锚点基准（用户 2026-12-09 已定：按真实坐标）**：统一以设备内容区（真实页面视口，不含状态栏与底部指示条）为基准；创建时 `point` 为相对内容区视口的归一化坐标（0～1），`device` 记内容区视口尺寸，`scrollY` 记真实页面垂直滚动像素（非实时页或无桥页为 `0`），`route` 记真实页面 `pathname + search + hash`。渲染时按文档坐标 `scrollY + point.y * device.h` 减去当前 `scrollY` 对齐页面真实位置，兼容无 `scrollY` 的既有标注。**P4-e 补充（用户 2026-12-09 选甲）**：真实坐标仍是基准；标注可另带 `x-anchor`（`x-` 扩展，原样保留）记录元素锚点：路由、目标元素定位（CSS 路径+标签+文本）、元素内比例、各滚动容器位置、所处弹窗与打开路径，同源子页另有 `frames`。解析优先 `x-anchor`，失败自动回退上述坐标；无 `x-anchor` 的既有标注行为不变。
4. **写接口约定**（P3 服务实现，非 schema，记在此供 P5 的 MCP 复用语义）：局部修改而非整文件覆盖；`If-Match` 带文件 etag，缺失文件用 `"missing"`；冲突 409 返回最新数据；校验失败 422 不改文件；写请求必须带与服务一致的 `Origin`，`Content-Type` 必须是 `application/json`，请求体上限 1 MiB。
