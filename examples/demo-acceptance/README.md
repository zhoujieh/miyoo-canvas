# 人工验收演示画布（P23c～P26 / P24a / P24b）

本目录提供一套可直接在画板上肉眼验收的演示项目与本地静态页面夹具，不依赖外网，不含任何真实站点、Cookie 或令牌。

## 目录结构

- `canvas/canvas.json`：13 块验收画板与 4 条连线（按 `miyoo/0` schema 编写）
- `canvas/layout.json`：分组与画板坐标布局
- `canvas/annotations.json`：示例标注
- `local/profile.json`：可信本机配置模板（登记 `demo-web` 与 `demo-raw` 两个本地回环服务）
- `fixtures/`：本地静态 HTML 夹具（含设备容器、连线锚点、App 容器、多预览页面）
- `serve.mjs`：零依赖本地静态服务脚本，用于托管 `fixtures/` 并可选向画布服务心跳登记 `preview-a` / `preview-b`

## 启动方式

### 前置构建

若尚未构建画板前端产物，请先在仓库根目录执行：

```sh
npm run build
```

### 一键启动（推荐）

在仓库根目录执行一条命令即可启动完整演示（默认监听 `http://miyoo.localhost:47631`，可用 `-- --port <端口>` 指定端口），旧示例（`examples/dense-v0`）和验收场景都在里面：

```sh
npm run demo
```

该命令会自动完成：
- 将 `examples/dense-v0`（14 块画板、23 条连线、17 个分组，含前 3 块检查器测试页 `/inspect`）与 `examples/demo-acceptance`（13 块验收画板、4 条锚点连线、5 组验收场景）合并生成到临时目录 `.demo/project`，同时生成 `.demo/profile/profile.json`（登记 `design`、`demo-web`、`demo-raw` 三个本机服务，演示中的画布改动不会写回仓库）。
- 启动内置 `/inspect` 上游与 4 个本地静态夹具服务（`demo-web`、`demo-raw`、`preview-a`、`preview-b`，默认端口 `4173`～`4176`；若端口被占用则自动改用空闲端口并同步写入 `.demo/profile/profile.json`）。
- 自动向画布服务登记 `preview-a` / `preview-b` 并每 60 秒续期心跳。
- 终端输出画布地址、`/inspect` 上游地址、静态服务地址与验收场景分组名；按 `Ctrl+C` 退出时自动清理画布服务、静态服务与 `.demo/`。

在左侧场景列表的「场景分组」分类下，带 `验收：` 前缀的以下 5 项为验收场景（与旧示例的购物流程 / 状态 / 自由分组互不混淆）：
- `验收：1. 设备容器（竖/横屏、平板、PC、刘海/灵动岛、安全区开关、状态栏、浅/深色）`（`g-device-container`）
- `验收：2. 连线锚点（selector / text / point / 缺失回退边缘）`（`g-link-anchor`）
- `验收：3. App 容器（app-ios / app-android / Tab / 栈导航 / single 对照）`（`g-app-host`）
- `验收：4. 多预览（<预览>.<服务>--<项目>.miyoo.localhost）`（`g-multi-preview`）
- `验收：5. 设备切换（默认 iPhone 14 · 切类别自动换型号）`（`g-device-switch`）

> 如需只启动旧的 14 块画板密集布局示例（`examples/dense-v0`），可运行 `npm run demo:dense`。

### 备选：手工分步启动

若需直接对仓库内 `examples/demo-acceptance` 目录进行持久化调试，或配合 `miyoo_init_project` 使用，可按以下步骤分步启动：

#### 方式 A：通过 `miyoo_init_project` 打开

1. 启动本机静态页面服务（默认监听 `127.0.0.1:4173`～`4176`）：

```sh
node examples/demo-acceptance/serve.mjs
```

2. 在接入了 Miyoo MCP 的客户端中，对工作区 `examples/demo-acceptance` 调用 `miyoo_init_project`（或直接使用已提供的 `local/profile.json`）：
   - `serviceId`: `demo-web`，`serviceOrigin`: `http://127.0.0.1:4173`
   - 若需同时对比关闭安全区改写（`dc-phone-landscape-island-dark`），请确认本机 `profile.json` 中已包含 `demo-raw`（`http://127.0.0.1:4174`，`"safeAreaRewrite": false`）。
3. 如需让「4. 多预览验收」的两块画板上线（而非显示「已下线」），在画布服务启动后，带上 `--canvas` 参数重启 `serve.mjs`（会自动登记并每 60 秒续期 `preview-a` 与 `preview-b`）：

```sh
node examples/demo-acceptance/serve.mjs --canvas http://miyoo.localhost:47631
```

#### 方式 B：直接用独立 `MIYOO_HOME` 与临时端口启动（隔离验收）

1. 先起静态服务：

```sh
node examples/demo-acceptance/serve.mjs
```

2. 新开终端，使用仓库内置 `packages/server/server.mjs` 直接加载本演示项目与 `local/profile.json`：

```sh
MIYOO_HOME=/tmp/miyoo-demo-home node packages/server/server.mjs \
  --project examples/demo-acceptance \
  --profile examples/demo-acceptance/local \
  --port 47632
```

3. 终端输出 `http://miyoo.localhost:47632` 后，再将第 1 步的静态服务加上 `--canvas http://miyoo.localhost:47632` 以登记多预览，随后用浏览器打开 `http://miyoo.localhost:47632`。

## Schema 校验

在仓库根目录执行：

```sh
node packages/schema/src/cli.mjs examples/demo-acceptance
node packages/schema/src/cli.mjs examples/demo-acceptance/canvas --profile examples/demo-acceptance/local
```

- 不带 `--profile` 时：`error` 数为 0，仅输出 1 条 `LOCAL_PROFILE_MISSING`（`info`，提示未传可信本机配置，属预期）。
- 带 `--profile examples/demo-acceptance/local` 时：输出 `[]`（0 `error`、0 `warning`）。

---

## 画板验收点与操作步骤

### 1. 设备容器（`g-device-container`）

| 画板 ID | 标题 / 验收点 | 操作与肉眼核对点 |
| --- | --- | --- |
| `dc-phone-portrait-notch` | 手机竖屏（刘海 iPhone 14 · 浅色 · 安全区改写开） | 核对顶部刘海与状态栏、底部手势条；页面内 `env(safe-area-inset-*)` 读数应显示 `top=47.0px, bottom=34.0px`。 |
| `dc-phone-landscape-island-dark` | 手机横屏（灵动岛 iPhone 16 Pro · 深色 · 安全区改写关） | 核对横屏比例、深色主题、以及绑定 `demo-raw`（`safeAreaRewrite: false`）后页面内 `insets` 增量全为 `0.0px`。 |
| `dc-statusbar-override` | 状态栏 `statusBarColor` 手动覆盖（`#123456`） | 核对灵动岛机型竖屏顶部状态栏背景为 `#123456` 且时间/信号图标自动变为浅色高对比度。 |
| `dc-tablet` | 平板容器（iPad Air 11" · 浅色） | 核对平板尺寸（`820×1180`）与平板安全区（`top=24.0px, bottom=20.0px`）。 |
| `dc-pc` | PC 容器（桌面 1440×900 · 无安全区） | 核对桌面端无手机状态栏、无刘海/灵动岛与底部手势条。 |

### 2. 连线锚点（`g-link-anchor`）

画板 `anchor-source` → `anchor-target` 之间共有 4 条连线：
1. **`selector` 锚点**：起点落在蓝色按钮 `[data-testid="anchor-cta"]` 右侧边缘。
2. **`text` 锚点**：起点落在「查看物流详情」文本链接右侧边缘。
3. **`point` 锚点**：起点落在固定比例坐标 `(0.82, 0.65)` 虚线框区域。
4. **锚点缺失回退**：`#non-existent-anchor-element` 在页面中不存在，连线起点自动退回到源画板边缘。

> 操作：缩放画布至 `>= 25%` 并确保连线图层开启，即可直接看到 4 条连线及起点圆点位置。

### 3. App 容器（`g-app-host`）

| 画板 ID | 标题 / 验收点 | 操作与肉眼核对点 |
| --- | --- | --- |
| `app-ios-stack` | `app-ios` 栈导航（4 Tab · 含未配置 Tab） | 1) 点击底部 Tab「购物袋 / 订单」切换根页；<br>2) 点击「我的」Tab（无 `path`），核对出现「该 Tab 未配置页面」提示；<br>3) 进入交互模式点击「同源压栈：进入详情页」，核对栈层数增加；<br>4) 点击「带 token 参数跳转（验证放行）」，核对正常压栈且 URL 保留 `?token=demo-token-ok`；<br>5) 点击「返回上一页（`history.back()`）」验证出栈；<br>6) 从「直接进入第 2 层」连续点击「进入下一层」直到第 8 层，核对 8 层栈深上限。 |
| `app-android-stack` | `app-android` 栈导航（3 Tab · 含未配置 Tab） | 核对 Android 宿主外观（Pixel 8 机型）与 3 项 Tab 切换及「我的」未配置提示。 |
| `app-single-control` | App 单页对照（`navigation: "single"`） | 点击「进入详情页」，核对直接在当前层内跳转而不新增页面栈层。 |

### 4. 多预览（`g-multi-preview`）

- `preview-a`（`x-preview: "preview-a"`）与 `preview-b`（`x-preview: "preview-b"`）。
- 操作：通过 `serve.mjs --canvas <origin>` 登记两个预览后，观察两块画板分别显示「预览分支 A · preview-a」与「预览分支 B · preview-b」，且页面内展示的子域名格式为 `http://preview-a.demo-web--<项目ID>.miyoo.localhost:<端口>` 与 `http://preview-b.demo-web--<项目ID>.miyoo.localhost:<端口>`。

### 5. 设备切换（`g-device-switch`）

- `device-switch-demo`：默认设备为 `iphone-14`（iPhone 14）。
- 操作：按 `V` 切到编辑模式并选中该画板，打开右侧属性面板，依次切换设备类别「移动端 → 平板 → PC → 移动端」，核对画板尺寸与预设自动切换为对应类别默认型号（`iPhone 14` → `iPad Air 11"` → `桌面` → `iPhone 14`）。

---

## 未覆盖的验收点（需在专门测试或独立操作中核对）

- 实时预算（`liveBudget`）触发后画板休眠与点击唤醒（本演示 `local/profile.json` 为了一次性展示全部画板，将 `maxFrames` 设为 `20`）。
- 多预览 TTL 超时自动下线提示（「已下线」状态，需停止 `serve.mjs` 心跳并等待 TTL 到期）。
- 跨源 iframe 嵌套连线回退与样式修改单（Style Handoff）导出。
