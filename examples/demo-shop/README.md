# 演示商城

以一个电商 App「演示商城」的不同场景组织的标准演示项目，用于日常测试画布。画板全部是本地真实 HTML 页面（`fixtures/`），样式可被检查器选中和修改，不含真实站点、Cookie 或令牌，也不依赖外网。

以后每有新功能或新场景，在 `generate.mjs` 里追加对应画板（必要时在 `fixtures/` 加页面），再运行 `node examples/demo-shop/generate.mjs` 重建 `canvas/`。

## 目录

- `generate.mjs`：确定性生成 `canvas/canvas.json`、`layout.json`、`annotations.json`
- `fixtures/`：商城页面与共用的 `shop.css`、`shop.js`；页面以 `data-astryx-theme="stone"` 启用 Astryx stone 主题，颜色、圆角、字体取自主题令牌，由 `serve.mjs` 从已安装的 `@astryxdesign/theme-stone` 提供 `/astryx/theme.css`；深浅色通过 `?theme=` 参数切换
- `serve.mjs`：零依赖本地夹具服务（`demo-web`、`demo-raw`、两个多预览上游）
- 本机配置由 `scripts/demo-project.mjs` 生成：`profile.id` 取项目真实路径的 `projectIdFor`，不写死

## 启动

先 `npm run build`，然后任选一种：

```sh
# 一次性演示：生成到 .demo，启动画布与全部夹具，Ctrl+C 退出时清理
npm run demo

# 日常使用：先生成可保留的演示项目，再用预览命令打开（预览自带上游服务）
npm run demo -- --prepare --demo-dir .demo
npm run preview -- --project .demo/project --profile .demo/profile
```

`--prepare` 只生成文件，目标目录已存在时拒绝覆盖（其中可能有评论），确认无需保留再加 `--force`。预览命令发现 profile 目录里的夹具标记后，会按 profile 登记的端口（默认 4173、4174）自带 `demo-web`、`demo-raw`，并为 `preview-a`、`preview-b` 选空闲端口、登记心跳；端口已被占用时只提示并沿用占用方，不影响画布启动。预览退出时一并关闭这些服务。

## 画板清单

| 分组 | 画板 | 页面 | 覆盖点 |
| --- | --- | --- | --- |
| 购物主流程 | 购物车、配送方式、确认订单、选择支付、订单提交、支付结果 | `cart` `shipping` `confirm` `pay` `submitted` `result` | 主流程、连线种类（跳转、数据、事件）、长标签 |
| 订单管理 | 查看订单、取消订单、订单详情、配送进度、电子发票 | `orders` `cancel` `order-detail` `tracking` `invoice` | 订单分支与回连 |
| 异常与边界 | 支付超时、库存变更、常用地址、空状态、长文本 | `pay-timeout` `stock-change` `addresses` `empty` `long-text` | 状态分组、互指连线、空态、溢出与截断 |
| 容器与设备 | 手机竖屏、手机横屏、状态栏颜色覆盖、平板、PC、设备切换 | `home` | 刘海与灵动岛、安全区改写开关（`demo-web` 开、`demo-raw` 关）、深浅色、`statusBarColor`、四类设备预设、切换设备类别 |
| 导航与栈 | App iOS 栈、App Android 栈、单页对照、层内返回 | `home` `product` | 4 与 3 项 Tab（含未配置 Tab）、同源压栈、`history.back()`、带 token 放行、连压 8 层上限、`navigation: single` |
| 连线与多预览 | 锚点源、锚点目标、多预览 A、多预览 B | `order-detail` `tracking` `cart` | `selector`、`text`、`point` 锚点与缺失回退；`x-preview` 绑定两个上游，页面促销文案不同 |

## 与原 27 块验收点对照

| 原画板 | 现画板 |
| --- | --- |
| 购物车、配送方式、确认订单、选择支付、订单提交、支付结果 | 同名，归入购物主流程 |
| 查看订单、取消订单、订单详情、配送进度、电子发票 | 同名，归入订单管理 |
| 支付超时、库存变更、常用地址 | 同名，归入异常与边界 |
| `dc-phone-portrait-notch`、`dc-phone-landscape-island-dark`、`dc-statusbar-override`、`dc-tablet`、`dc-pc`、`device-switch-demo` | ID 不变，页面换为商城首页 |
| `anchor-source`、`anchor-target` | ID 不变，页面换为订单详情与配送进度 |
| `app-ios-stack`、`app-android-stack`、`app-single-control` | ID 不变，页面换为商城首页与商品详情 |
| `preview-a`、`preview-b` | ID 不变，页面换为购物车，两个上游促销文案不同 |
| （新增）空状态、长文本、层内返回 | 补齐场景分组里要求的边界与导航画板 |

不预置评论、属性修改等测试数据，打开即是干净起点。验收类画板 ID 保持不变；原 14 块购物流程画板的 ID 由 `board-1`～`board-14` 改为语义名（`cart`、`shipping` 等），针对旧 ID 保存的评论需要重新挂到新画板。原静态图片与 `/inspect` 检查器测试页已由真实页面替代。

## 校验

```sh
node packages/schema/src/cli.mjs examples/demo-shop/canvas
node --test scripts/demo-project.test.mjs
node packages/canvas/e2e/demo-profile.mjs
node packages/canvas/e2e/demo-shop.mjs
```

仍需人工在浏览器里核对：实时预算休眠与唤醒、多预览 TTL 超时下线、跨源 iframe 嵌套连线回退。
