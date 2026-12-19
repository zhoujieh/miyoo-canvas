# 最小演示测试夹具（`examples/demo-shop`）

> **完整交互演示已迁至独立仓库**：[zhoujieh/miyoo-demo](https://github.com/zhoujieh/miyoo-demo)（基于 `@zhoujieh/miyoo-design` 与本地 HTTP 模拟接口，支持 Cookie 身份差异与错误/空态模拟）。

本目录仅保留轻量化、零依赖、自包含的最小测试夹具，专供主仓 `npm test`（`scripts/demo-project.test.mjs`）与 E2E（`packages/canvas/e2e/demo.mjs`）验证画布分组、设备容器、安全区改写、导航栈、锚点连线与多预览心跳，不再存放重型静态演示页面、图片资产或独立前端构建链。

## 推荐：使用独立演示仓预览

```sh
# 1. 克隆并启动独立演示仓本地服务（默认端口 4173）
git clone https://github.com/zhoujieh/miyoo-demo
cd miyoo-demo && npm install && npm run dev

# 2. 在主仓启动开发预览（47632）打开独立演示仓
npm run preview -- --project <miyoo-demo目录> [--profile <本机配置目录>]
```

## 目录内容

- `generate.mjs`：确定性生成 `canvas/canvas.json`、`canvas/layout.json`、`canvas/annotations.json`（6 组、30 块画板、19 条连线）
- `canvas/`：由 `generate.mjs` 生成的画布描述文件
- `fixtures/`：极简自包含 HTML 页面与 `theme.css`、`shop.css`、`shop.js`（零 `node_modules` 依赖、无图片资产）
- `serve.mjs`：零依赖本地夹具服务（提供 `demo-web`、`demo-raw` 与 `preview-a`/`preview-b` 多预览上游）
- 本机配置由 `scripts/demo-project.mjs` 生成：`profile.id` 取项目真实路径的 `projectIdFor`

## 校验

```sh
node packages/schema/src/cli.mjs examples/demo-shop/canvas
node --test scripts/demo-project.test.mjs
npm run test:e2e:only -- demo
```
