# 演示商城设计规范（DESIGN.md）

本文件仅约束 `examples/demo-shop/` 演示商城项目的视觉与组件红线。组件 API、Props 与模板用法统一由本目录的 Astryx CLI 按需查询，不在本文手抄组件字典：

```sh
cd examples/demo-shop
npx astryx component --zh --dense
npx astryx component <Name> --zh --dense
npx astryx template --zh --dense
```

## 主题与色彩

- 根容器统一由 `@zhoujieh/miyoo-design` 的 `MiYooProvider` 包裹，传入 `@astryxdesign/theme-stone/built` 的 `stoneTheme` 与 `mode="system"`。
- HTML 根节点固定 `data-astryx-theme="stone"`，所有颜色、圆角、字体与间距取自主题令牌（`--color-*`、`--radius-*`、`--font-family-*`），禁止写死色值覆盖主题。
- 深浅色通过 URL `?theme=light|dark` 与 `miyoo:theme` 事件切换 `html[data-theme]`，由主题令牌的 `light-dark()` 自动响应。

## 视口与安全区

- 默认面向 390px 手机竖屏视口设计，同时通过响应式栅格兼容平板（`>=700px`）与 PC（`>=1024px`）以及横屏、刘海、灵动岛和状态栏颜色覆盖。
- 顶栏（`header.bar`）、主内容区（`main.page`）与底栏（`footer.dock`）必须保留 `env(safe-area-inset-*)` 内边距适配，确保底部按钮不被 Home 条遮挡。

## 组件与文案克制红线

- 页面全部由 `@astryxdesign/core` 标准组件（`Card`、`Button`、`Badge`、`Banner`、`Divider`、`EmptyState`、`Heading`、`Icon`、`Link`、`RadioList`、`TabList`、`Text`、`ToggleButtonGroup`、`VStack`）与 `MiYooProvider` 组合构建。
- 严禁在商城页面内加入面向开发者的说明性文字、演示提示条或状态解释文案；所有可见文本须像真实电商 App 一样克制、自然。
- 保留画布连线与 E2E 契约所需语义结构（`header.bar`、`main.page`、`footer.dock`、`.btn`、`a.btn.danger`、`a.action`、`data-testid="anchor-cta"`、`data-testid="next-layer"`、`data-testid="add-to-cart"`、`{{promo}}`），确保画布样式检查器可稳定选中、单元素编辑并同步同类组件共享样式。
