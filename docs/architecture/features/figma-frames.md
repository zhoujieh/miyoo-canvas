# Figma 导入与本地 Frame

> 所属总览：[`docs/architecture/架构与功能地图.md`](../架构与功能地图.md)

## 有什么
- 内置 Figma 设计稿确定性 HTML 编译器与切图下载（零外部 Figma MCP 依赖）
- 本地空白 HTML Frame 画板创建、编辑、样式覆写补丁（CSS 白名单与串行锁）
- 跨源只读 `miyoo-frames` 静态托管域（禁脚本 CSP、逐级 `lstat` 禁软链）

## 核心入口
- 服务端 Figma：`packages/server/src/domains/surfaces/figma/figma-import-service.mjs`、`packages/server/src/domains/surfaces/figma/figma-import-commit.mjs`、`packages/server/src/domains/surfaces/figma/figma-html-compiler.mjs`
- 服务端 Frame：`packages/server/src/domains/surfaces/frames/frame-static-service.mjs`、`packages/server/src/domains/surfaces/frames/frame-override-patcher.mjs`、`packages/server/src/domains/surfaces/frames/frame-figma-routes.mjs`
- 画布 Figma：`packages/canvas/src/figma/figma-import-dialog.jsx`、`packages/canvas/src/figma/use-figma-import-controller.jsx`
- 画布 Frame：`packages/canvas/src/frame/use-frame-draw.jsx`、`packages/canvas/src/frame/use-frame-creation.jsx`、`packages/canvas/src/frame/frame-preset-inspector.jsx`

## 怎么验
- `node --test --import ../../scripts/test-guard-miyoo-home.mjs test/figma-compiler.test.mjs test/figma-import-service.test.mjs test/frame-static-service.test.mjs`
- `node --test --import ../../scripts/test-guard-miyoo-home.mjs test/figma/figma-api.test.mjs test/frame/frame-draw.test.mjs`

## 常见坑
- 异步导入提交 `canvas.json`/`layout.json` 须走 `mutation-coordinator` 多文档锁与 ETag CAS，严禁无锁覆写
- `miyoo-frames` 静态服务只放行 `frames/<id>.html` 与 `assets/figma/<file>`，严禁泄漏主域令牌
- 避免 `packages/canvas/src/frame/` 与 `packages/canvas/src/figma/` 新增跨特性反向引用

## UI 验收卡
- 状态：待挂接（预留给后续挂接 ≤ 30 行 UI 验收卡）
