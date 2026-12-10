# 任务书 P6e：左侧场景导航的层次

选用：codex / gpt-6.2-sol / high。理由：要先做"能否用现成组件"的可行性判断，再取舍实现；且必须保住拖动排序、键盘排序等原画板行为，回归面不小。

## 目标与为什么

用户 2026-12-09 的反馈：左侧场景菜单"太没有层次了"，并问"有没有组件可以直接用"。现状（**实测**，见用户截图）：入口"全部场景"、三个分组头、12 个场景项、选中项的视觉差别都很小；流程与页面的默认图标肉眼难辨；选中态只是很浅的灰底。

## 依据

- `docs/conventions/DESIGN.md` 的「场景导航（左侧面板）」一节，逐条照做；「Components」里关于项目级原语的约束。
- `docs/conventions/设计验收清单.md` 的新增普查项「场景导航层次」与放宽后的「外壳文字层级」。
- 现状入口：`packages/canvas/src/scene-nav.jsx`、`scene-nav-icons.mjs`、`ui/index.jsx` 的 `ListRow` / `SectionHeader`、`ui/primitives.css`、`workspace.css` 中 `.scene-nav-*` 与 `.workspace-scene-*` 规则、`workspace-header.jsx` 的 `ScenePanelHeader`。
- 候选现成组件：`@astryxdesign/core@0.7.11`（MIT，已是依赖）的 `SideNavSection`、`SideNavItem`（支持图标与选中图标、`endContent` 计数、`isHeaderHidden`），源码在 `node_modules/@astryxdesign/core/src/SideNav/`。

## 范围

允许改：
- `packages/canvas/src/scene-nav.jsx`、`scene-nav-icons.mjs`、`ui/index.jsx`（新增 `NavSection` / `NavItem` 等原语，或改造 `ListRow` / `SectionHeader`）、`ui/primitives.css` 中与导航行有关的规则、`workspace.css` 中 `.scene-nav-*` 与场景面板的**布局与排版**规则、`workspace-header.jsx` 里 `ScenePanelHeader` 的内容区（不动面板头本身）
- `packages/canvas/e2e/design-census.mjs`（放宽导航面板的层级上限、新增「场景导航层次」检查）、`design-screens.mjs`、`design-states.mjs`、`edit.mjs` 及 `test/` 中与场景导航有关的断言
- `docs/results/P6e结果.md`

不许碰：`flow-links.*`、`edge-routing.mjs`、检查器与画板属性相关文件、`PanelHeader` 的布局、`tokens.css` 中既有 token 的取值、`Theme` 与主题切换、`packages/server`、`packages/mcp`、`packages/schema`、`design-exemptions.json`（不得新增豁免）、`assets/scene-nav-icons.woff2`。P6a 到 P6d 四条分支同时在改色彩、主题与面板，本任务**只改导航的排版与层次**，不要碰颜色取值（读 token 变量即可），以免合流冲突。

## 要做的事

1. **先做可行性判断（写进结果文档）**：用 `SideNavSection` / `SideNavItem` 做一个最小原型，判断能否满足下面全部条件：
   - 脱离 `SideNav` 容器单独使用时渲染正常，无需额外 Context；
   - 外壳普查不新增豁免（颜色、字号、圆角、对比度只读 token，或能映射到 token）；
   - 拖动排序（鼠标、触摸）与 `Alt+↑/↓` 键盘排序仍可用（`scene-nav.jsx` 用的是 `@dnd-kit`，需要能把 `SideNavItem` 放进可排序的包装里）；
   - 悬停显示完整标题、折叠记忆、选中跳转保持。
   四条都满足就**封装成项目级原语**后使用，业务组件不直接引用 Astryx；任何一条不满足，就改造项目自己的 `ListRow` / `SectionHeader`。**判断依据与取舍理由用实测证据写清楚**（哪一条在什么情况下失败）。
2. **按 DESIGN.md 落地四层**：入口"全部场景"（`title`，右侧总数，独立置顶加细线）、分组头（`label-strong`，右端计数加折叠箭头，上方 16px）、场景项（`body`，32px 行高，图标 16px）、次要信息（`caption`）。
3. **选中态**：整行 `surface-sunken` 底，文字 600，行左缘 2px `primary` 竖条。
4. **默认类型图标**：只改"场景数据没有配置 `navIcon` 时"的默认字形，使流程与页面一眼可辨；已配置 `navIcon` 的场景保持原样（原画板的行为）。结果文档里附这两个字形的截图放大图，并说明选择理由。
5. **保留行为清单**（逐条在结果文档里写实测结果）：鼠标拖动排序、触摸拖动、`Alt+↑/↓`、折叠记忆（刷新后保持）、悬停显示完整标题、选中后画布跳转、窄屏抽屉布局下的导航。

## 约束

- `CLAUDE.md` 共同约束全部适用；**不新增依赖**。
- 原样度登记项（场景拖动排序、图标字体）不得丢失行为；若需改 `scene-nav.jsx` 的结构，以 `git diff` 逐段说明原因。
- 本任务不改全局字体、不改面板头、不改面板宽度与调宽行为。

## 验收标准

1. `npm test` 全过；`npm run test:e2e` 全过；`annotations.mjs` 单独跑 3 次均通过。
2. `node packages/canvas/e2e/design-census.mjs --strict` 退出码 0，不放宽其他阈值、不新增豁免；「场景导航层次」检查通过：入口、分组头、场景项、选中项四类 `font-size × font-weight × color` 两两不同，选中项有 2px 竖条，导航面板内文字层级 ≤ 4 档。
3. 截图：S2（概览导航展开、长列表）与 S9（悬停）在 1440×900 与 1024×720 各一张，另加"选中项与默认图标"局部放大一张，存 `docs/results/p6e-shots/`。
4. 结果文档按「任务 → 结果 → 证据 → 未解决问题」写，每条结论标注 **实测** 或 **推测**。

## 产出位置

- 分支：先 `git branch -m` 改名为 `p6e-nav`，`git push -u origin p6e-nav`。
- 结果：`docs/results/P6e结果.md`。
- 起点：`p5c-polish`（含本任务书引用的 DESIGN.md 新章节）。不合并、不碰 `main`。
