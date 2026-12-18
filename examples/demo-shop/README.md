# 演示商城

以一个电商 App「演示商城」的不同场景组织的标准演示项目，用于日常测试画布。画板全部是本地真实 HTML 页面（`fixtures/`），样式可被检查器选中和修改，不含真实站点、Cookie 或令牌，也不依赖外网。

以后每有新功能或新场景，在 `generate.mjs` 里追加对应画板（必要时在 `fixtures/` 加页面），再运行 `node examples/demo-shop/generate.mjs` 重建 `canvas/`。

## 目录

- `package.json` / `astryx.config.mjs`：演示商城独立依赖与 Astryx 集成配置（不纳入根仓 `workspaces`，与画布/插件依赖严格隔离）
- `DESIGN.md`：[项目级设计规范](DESIGN.md)（`stone` 主题、390px 视口与文案克制红线）
- `src/`：基于 `@zhoujieh/miyoo-design`（`MiYooProvider`）与 `@astryxdesign/core`（0.7.28）编写的 18 个商城页面源码、`shop.css`、`shop.js`
- `build.mjs`：静态预构建脚本，将 `src/` 编译渲染为 `fixtures/*.html`，并将 `stone` 主题 CSS（`fixtures/theme.css`）与 Astryx 组件 CSS（`fixtures/astryx.css`）一并产出
- `generate.mjs`：确定性生成 `canvas/canvas.json`、`layout.json`、`annotations.json`
- `fixtures/`：预构建完成的 18 个商城页面与静态样式/脚本（`theme.css`、`astryx.css`、`shop.css`、`shop.js`）；运行时零 `node_modules` 依赖，深浅色通过 `?theme=` 参数切换
- `fixtures/images/`：商品缩略图（本地 JPEG，宽约 600px，见下方「图片来源」）
- `serve.mjs`：零运行时依赖本地夹具服务（`demo-web`、`demo-raw`、两个多预览上游，直接从 `fixtures/` 提供 `/astryx/theme.css` 与全部静态资源）
- 本机配置由 `scripts/demo-project.mjs` 生成：`profile.id` 取项目真实路径的 `projectIdFor`，不写死

## 独立依赖与重构建

仅在需要修改 `src/` 页面源码或升级演示商城主题/组件时，才需在 `examples/demo-shop/` 目录内安装依赖并重新构建（日常运行 `npm run demo`、`npm test` 与 E2E 直接使用已提交的 `fixtures/` 预构建产物，无需在演示目录内安装 `node_modules`）：

```sh
cd examples/demo-shop
npm install
npm run build
```

新增依赖清单（全部精确锁定版本，仅隔离在 `examples/demo-shop/package.json` 内）：

| 包名 | 精确版本 | 许可证 | 用途 |
| --- | --- | --- | --- |
| `@astryxdesign/core` | `0.7.28` | MIT | 演示商城页面标准 UI 组件库与 StyleX 组件样式 |
| `@astryxdesign/theme-neutral` | `0.7.28` | MIT | `@zhoujieh/miyoo-design` 所需的 Astryx 基础中性主题 |
| `@astryxdesign/theme-stone` | `0.7.28` | MIT | 演示商城 `stone` 主题令牌与图标集 |
| `@astryxdesign/cli` | `0.7.28` | MIT | 开发期通过 `--zh --dense` 查询组件/模板/主题文档与主题工具 |
| `@zhoujieh/miyoo-design` | `0.1.0`（公开 Release `.tgz`） | Apache-2.0 | `MiYooProvider` 主题接入与 Astryx 集成清单 |
| `react` | `19.2.0` | MIT | 构建期页面组件声明与渲染 |
| `react-dom` | `19.2.0` | MIT | 构建期 `renderToStaticMarkup` 静态 HTML 预渲染 |
| `esbuild` | `0.28.2` | MIT | 构建期 JSX 转译与打包（仅 `devDependencies`） |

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

## 图片来源

商品缩略图为本地照片，页面以相对路径 `images/` 引用，运行时不依赖外网。每张图只取 CC0、公有领域或 Unsplash License，无署名强制要求，以下仍逐张登记作者与页面。

| 文件 | 演示中的商品 | 来源页面 | 作者 | 许可证 | 备注 |
| --- | --- | --- | --- | --- | --- |
| `coffee-gift-box.jpg` | 精装咖啡礼盒（含商品详情大图） | https://unsplash.com/photos/VMB_XcwLk50 | Uline pac（https://unsplash.com/@ulinepac） | Unsplash License | 画面是咖啡袋与咖啡豆，没有礼盒实拍 |
| `ceramic-dripper.jpg` | 手冲陶瓷滤杯 | https://unsplash.com/photos/coffee-brewing-equipment-on-a-counter-DmQPFE1jkKI | Yasin Onus（https://unsplash.com/@yasinonus） | Unsplash License | 红色陶瓷滤杯配玻璃分享壶 |
| `pour-over-kettle.jpg` | 限定手冲壶、手冲壶套装 | https://commons.wikimedia.org/wiki/File:Hario_Buono_V60_drip_kettle.jpg | Fumikas Sagisavas（https://commons.wikimedia.org/wiki/User:Fumikas_Sagisavas） | CC0 1.0 | |
| `thermos-bottle.jpg` | 保温杯 480ml | https://unsplash.com/photos/stainless-steel-bottle-with-sliced-lemon-and-white-liquid-bFkBNA8nmRY | quokkabottles（https://unsplash.com/@quokkabottle） | Unsplash License | 近似：实际是带套的玻璃水瓶，不是保温杯 |
| `drip-bag.jpg` | 挂耳咖啡 30 包 | https://unsplash.com/photos/a-person-holding-up-a-bag-of-coffee-caPzHrf1sNA | Matthias Oberholzer（https://unsplash.com/@matthiasoberholzer） | Unsplash License | 近似：手持的咖啡袋，不是挂耳包 |
| `ground-coffee.jpg` | 研磨咖啡豆 500g | https://unsplash.com/photos/a-bag-of-coffee-beans-spilling-out-of-it-qqBnLkeBD-E | Krasimir Savchev（https://unsplash.com/@k_savchev） | Unsplash License | 近似：画面是咖啡豆，没有研磨粉 |
| `electric-grinder.jpg` | 电动磨豆机 | https://commons.wikimedia.org/wiki/File:Peugeos_electric_coffee_grinder_photo_1.JPG | Alf van Beem（https://commons.wikimedia.org/wiki/User:Alfvanbeem） | CC0 1.0 | 画面含旧包装盒上的品牌字样 |
| `french-press.jpg` | 法压壶 600ml | https://unsplash.com/photos/grayscale-photography-of-coffee-press-u5GAr5XyW1Y | Sean Benesh（https://unsplash.com/@seanbenesh） | Unsplash License | |
| `cup-saucer.jpg` | 咖啡杯碟套装 | https://commons.wikimedia.org/wiki/File:Coffee_cup_(part_of_a_service)_MET_ES8002.jpg | 瓷器原作：Nymphenburg Porcelain Manufactory；照片：大都会艺术博物馆（The Met） | CC0 1.0（Met 开放获取） | 博物馆藏品照片 |
| `single-origin-beans.jpg` | 耶加雪菲单品豆 | https://commons.wikimedia.org/wiki/File:Coffee_Beans,_color_(28183654506).jpg | Chuck Grimmett（https://www.flickr.com/people/7723128@N04） | CC0 1.0 | |

总大小约 700 KB，远低于 3 MB 上限。

## 校验

```sh
node packages/schema/src/cli.mjs examples/demo-shop/canvas
node --test scripts/demo-project.test.mjs
npm run test:e2e:only -- demo
```

仍需人工在浏览器里核对：实时预算休眠与唤醒、多预览 TTL 超时下线、跨源 iframe 嵌套连线回退。
