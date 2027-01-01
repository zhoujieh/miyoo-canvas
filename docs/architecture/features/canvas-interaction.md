# 画布交互、浮层与自由元素

> 所属总览：[`docs/architecture/架构与功能地图.md`](../架构与功能地图.md)

## 有什么
- 工作区画布、画板选择/框选、空间连线与分角色无冲突撤销栈。
- 自由元素（`canvas.elements`）增删改查、拖拽缩放与资源上传（`/api/assets`）。
- 就地评论落钉、随行修改单浮层、样式检查器与多端单位适配。

## 核心入口
- 工作区与画布：`packages/canvas/src/workspace.jsx`、`packages/canvas/src/canvas/canvas.jsx`、`packages/canvas/src/canvas/board-selection.mjs`
- 撤销引擎：`packages/canvas/src/history/history-engine.mjs`
- 自由元素：`packages/canvas/src/canvas/use-free-elements.jsx`、`packages/canvas/src/canvas/free-element-node.jsx`、`packages/server/src/domains/storage/assets.mjs`
- 修改单与评审浮层：`packages/canvas/src/review/canvas-review.jsx`、`packages/canvas/src/inspector/unified-change-sheet.jsx`、`packages/canvas/src/inspector/style-inspector.jsx`

## 怎么验
- `node --test packages/canvas/test/canvas/board-selection.test.mjs packages/canvas/test/canvas/free-elements.test.mjs`
- `node --test packages/canvas/test/workspace/workspace-state-models.test.mjs packages/canvas/test/flow/spatial-and-history.test.mjs`
- `node --test packages/server/test/free-elements.test.mjs packages/schema/test/free-elements.test.mjs`

## 常见坑
- 样式检查器与就地评论共走同一修改单状态机，严禁另建独立发单入口。
- `packages/canvas/src/` 禁止新增 `.astryx-*` 覆盖、裸 `#hex` 色值或像素圆角（由 `scripts/check-code-rules.mjs` 增量拦截）。
- 已有画板坐标归用户掌控，不要覆盖或先删再建已有画板。

## UI 验收卡
- 状态：待挂接（预留给 Jee 后续挂接 ≤ 30 行 UI 验收卡）。
