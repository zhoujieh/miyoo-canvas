# 描述文件 schema v0（草案，S2 实现与评审后定稿）

日期：2026-12-09　状态：**草案**，由 Claude 依据 S1～S1c-2c 的实测与真实场景 A 的字段反馈设计；Codex 在 `packages/schema/` 实现 JSON Schema 与校验器，并用手写样例和真实场景转换验证；评审通过后改为「已定稿 v0」。取代方案 v5 §3 的示意。

## 0. 设计原则

1. **极少必填，其余可选，未知字段原样保留**（读入后写回不丢字段、不改键序之外的内容）。层级用到哪层写哪层。
2. **ID 稳定、与标题无关**：所有引用用 ID；改名、挪位置、重排都不换 ID；删除后 ID 不复用。
3. **内容与布局分文件**：人与 Agent 改 `canvas.json`，画布界面改 `layout.json`；布局以 ID 为键，缺失的节点由画布自动摆放，布局里多余的键忽略。
4. **每个文件带修订号 `rev`**，写入做比较并替换（见 §6）。
5. **单位**：长度一律 CSS px；世界坐标原点在左上，x 向右、y 向下；归一化坐标取值 0～1，相对所属场景的视口。
6. **只描述事实与意图，不存派生物**：缩略图、截图、元素检查结果放缓存目录（`thumbs/`），不进描述文件；可重新生成的东西不进 schema。
7. 版本串 `miyoo/0`：同一主版本内只加可选字段；读到更高主版本时**拒绝写入**，只读打开并提示升级。

## 1. 文件与目录

```
~/.miyoo/projects/<project-id>/            （项目也可在 profile 里指定其他位置）
  profile.json     项目身份、服务登记、代理策略
  canvas.json      内容：分组、页面、场景、连线
  layout.json      布局：节点位置与尺寸、折叠、视图
  annotations.json 坐标标注（评审）：以场景 ID 为键，与内容分文件
  thumbs/          缓存（键 = 场景 ID + 参数 + 设备 + 来源版本）
```

## 2. `profile.json`：项目身份

| 字段 | 必填 | 说明 |
| --- | --- | --- |
| `schema` | 是 | `"miyoo/0"` |
| `id` | 是 | 项目 ID，`^[a-z][a-z0-9-]{1,40}$`，创建后不改；同时是代理子域标签 `<id>.canvas.localhost` |
| `name` | 否 | 显示名，默认等于 `id` |
| `codeRoot` | 否 | 代码根目录（绝对路径，或相对 profile 所在目录），用于「代码位置」与过期指纹 |
| `canvasDir` | 否 | 描述文件所在目录，默认 profile 同目录 |
| `services[]` | 否 | 预览服务登记：`id`、`label`、`origin`（如 `http://127.0.0.1:5173`）、`command`（只记录，**不自动执行**）、`proxy`（默认 `true`：走 H 形态代理；`false`：直连，无桥） |
| `policy` | 否 | 代理与嵌入策略：`stripFrameHeaders`（默认 `true`，剥掉 `frame-ancestors` 与 `X-Frame-Options`）、`originAgentCluster`（默认 `true`）、`liveBudget`（`{pixelRatio: 0.14, maxFrames: 4}` 起步）、`writeAllow[]`（允许经代理写入的精确路径，默认空，**只读为默认**） |
| `devices` | 否 | 自定义设备预设，补充内置 §3.3 |

**安全约束**：画布代理只转发 `services[].origin` 登记过的上游，场景里出现未登记的来源，只能直连（无桥）或被拒绝（由画布设置决定），**不得让任意 URL 经代理转发**。

## 3. `canvas.json`：内容

```jsonc
{
  "schema": "miyoo/0",
  "rev": 7,
  "title": "分享相册改版",
  "groups":  [ { "id": "flow-share", "title": "分享流程", "kind": "flow" } ],
  "pages":   [ { "id": "share-qr", "group": "flow-share", "title": "分享二维码页" } ],
  "scenes":  [ { "id": "share-qr-default", "page": "share-qr", "title": "默认",
                 "source": { "kind": "url", "url": "http://127.0.0.1:5173/share?mode=qr", "service": "web" },
                 "device": "phone", "data": { "mode": "real" }, "status": "ready" } ],
  "links":   [ { "id": "l1", "kind": "navigate", "from": "profile-default", "to": "share-qr-default", "label": "点二维码",
                 "anchor": { "selector": "div:has(> i.icon-qr)" } } ]
}
```

### 3.1 层级与关系

- 平铺数组 + 引用（Agent 友好、差异小、布局按 ID 对应）。`groups` ⊃ `pages` ⊃ `scenes` 通过 `group`、`page` 字段引用；**`page` 与 `group` 都可省**：场景可以直接放在分组里，也可以完全无归属（落在「未分组」）。
- `group.kind`：`flow`（流程，有方向）、`state`（状态集合）、`free`（默认，自由）；仅影响默认排布与连线样式。
- **区块、元素**层暂不入 v0（二期随元素检查再设计，字段预留 `blocks`，未知字段保留即可）。

### 3.2 场景 `scenes[]`（画布上的一块板）

| 字段 | 必填 | 说明 |
| --- | --- | --- |
| `id` | 是 | `^[a-z][a-z0-9_-]{1,63}$`，全文件唯一，跨类型也不重复（groups/pages/scenes/links 共用一个 ID 空间） |
| `title` | 否 | 显示名 |
| `source` | 是 | 来源，见下 |
| `device` | 否 | 预设名（见 §3.3）或 `{ "w": 390, "h": 844 }`，默认 `phone` |
| `params` | 否 | `{ "query": {…}, "hash": "…", "headers": {…} }`，拼进 URL 的参数，与 `source.url` 合并时 `params` 优先 |
| `data` | 否 | `{ "mode": "real" | "mock" | "none", "note": "…" }`，默认 `real`；`mock` 的规则二期设计 |
| `status` | 否 | `draft`（默认）/ `ready` / `todo`（待接入，画布显示占位，仍计入板数）/ `deprecated` |
| `context` | 否 | 宿主上下文，**与 `device` 分开**：`{ "host": "browser" | "app-android" | "app-ios" | …, "safeArea": {top,bottom,left,right}, "clientType": "…", "version": "…" }`；字段自由扩展 |
| `embed` | 否 | `{ "mode": "proxy" | "direct" | "sandboxed", "bridge": true | false }`；`sandboxed` 表示页面带沙箱（来源不透明），桥只接受 `postMessage` 的 `null` 来源，默认不做元素级检查 |
| `ready` | 否 | 渲染就绪信号，供缩略图与桥使用：`{ "selector": "…" }` / `{ "event": "…" }` / `{ "delayMs": 800 }` |
| `code` | 否 | 关联代码位置 `[{ "path": "src/pages/share.tsx", "line": 12 }]`，`path` 相对 `codeRoot` |
| `fingerprint` | 否 | 代码指纹 `[{ "path": "…", "hash": "sha1:…" }]`，过期提示用（P6 才使用，由工具写入） |
| `notes` | 否 | 自由文本 |

`source`：
- `{ "kind": "url", "url": "…", "service": "<services[].id>" }`：实时页面；`service` 可省，由 `url` 的来源匹配 profile。
- `{ "kind": "image", "src": "<相对描述文件目录的路径或 URL>" }`：静态图（SVG/PNG/JPG）。
- `{ "kind": "placeholder", "reason": "…" }`：待接入。

### 3.3 内置设备预设（CSS px）

`phone` 390×844、`phone-small` 360×640、`tablet` 768×1024、`desktop` 1440×900、`desktop-wide` 1920×1080；自定义写 `{w,h}` 或在 `profile.devices` 里登记命名预设。

### 3.4 连线 `links[]`

`id`、`kind`（`navigate` 导航 / `state` 状态变化 / `data` 数据流 / `event` 事件）、`from`、`to`（场景 ID，不能指向 group/page）、`label`、`anchor`（可选，触发元素：`{ "selector": "…", "text": "…", "route": "…", "point": {x,y} }`，其中 `point` 为归一化坐标，用于没有可靠选择器时）。

## 4. `layout.json`：布局

```jsonc
{
  "schema": "miyoo/0",
  "rev": 3,
  "canvasRev": 7,
  "nodes": { "share-qr-default": { "x": 480, "y": 0, "w": 390, "h": 844 } },
  "groups": { "flow-share": { "x": -40, "y": -80, "w": 1400, "h": 1000, "collapsed": false } },
  "view": { "x": 0, "y": 0, "zoom": 0.5, "focus": "share-qr-default" }
}
```

- 键是 `canvas.json` 里的 ID；`w`/`h` 缺省取场景设备尺寸。
- `canvasRev` 是上次对齐时的 `canvas.json` 修订号，仅供提示（布局可能落后于内容），**不阻止写入**。
- `view` 是最近视图（世界坐标 + 缩放 + 聚焦），可选。
- 没有位置的节点由画布按分组自动排布，不写回，除非用户拖动。

## 5. `annotations.json`：坐标标注

`{ "schema":"miyoo/0", "rev": n, "items": [ { "id", "scene", "point": {x,y}, "text", "author", "createdAt", "status": "open|resolved", "route": "…" } ] }`：`point` 为相对该场景视口的归一化坐标；`route` 可选，用于同一页面多路由；以**场景 ID** 为键，不用路径哈希。MVP 只做这个，其他评审数据二期。

## 6. 修订号与并发写入

1. 读：返回内容与 `rev`。
2. 写：调用者带 `expectedRev`，服务在文件锁内比较，一致则 `rev + 1` 写入，**写临时文件再原子重命名**；不一致返回冲突（含当前 `rev` 与差异摘要），**不自动覆盖**。
3. 画布与 MCP 都走同一服务；直接手改文件的人也要自觉递增 `rev`（读入时发现 `rev` 小于内存里的，当作外部回滚，提示）。
4. 内容与布局两个文件各自独立 `rev`，互不阻塞。

## 7. 校验

分两层：**结构校验**用 JSON Schema（Draft 2020-12），放 `packages/schema/schema/`；**引用完整性**用代码检查（JSON Schema 做不到）：全局 ID 唯一且不跨类型重复；`page.group`、`scene.page`、`scene.group`、`link.from/to`、`layout` 键、标注的 `scene` 均指向存在的目标（布局和标注里的悬空键为**警告**，内容里的悬空引用为**错误**）；`source.service` 必须在 `profile.services` 里登记；`link.from/to` 必须是场景。校验输出为列表：`{ level, path, code, message }`，`code` 稳定、可测试。

## 8. 与真实场景 A 的映射（验证用）

- 源「场景」→ `groups`（`kind`: `flow` 或 `state`）；源「板」→ `scenes`；源板的页面地址→ `source.url`；静态素材→ `source.kind: image`；「待接入」→ `status: todo` + `source.kind: placeholder`；源设备预设→ `device`；App 宿主/安全区→ `context`；连线端点与文案→ `links`，元素锚点→ `link.anchor`；沙箱隔离的状态页→ `embed.mode: sandboxed`。
- 源缺失的：持久世界坐标 → 落入 `layout.json`，转换时按分组推导；统一板类型 → `source.kind`；渲染就绪信号 → `ready`（转换时留空，补于后续）；标注坐标 → `annotations.json`（转换时无）。
- 源没有 `page` 层：转换时不生成 `pages`（场景直接挂在分组下），验证「用到哪层写哪层」。

## 9. 未决（S2 评审要回答）

1. ID 的生成规则：人手写语义 ID，工具生成 `scn-` + 8 位随机；是否需要强制前缀？
2. `params.headers` 是否要进 v0（安全与泄漏风险，可能删去）。
3. `data.mode` 的 `mock` 在 v0 只占位，规则字段二期再定是否合适。
4. 多项目同时运行时的代理子域冲突与 ID 规则。
5. 是否需要 `$schema` 字段（编辑器自动补全）与 `miyoo/0` 并存。
