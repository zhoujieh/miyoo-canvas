# MiYoo ux Canvas

通用设计展示画布，通过本机服务查看画板、添加评论和编辑画板属性。

- 任务追踪与协作看板：以 [GitHub Issues](https://github.com/zhoujieh/miyoo-ux-canvas/issues) 及仓库关联看板为准。
- 版本变更记录：见 [`CHANGELOG.md`](CHANGELOG.md)（未发布条目见 [`docs/release/未发布变更.md`](docs/release/未发布变更.md)）。
- 协作与流程约定：见 [`AGENTS.md`](AGENTS.md)。

## 怎么跑

需要 Node.js 22.13.0 或更新版本。在仓库根目录执行：

```sh
npm ci
npm run build
npm test
npm run preview
```

### 演示与预览入口

- **演示商城（推荐）**：`npm run demo` 把 `examples/demo-shop`（以电商 App 的不同场景分 6 组、30 块真实页面画板）生成到临时目录 `.demo/`，启动画布服务（默认 `http://miyoo.localhost:47631`，可用 `-- --port <端口>` 指定）及本地静态夹具与心跳登记，退出时自动清理；`npm run demo -- --prepare` 只生成不启动，之后用开发预览打开，预览会自带上游服务。详见 [`examples/demo-shop/README.md`](examples/demo-shop/README.md)。
- **开发预览**：`npm run preview` 启动开发预览（默认 `http://miyoo.localhost:47632`，使用 `~/.miyoo-dev`，与 Orca 安装版独占的 `47631`、`~/.miyoo` 隔离），默认加载内置 `schema-v0` 夹具（`packages/server/test/fixtures/schema-v0`）；可用 `-- --project <目录> --profile <本机配置目录>` 打开指定项目（如 `.demo/project`）。
- **旧版密集示例**：`npm run demo:dense` 仅启动 14 块画板的密集布局夹具（`packages/canvas/test/fixtures/dense-v0`）；也可先 `npm run build` 后执行 `npm start -- --project packages/canvas/test/fixtures/dense-v0`（或 `packages/server/test/fixtures/schema-v0`）。

在浏览器中打开 [miyoo.localhost:47632](http://miyoo.localhost:47632/) 可看到项目列表页，各项目画板位于 `/<slug>/`（如 `http://miyoo.localhost:47632/schema-v0/`；开发预览使用 `~/.miyoo-dev`，与 Orca 安装版独占的 `47631`、`~/.miyoo` 隔离；若直接启动安装版默认端口 `47631` 可改用 `npm start`），默认加载内置 `schema-v0` 夹具。服务监听 `127.0.0.1`。切换场景可查看静态图片、直连页面和未配置的服务路径占位。

可用 `npm start -- --project <目录> --profile <本机配置目录>` 加载自己的描述文件。`--project` 指向包含 `canvas/` 的目录，本机覆盖层通过可选的 `--profile` 参数加载。把相对路径图片放在项目的 `canvas/assets/` 中。

在本机 `profile.json` 的 `services` 中登记回环来源后，使用 `source.service` 和 `source.path` 将页面接入画布。代理页面使用 `<服务>.<短名>.miyoo.localhost:<端口>`（子工作树预览使用 `<预览ID>.<服务>.<短名>.miyoo.localhost:<端口>`），旧 `<服务>--<项目>.miyoo.localhost:<端口>` 地址会自动跳转到新地址；同项目内上游 `Set-Cookie` 带 `Domain` 时默认收窄改写为 `<短名>.miyoo.localhost` 共享（可在单服务设 `"shareCookies": false` 关闭；`shareCookies: false` 仅控制该服务自身 `Set-Cookie` 不对外共享并剥离 `Domain`，不影响浏览器发送同项目其他服务已种下的项目域 Cookie），不带 `Domain` 保持 Host-only。选择画板可直接与页面交互，右键菜单可以返回、前进和刷新。直连或关闭桥时可从画板标题的右键菜单刷新，页面会重新打开配置的地址。变更允许嵌入的来源后需要刷新画布。外部重定向沿用上游地址，目标仍受画布的嵌入白名单约束。

代理默认放行来自该服务代理域的同源写请求（`POST`、`PUT`、`PATCH`、`DELETE` 等直接转发上游），并拒绝外站跨站写请求；旧配置 `services[].writes`（`mode`、`allow`）保留兼容读取，不再起拦截作用。`policy.liveBudget` 默认使用视口面积的 14% 并限制为 4 个实时页，选中的大画板可以单独使用超过面积预算的空间。

- 按 `V` 后可在已接入页面桥的画板内直接点选元素，未选元素时可修改画板属性。按 `Z` 返回预览，在「修改单」查看、复制或导出样式草稿。
- 按 `C` 后点击画板添加标注，按 `?` 查看快捷键。标注写入项目的 `canvas/annotations.json`，画板属性写入 `canvas/canvas.json`。
- 悬停或聚焦评注钉可预览摘要，点击聚合钉可放大。评论写到一半时按 `Esc` 可停泊，点击「…」可继续撰写。
- 每条回复可以选取最多 4 个附件。PNG/JPEG 支持粘贴，单张不超过 1 MiB 且宽高均不超过 1920px。MP4 单段不超过 25 MiB，存于本机的 `${MIYOO_HOME:-~/.miyoo}/review-media/<scope>/`。点击已发送附件可预览，删除最后一条视频引用时会清理对应文件。
- 要试改演示项目，可以先运行 `npm run demo -- --prepare` 生成 `.demo/` 副本，再用 `--project .demo/project --profile .demo/profile` 打开副本。
- E2E 测试通过 [`packages/canvas/e2e/runner.mjs`](packages/canvas/e2e/runner.mjs) 统一调度并自动分配/清理独立临时 `MIYOO_HOME` 与超时回收（180s/项）。日常使用 `npm run test:e2e:quick`（8 个核心冒烟脚本，≤ 3 分钟）、`npm run test:e2e:only -- <脚本名>`（精准运行，不带 `.mjs`）或 `npm run test:e2e:tier -- <tier>`（专项 tier，如 `canvas`、`style`、`presence`、`container`、`bridge-proxy`、`scheduler`、`experience`）；`npm run test:e2e`（等同 `npm run test:e2e:full`）为全量功能回归。可用 `node packages/canvas/e2e/runner.mjs --list` 查看完整清单；需要指定浏览器时，可设置 `MIYOO_CHROME` 为 Chrome 或 Chromium 的可执行文件路径。

解耦检查使用 `MIYOO_DECOUPLE_WORDLIST=/path/to/wordlist.txt npm run check:decoupled`，也可将词表放在被 Git 忽略的 `docs/local/decouple-words.txt` 后直接运行。词表每行一个词。

## 目录地图

### 核心子包（`packages/`）

| 路径 | 包名 | 说明 |
| --- | --- | --- |
| [`packages/schema`](packages/schema/README.md) | `@miyoo/schema` | `miyoo/0` 描述文件 JSON Schema、项目校验器、CLI 与原子读写库 |
| [`packages/canvas`](packages/canvas) | `@miyoo/canvas` | 前端画布工作区（构建产物输出至 `packages/canvas/dist/`） |
| [`packages/server`](packages/server) | `@miyoo/server` | 本地画布服务、反向代理、页面内桥、修改单与评论附件存储 |
| [`packages/mcp`](packages/mcp/guide.md) | `@miyoo/mcp` | 面向 AI Agent 的 MCP stdio 服务与建板/连线工具（见 [`packages/mcp/guide.md`](packages/mcp/guide.md)） |
| [`packages/plugin`](packages/plugin/package.json) | `@miyoo/plugin` | Orca `trusted-worker` 插件入口、更新逻辑与状态面板（构建产物输出至 `packages/plugin/dist/`） |

### 示例模板（`examples/`）

| 路径 | 说明 |
| --- | --- |
| [`examples/demo-shop`](examples/demo-shop/README.md) | 演示商城：按 App 场景分组的标准演示画布与本地页面夹具（`npm run demo`） |
| [`examples/container-adapters`](examples/container-adapters/README.md) | 宿主容器适配器配置片段（如 App / WebView） |

测试夹具归属各包 `test/fixtures/`（`packages/server/test/fixtures/schema-v0`、`packages/canvas/test/fixtures/dense-v0`、`packages/canvas/test/fixtures/safe-area-matrix`、`packages/canvas/test/fixtures/app-host`、`packages/canvas/test/fixtures/device-container`）。

### 插件与脚本

| 路径 | 说明 |
| --- | --- |
| [`orca-plugin.json`](orca-plugin.json) / [`packages/plugin/src/main.mjs`](packages/plugin/src/main.mjs) | Orca `trusted-worker` 插件清单与主入口 |
| [`scripts/`](scripts) | 演示与预览启动（`demo.mjs`、`preview.mjs`）、文档与规范检查（`check-docs.mjs`、`check-repo-conventions.mjs`、`check-decoupled.mjs`）、发布打包（`release-bump.mjs`、`release-branch.mjs`）、工作流（`workflow.mjs`）及 MCP 指南生成（`mcp-guide.mjs`） |

### 文档与协作入口

- **协作与流程**：[`AGENTS.md`](AGENTS.md)（分支、工作树、派工与验收的唯一真相源；原 `docs/README.md` 与旧规范文件已在 #27 精简并入 `AGENTS.md` 与自动检查脚本）
- **任务与看板**：[GitHub Issues](https://github.com/zhoujieh/miyoo-ux-canvas/issues) 与仓库关联的 GitHub Projects 看板
- **版本记录**：[`CHANGELOG.md`](CHANGELOG.md)（发版时更新）与 [`docs/release/未发布变更.md`](docs/release/未发布变更.md)
- **来源登记**：[`PROVENANCE.md`](PROVENANCE.md)
- **历史归档**：`docs/tasks/` 与 `docs/results/` 仅本地忽略留存，正式任务与评审统一见 [GitHub Issues](https://github.com/zhoujieh/miyoo-ux-canvas/issues)

### 文档与规范检查

```sh
npm run check:docs
npm run test:docs
npm run check:conventions
```
