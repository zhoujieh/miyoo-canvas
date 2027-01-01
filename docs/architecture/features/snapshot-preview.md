# 冻结快照、外链代理与本地预览

> 所属总览：[`docs/architecture/架构与功能地图.md`](../架构与功能地图.md)

## 有什么
- 冻结冲印快照：桥端仅拍首屏，宿主经画布级冲印队列与全局外链队列落盘。
- 快照外链代理（`snapshot-image` / `snapshot-asset`）共享 SSRF 防护、同源令牌与本地缓存。
- 实时视口调度与隔离本地预览（`47632` 开发预览与 `47631` 安装版严格隔离）。

## 核心入口
- 快照与外链代理：`packages/server/src/domains/proxy-snapshot/board-snapshots.mjs`、`packages/server/src/domains/proxy-snapshot/safe-fetch.mjs`、`packages/server/src/domains/proxy-snapshot/snapshot-image.mjs`、`packages/server/src/domains/proxy-snapshot/snapshot-asset.mjs`、`packages/server/src/domains/proxy-snapshot/external-fetch-cache.mjs`
- 实时与快照调度：`packages/canvas/src/board/live-scheduler.mjs`、`packages/canvas/src/board/snapshot-controller.mjs`
- 本地预览与守护：`scripts/preview.mjs`、`packages/server/src/domains/kernel/control.mjs`

## 怎么验
- `node --test packages/server/test/board-snapshots.test.mjs packages/server/test/snapshot-image.test.mjs`
- `node --test packages/canvas/test/board/live-scheduler.test.mjs scripts/preview.test.mjs`

## 常见坑
- `snapshot-image` 与 `snapshot-asset` 必须复用 `safe-fetch.mjs`，公网模式禁止启用 `external-fetch-cache.mjs`。
- 开发预览固定使用 `~/.miyoo-dev` 与 `47632`，严禁占用安装版端口 `47631`。
- 自动化单测一律使用临时端口（`0`）与独立 `MIYOO_HOME`（固定端口占用已由 `scripts/check-code-rules.mjs` 拦截）。

## UI 验收卡
- 状态：待挂接（预留给 Jee 后续挂接 ≤ 30 行 UI 验收卡）。
