# 修改单与 Agent 协作规格

> 本规格定义右侧纯 Agent 工具栏、按需独立修改单浮层及修改单逐项验收闭环契约。视觉令牌、毛玻璃材质与动效标准见 [`DESIGN.md`](../DESIGN.md)。

## 1. 右侧纯 Agent 工具栏与统一选型浮窗（#133）

- **纯单图标 Agent 入口**：右侧竖向 Dock 工具栏（`packages/canvas/src/canvas/canvas-toolbar.jsx`、`packages/canvas/src/agents/agent-toolbar-entry.jsx`）重构为纯单图标 Agent 入口，不堆叠长文本标签。
- **统一轻量二级浮窗**：点击 Agent 入口展开统一轻量二级浮窗（`packages/canvas/src/agents/agent-picker-popover.jsx`），支持：
  - 关联已有会话（按场景去重单选，自动过滤不可用 Agent）；
  - 选择品牌、模型与弹性推理等级滑杆（`packages/canvas/src/agents/effort-elastic-slider.jsx`）一键新建会话并绑定当前场景。
- **未关联场景快捷接单**：切换至未关联 Agent 的场景按回车，自动弹出轻量选型浮窗接单。

## 2. 按需独立修改单与唯一聚合入口（#133）

- **唯一聚合入口**：样式检查器属性改动、就地备注评论以及后续扩展类型，统一聚合至修改单模型（`packages/canvas/src/inspector/change-sheet-model.mjs`）与左侧展开的独立修改单浮层（`packages/canvas/src/inspector/unified-change-sheet.jsx`），经同一套修改单批次闭环与协作 Agent 交接。
- **按需显示与精简视图**：修改单入口仅在存在待办或主动打开时按需独立显示；面板去掉「待办 / 历史」切换，仅聚焦当前待办事项，底部横向排列可用 Agent 支持一键直发。

## 3. 逐项验收与沿原条目补评

- **状态边界**：协作 Agent 完成改动后仅可回报至「待验证」（`done`），**不得自行跳过验收**；由用户对照页面实际刷新结果逐项标记「已验证」（`verified`）。
- **沿原条目补评**：若某项验收未通过，直接在原修改单条目下继续回复评论描述修改点，不另起孤立任务，确保上下文连续可追溯。
