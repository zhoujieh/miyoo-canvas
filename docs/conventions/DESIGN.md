---
version: alpha
name: MiYoo ux Canvas
description: 画布外壳（导航、工具、检查器、评审、状态栏）的设计规范。画布里的设计稿是主角，外壳是安静的工作台。
colors:
  canvas: "#F6F6F7"
  surface: "#FFFFFF"
  surface-sunken: "#F4F4F5"
  surface-hover: "#F4F4F5"
  text: "#18181B"
  text-secondary: "#52525B"
  text-tertiary: "#6B6B74"
  text-disabled: "#A1A1AA"
  border: "#E4E4E7"
  border-strong: "#D4D4D8"
  primary: "#18181B"
  on-primary: "#FFFFFF"
  review: "#009BFF"
  inspect: "#9533EC"
  success: "#388360"
  warning: "#B7791F"
  danger: "#F24822"
typography:
  title-lg:
    fontFamily: "-apple-system, 'PingFang SC', 'SF Pro Text', 'Helvetica Neue', sans-serif"
    fontSize: 15px
    fontWeight: 600
    lineHeight: 22px
  title:
    fontFamily: "-apple-system, 'PingFang SC', 'SF Pro Text', 'Helvetica Neue', sans-serif"
    fontSize: 13px
    fontWeight: 600
    lineHeight: 20px
  body:
    fontFamily: "-apple-system, 'PingFang SC', 'SF Pro Text', 'Helvetica Neue', sans-serif"
    fontSize: 13px
    fontWeight: 400
    lineHeight: 20px
  label:
    fontFamily: "-apple-system, 'PingFang SC', 'SF Pro Text', 'Helvetica Neue', sans-serif"
    fontSize: 12px
    fontWeight: 500
    lineHeight: 16px
  label-strong:
    fontFamily: "-apple-system, 'PingFang SC', 'SF Pro Text', 'Helvetica Neue', sans-serif"
    fontSize: 12px
    fontWeight: 600
    lineHeight: 16px
  body-sm:
    fontFamily: "-apple-system, 'PingFang SC', 'SF Pro Text', 'Helvetica Neue', sans-serif"
    fontSize: 12px
    fontWeight: 400
    lineHeight: 16px
  caption:
    fontFamily: "-apple-system, 'PingFang SC', 'SF Pro Text', 'Helvetica Neue', sans-serif"
    fontSize: 11px
    fontWeight: 500
    lineHeight: 14px
    letterSpacing: 0.02em
  mono-sm:
    fontFamily: "ui-monospace, 'SF Mono', Menlo, monospace"
    fontSize: 11px
    fontWeight: 400
    lineHeight: 14px
rounded:
  sm: 4px
  md: 8px
  lg: 12px
  full: 9999px
spacing:
  xxs: 2px
  xs: 4px
  sm: 8px
  md: 12px
  lg: 16px
  xl: 24px
  xxl: 32px
motion:
  fast:
    duration: 120ms
    timingFunction: cubic-bezier(0.2, 0, 0, 1)
  base:
    duration: 160ms
    timingFunction: cubic-bezier(0.2, 0, 0, 1)
components:
  panel:
    backgroundColor: "{colors.surface}"
    rounded: "{rounded.lg}"
    padding: "{spacing.lg}"
  panel-header:
    typography: "{typography.title-lg}"
    textColor: "{colors.text}"
    height: 48px
  section-header:
    typography: "{typography.label-strong}"
    textColor: "{colors.text-secondary}"
    height: 28px
  list-row:
    typography: "{typography.body}"
    textColor: "{colors.text}"
    backgroundColor: "{colors.surface}"
    rounded: "{rounded.md}"
    height: 32px
  list-row-hover:
    backgroundColor: "{colors.surface-hover}"
  list-row-selected:
    backgroundColor: "{colors.surface-sunken}"
    textColor: "{colors.text}"
  list-row-meta:
    typography: "{typography.body-sm}"
    textColor: "{colors.text-tertiary}"
  tool-capsule:
    backgroundColor: "{colors.surface}"
    rounded: "{rounded.full}"
    padding: "{spacing.xs}"
  tool-button:
    textColor: "{colors.text-secondary}"
    rounded: "{rounded.full}"
    size: 32px
  tool-button-active:
    backgroundColor: "{colors.primary}"
    textColor: "{colors.on-primary}"
  edge-line:
    backgroundColor: "{colors.inspect}"
    height: 1.5px
  edge-label:
    backgroundColor: "{colors.inspect}"
    textColor: "{colors.on-primary}"
    typography: "{typography.caption}"
    rounded: "{rounded.sm}"
    padding: "{spacing.xs}"
  field:
    typography: "{typography.body}"
    textColor: "{colors.text}"
    backgroundColor: "{colors.surface-sunken}"
    rounded: "{rounded.sm}"
    height: 28px
  divider:
    backgroundColor: "{colors.border}"
    height: 1px
  input-outline:
    textColor: "{colors.border-strong}"
  canvas-surface:
    backgroundColor: "{colors.canvas}"
  disabled-text:
    textColor: "{colors.text-disabled}"
  review-pin:
    backgroundColor: "{colors.review}"
    textColor: "{colors.on-primary}"
    rounded: "{rounded.full}"
    size: 28px
  inspect-marker:
    backgroundColor: "{colors.inspect}"
    size: 6px
  status-success:
    textColor: "{colors.success}"
  status-warning:
    textColor: "{colors.warning}"
  status-danger:
    textColor: "{colors.danger}"
  empty-state:
    typography: "{typography.body-sm}"
    textColor: "{colors.text-tertiary}"
    padding: "{spacing.lg}"
---

# MiYoo ux Canvas 设计规范

状态：2026-12-09 起草，等用户确认取向后生效。标注：**实测** = 本机量出来；**推测** = 据经验判断。

## Overview

**一句话**：外壳是安静的工作台，画布里的设计稿才是主角。外壳的任何元素都不应比设计稿更抢眼。

**参照**（取其具体做法，不取气质形容词）：
- **Google Stitch**：无界画布、悬浮胶囊、不画通栏分割线，用于外壳的整体构图。
- **Figma UI3**：右侧属性检查器的分组、双列数值输入、紧凑行高，用于检查器与修改单。
- **Linear**：列表行的信息排布、悬停才出现的行内操作、分组计数，用于场景目录与评审列表。

**密度定位**：专业工具密度。正文 13px，行高 32px（紧凑 28px），宁可信息多而不松散，也不做成"大按钮加大留白"的消费级样子。

**用色原则：颜色只表意，不装饰。** 90% 的界面是中性色。

| 颜色 | 含义（唯一） |
| --- | --- |
| 中性灰阶 | 结构：底、面、线、文字 |
| `primary` 近黑 | 当前激活的工具、主操作 |
| `review` 蓝 | 评审模式相关（标注钉、评审列表高亮） |
| `inspect` 紫 | 样式检查与选中相关（悬停虚线、选中框） |
| `success` / `warning` / `danger` | 状态，只出现在小面积图标或文字上 |

蓝与紫沿用原画板已调好的取值，属原样迁移范围，不改色值，只收紧使用范围。**分组标题、装饰点缀不得使用蓝或紫。** 例外（用户 2026-12-09 决定）：**画布连线、连线标签、端点沿用原画板的紫色（`inspect`）**，这是原画板的辨识度，不再改成灰色。

**深浅两套主题**：所有颜色 token 有浅色与深色两组取值，语义不变（`primary` 在深色下是近白实心，`on-primary` 随之变近黑）。具体见下方 Dark mode。

## Colors

画布底 `canvas` 配 1px 低对比点阵；浮层与面板用 `surface`；选中行、输入框底用 `surface-sunken`；分割只用 `border` 一档细线，且只放在"组与组之间"，不放在行与行之间。

禁用控件可使用 `text-disabled`，不受 4.5:1 约束，但必须与普通文字、链接明显不同（颜色加上 `cursor: not-allowed`，不得与提示文字同色）。

文字三档：`text`（主）、`text-secondary`（次）、`text-tertiary`（元信息）。`text-disabled` 只用于禁用态。

对比度硬规则：正文与元信息文字对其背景 ≥ 4.5:1（`text-tertiary` 在白底约 5.3:1、在 `surface-sunken` 与 `surface-hover` 底约 4.8:1，是允许的最浅文字色，不得再浅，各状态不设例外）。

**协作者色板**（多 Agent 光标与标签）：6 色，必须"一眼能分出是谁"。规则：① 色相只需避开 `review`（约 205°）与 `inspect`（约 275°）各 ±15°，不得出现洋红与紫；与 `success`、`warning`、`danger` 允许相近，因为协作色总是带着名字出现；② 任意两色色相差 ≥ 45°，或同一色相族内明度（L*）差 ≥ 20；③ 不得出现"两个绿色"或"两个蓝色"这种肉眼分不清的组合。区分不能只靠颜色：协作标签带同色 6px 圆点，状态栏里每个名字前加同色圆点，顺序按加入时间固定，标签贴着光标放置。协作标签的层级低于标注钉，与标注钉相遇时自动偏移，不得遮住标注序号。

## Typography

只有 7 档（见上方 token），整个外壳不得出现表外字号。

- **层级先靠字重与颜色，再靠字号。** 同一块界面里可见的文字层级不超过 3 档（例如：标题 `title`、正文 `body`、元信息 `body-sm` 或 `caption`）。
- 数字与时间一律 `font-variant-numeric: tabular-nums`，列表里的数值列右对齐。
- 标识符、路径、URL、快捷键用 `mono-sm`。
- 中文不用大写、不加字距、不用斜体。
- 画布上的画板标题随缩放，用 `title` 的字重和 `text` 色；副标题用 `caption` 加 `text-tertiary`。

## Layout

### 外壳几何

- **面板按内容定高。** 左侧导航与右侧检查器默认宽 240 / 280px，保留手动调宽（左 200–360px，右 240–400px），高度由内容决定，设 `max-height: calc(100vh - 上下留白)`，超出时内部滚动。**禁止无内容时撑满整个视口高度**（**实测**：当前版本两块面板各撑满约 880px 却只有 3 行内容）。
- **画布铺满窗口到底边**，状态栏、缩放、撤销胶囊悬浮其上，不得出现看不见的通栏把画板硬切；不得有无含义的全宽线条。
- 空状态占用不超过 96px 高：一行说明加一句下一步提示，不画满高白卡。
- 浮层与视口边缘留 16px；浮层之间留 8px。窄于 1280px 时左右面板改为覆盖式，不挤压画布。
- **同一信息只出现一次。** 项目名只在左上入口出现，展开的导航面板不再重复标题（**实测**：当前版本项目名重复出现）。
- 每块面板顶部只有一个 `panel-header`（48px），**内容整体垂直居中**：标题与图标按钮的中线对齐，上下内边距相等（**实测**：当前版本标题上方留白约 63px、下方约 39px，所有面板都偏下）。有副标题（如标签名与 id）时与标题同放一块，整块仍垂直居中，高度可增至 56px，上下内边距仍相等。头部含标题与不超过 3 个图标按钮，关闭按钮永远在最右，与其它图标同一基线。**所有面板（场景、检查器、评审、修改单、抽屉、对话框）的头部用同一个 `PanelHeader`，高度、内边距、基线一致。**面板标题不得被截断到 4 个字符以内，图标区放不下时把次要图标收进"更多"菜单；面板头只放与该面板对象有关的控件（例如修改单头部不放设备选择）。面板标题写对象名（检查器写元素名，如"商品和配送"，标签名与 id 用 `mono-sm` 灰字跟在后面），不写裸标签名。

### 间距

全部取 4 的倍数（`xs`/`sm`/`md`/`lg`/`xl`/`xxl`）。**面板内边距统一 `lg`（16px），标题、分组头、字段、列表行共用同一条左边缘与右边缘，不得再在分组或字段外加第二层缩进**（**实测**：当前检查器标题距面板边 24px、字段再缩进约 24px，内容区被挤窄）。分组头的折叠箭头放在右端，使分组标题文字与字段左缘对齐。区块之间 `lg`（16px）；行内元素之间 `sm`（8px）。**分组靠留白，其次靠一条细线，最后才用底色；不套"卡片里的卡片"。**

### 面板的位置与显示

- **属性面板（编辑模式下的检查器）默认"跟随选中对象"**：选中页面内元素时贴在该元素旁，只选中画板时贴在该画板旁。优先放在对象右侧，放不下换左侧，再放不下贴视口边缘并保持 16px 留白；不得遮住所选对象本身，也不得压到右侧工具胶囊。平移、缩放画布时随对象移动；对象移出视口时面板停靠在最近的视口边缘，不消失、不抖动。
- **面板头提供"固定到右侧 / 取消固定"图钉按钮**（算在 3 个图标之内）。固定后回到右侧停靠，宽度可调；固定状态记在本机，刷新后保持。窄屏（抽屉布局）始终固定为抽屉，不显示图钉。
- **没有选中任何画板时，不显示属性面板**（包括固定状态）：不画空面板，不写"选择画板以查看信息"。工具栏上的"属性 / 修改单"按钮在此状态仍可点击，选中画板后面板出现。预览模式的修改单面板与标注模式的评审面板不受此条影响，它们不依赖选中。
- **面板里不写操作说明**：像"点击页面内元素编辑样式"这类句子一律删除，说明交给悬停提示与快捷键帮助。面板里只允许出现：对象名、数据、错误与状态提示、带真实入口的空状态。同一含义在面板里最多写一次。

### 场景导航（左侧面板）

用户 2026-12-09 反馈左侧场景菜单"没有层次"（**实测**：入口、分组头、场景项、选中项的视觉差别都很小，12 个场景项一个样，类型图标 `link` 与 `list` 肉眼难辨，选中态只是一层很浅的灰底）。规则：

1. **四层，各有不同的字号、字重、颜色，靠这个拉开层次，不靠加色或加框**：
   - **入口**"全部场景"：`title`（13/600）加 `text`，右侧是场景总数，独立置顶，与下面的分组之间留 8px 并画一条细线；它是总览，不属于任何分组。
   - **分组头**：`label-strong`（12/600）加 `text-secondary`，右端计数加折叠箭头，上方留 16px。
   - **场景项**：`body`（13/400）加 `text`，行高 32px，图标 16px 用 `text-secondary`。
   - **次要信息**（计数、拖动把手）：`caption` 加 `text-tertiary`。
2. **选中态要一眼看到**：整行 `surface-sunken` 底，文字升到 600，行左缘一条 2px 的 `primary` 竖条（不使用紫或蓝，它们另有含义）。悬停只加底色，不加竖条。
3. **类型图标要分得清**：流程与页面用不同图标；图标取自 Lucide（见 Iconography 第 4 条；原先的图标字体已由用户 2026-12-09 的图标要求取代，场景数据里配置的 `navIcon` 经映射表仍然生效），默认图标选择语义明确且肉眼可辨的字形。
4. **折叠的分组**：收起时头部右侧仍显示计数；展开状态记在本机（沿用现有实现）。
5. **保留的行为**：拖动排序（鼠标、触摸，`Alt+↑/↓` 键盘排序）、折叠记忆、悬停显示完整标题、选中跳转；这些来自原画板，不得丢。
6. **文字层级豁免**：外壳文字层级普查对"单个面板内 ≤ 3 档"的限制，对导航面板放宽到 ≤ 4 档（入口、分组头、场景项、次要信息各一档）；其他面板不变。
7. **用现成组件的判据**：可以使用 `@astryxdesign/core` 的 `SideNavSection` / `SideNavItem`（MIT，已是依赖），但**必须封装进项目级原语**（`NavSection` / `NavItem`），业务组件不直接引用；并且必须满足：外壳普查不新增豁免、拖动排序与键盘排序保留、颜色字号只读 token。任何一条做不到，就改造项目自己的 `ListRow` / `SectionHeader`，不为了"用组件"而破坏上述约束。

### 顶栏右侧

画布右上角是一个与左上项目入口对称的小胶囊 `ToolCapsule`，按顺序放：**在系统浏览器打开**（图标加悬停提示）。主题切换放在左下状态栏旁的控件区，不放顶栏。"在系统浏览器打开"打开的是当前画布本身（当前场景），不是任意地址；在 Orca 内置浏览器里使用时尤其需要它。

### 信息密集场景（本规范的重点）

信息多时，不靠"全部摊开再缩小字号"，而靠下面五条。

1. **三档密度，按所处层级自动切换。**
   - **概览**（画布缩放 < 60%）：画板只显示标题；连线标签、副标题、元信息隐藏；仅悬停或选中的连线显示标签。
   - **工作**（60%–150%）：标题加副标题；连线标签常显但变为中性小胶囊。
   - **细节**（> 150%）：再显示元信息（路径、尺寸、状态）。
   （**实测**：当前版本 40% 缩放下连线标签与说明文字全部常显，互相重叠。）
2. **渐进披露。** 默认只给"够做下一步决定"的信息；其余放到悬停、展开或二级面板。行内操作按钮只在悬停或聚焦时出现（评审列表已有此做法，扩展到所有列表）。
3. **固定的列表行结构**（场景目录、评审、修改单共用，见 Components 的 `list-row`）：`图标 16px | 主文本（弹性，单行省略，悬停显示全文）| 元信息（右对齐，tabular-nums）| 行内操作（悬停才出现）`。行内操作出现时，主文本先省略（保留省略号）再让位，不得把文字硬切。行高 32px（紧凑 28px）。**组头必须比组内字段标签更醒目**：`section-header` 用 `label-strong`（12/600）加 `text-secondary`，组头上方留 8px 并在组与组之间画细线；字段标签用 `caption` 加 `text-tertiary`，不得倒挂。
   - **评审行**：主文本为标注标题或首句；元信息为 `#序号 · 作者 · 相对时间`（tabular-nums）；有附件时显示附件图标与数量。筛选已经表达了状态时，行内不重复状态，只在"全部"下用小图标区分；分段控件带数量，如"全部 30 / 未处理 24 / 已处理 6"。
   - **信息不倒退**：整改不得为了行高统一而删减已有信息字段。去掉某个字段必须有本规范的明文依据，否则评审按倒退处理。
4. **分组带计数，可折叠，组头吸顶。** 组头用 `section-header`，右侧计数用 `text-tertiary`；折叠状态记忆在本机。超过 100 行时启用虚拟滚动。
5. **检查器采用"分组加改动标记"。**
   - 六个分组可折叠，默认只展开"布局"和"文字"，其余收起；分组头 28px，只在组与组之间画细线。
   - 窄栏（280px）下双列排布，输入框内放图标或单位，不单独放标签列。
   - 已被修改的字段左侧显示 6px 的 `inspect` 色圆点；组头显示"已改 N"；提供"仅看已改动"开关。
   - 修改单按"元素"分组，每条是 `属性  旧值 → 新值`，旧值用 `text-tertiary` 加删除线，新值用 `text`；底部吸底放"复制 / 导出"。**新值任何情况下不得截断**：侧栏窄栏里属性名占一行，`旧值 → 新值` 在第二行并允许换行，颜色值前加 12px 色块；弹窗里属性列约 96px，旧值、箭头、新值紧挨，不三等分铺满。元素组头用 `title` 显示元素名，标识符用 `mono-sm` 跟在后面，不用比内容还弱的小灰字，**侧栏与弹窗的元素组头写法必须一致**。底部操作排在一行，"清空"这类危险操作靠右或收进"更多"。
   - **画板属性面板与元素检查器是同一类面板**，同样用分组头、双列 `Field`、折叠：标题写画板名，设备、状态、主题、连线分组各一个 `SectionHeader`；枚举值用下拉并显示中文（"就绪"而不是 `ready`），不在输入框下方罗列枚举原文。
   - **`Field` 的唯一写法**：前置图标或字母 + 值 + 单位，只有找不到合适图标时才用框上方标签；颜色值显示为 `#RRGGBB` 并用 `mono-sm`；组内字段不得与组同名；不得把两个汉字压扁当图标。
   - 改动圆点画在被改字段内部左缘（或把该字段前置图标染成 `inspect` 色），不夹在两个字段之间；重置在悬停字段时出现在框内右侧。开关与复选一律用项目原语，不用浏览器原生控件。

### 连线与标签

**连线整体回到原画板的样式（用户 2026-12-09 决定，推翻此前"灰色圆角折线"的整改）**，属原样迁移范围，以 `p5a-shell` 分支的 `flow-links.jsx` / `flow-links.css` 及其在 `flow-adapter.jsx` 中的接入方式为底原样拷贝，不重写：

- **形状**：三次贝塞尔曲线，控制点水平偏移为两端水平距离的 0.46 倍；自环用上拱曲线。**默认曲线不穿过任何画板时原样使用；会穿过时只改“走哪条路”，不改曲线样式**（见下面“连线不得遮挡画板”）。不做圆角折线、不做直角折线。
- **颜色与线型**：描边取 `--canvas-highlight`（即 `inspect` 紫），线宽取 `--canvas-highlight-width`，圆头圆角，`non-scaling-stroke`，不接收指针事件。两端各一个白色小圆点（半径约 3.2 乘缩放），终点带开口箭头；箭头区域带 12px 的透明命中区，点击跳转到目标画板。
- **标签**：紫底小圆角胶囊，字色取 `on-primary`（浅色下是白字；深色下 `on-primary` 为深色，对比度约 6.5:1，白字仅约 2.7:1，故随 token），字号随缩放（`10 × (0.65 + 0.35 × 缩放)`），居中放在曲线中点，可点击跳转；超宽时换行，不省略。
- **连线不得遮挡画板（用户的硬要求，2026-12-09 再次确认；我此前误读成“可以穿过画板”，已纠正）**：连线（含标签、端点、箭头）不得压在任何画板内容或画板标题上。样式不变（贝塞尔、紫色、白色端点、箭头、紫底标签），从另外三个角度解决：
  1. **走路**：两端仍落在画板左右缘（出口在右缘，入口在左缘，带锚点的出口在右缘该元素同高处）。默认曲线若穿过任何画板（外扩 8px，含画板上方标题带），就改走画板之间的空隙：在障碍物之间的空隙里找最短路径，再把路径经过的点拟合成**平滑的三次贝塞尔曲线**（曲线样式与原来一致，只是多几个中间控制点），拐弯处不出现尖角。路径总长不超过原曲线的 2.5 倍，超过则降级为下一条。
  2. **分层**：连线画在画板图层**之下**，画板内容永远盖住连线；仅端点圆点与箭头画在画板边缘外侧（落在画板外 0 到 4px），不被盖住。找不到绕行路径时降级为“连线沿默认曲线，从画板下方穿过”，视觉上不遮挡内容。
  3. **标签**：标签放在连线上不压任何画板（外扩 4px）的位置，沿曲线从中点向两侧找最近的合法位置；找不到时标签隐藏，悬停连线或选中时在最近合法位置显示。标签之间也不得互相完全盖住。
  - 连线与画板的重叠度量：把曲线采样（每 4px 一个点），落在任何画板矩形（外扩 0）内的点数必须为 0（端点圆点和箭头除外）。**升级后的普查项“连线遮挡画板” = 0**（见验收清单）。
- 深色主题下连线与标签取深色 `inspect` 值，仍是同一语义。

### 流程布局（画板怎么摆）

用户 2026-12-09 指出：示例里的连线"是乱的"。**实测**根因在示例的摆位：画板按 `index % 5` 摆成两排网格，连线是网格上的纵向对连加上 4 条向左回连，与"流程"无关。规则：**一个流程从左往右；有分支，分支往下一行；以此类推。**

1. **列 = 先后**：列号取"从起点出发的最长路径深度"。每条正向连线的目标必须在源的**右侧列**（目标 x > 源 x）。成环的连线（回边）不参与摆位，只在路由时从画板下方的空隙绕回，每个场景组最多 2 条。
2. **行 = 分支**：同一画板的多个后继，第一个（按连线声明顺序）留在同一行的下一列；其余依次放到**下面新开的行**，仍从源的右侧下一列起；分支自己的后继继续往右，分支里再分支就再往下一行。汇合点（多个前驱）放在第一个前驱所在行，列取前驱列的最大值加 1。
3. **间距**：列间留出 ≥ 160px 的空隙（容纳连线与标签），行间留出 ≥ 120px（含画板标题带 44px）；不同场景组上下堆叠，互不重叠。
4. **画布是数据，布局是函数**：摆位由纯函数 `flowLayout(boards, links)` 给出，示例夹具用它生成 `layout.json`，不再手写坐标；Agent 与用户手动拖过的画板位置以 `layout.json` 为准，不被自动覆盖。
5. **可量化**：夹具里 100% 的正向连线满足"目标在源右侧"；连线两两交叉数 ≤ 4；每个分支起点所在行的下方一行有该分支的画板；任何两个画板（含标题带）不重叠。
- 密集档位规则保留：概览档（< 60%）只在悬停或选中时显示标签，其余档位常显。该条是显示策略而非样式，若用户要求"任何缩放下标签都常显"，以用户为准。

### 工具胶囊与状态栏

- 右侧竖排工具按"模式 | 视图 | 面板"三组，组间用 8px 间隔加一条短细线，按钮 32px，图标统一 20px、描边 1.5px、同一套图标库。
- 悬停提示统一为"名称 + 快捷键"。
- 左下角状态栏元素必须带文字或提示；孤立的状态圆点不允许（**实测**：当前版本左下角有一个无标签绿点）。
- 去掉画布库默认的水印文字（"React Flow"）。需先核对该库许可证对隐藏署名的要求再改。

## Elevation & Depth

只有两层，外加平面：
- **0 平面**：只用 1px `border`，无阴影，不透明。
- **1 浮层**（面板、胶囊、顶栏胶囊、状态栏）：**毛玻璃**，见下。阴影 `0 1px 2px rgba(0,0,0,.06)`（浅色）。
- **2 弹出**（菜单、对话框、气泡）：同样毛玻璃，阴影 `0 8px 24px rgba(0,0,0,.12)`（浅色）；深色下阴影加深到 `.40`。

**毛玻璃（用户 2026-12-09 决定，取代此前"不使用毛玻璃"）**：所有浮层（层级 1 与 2）使用半透明面加背景模糊：
- 背景：浅色 `rgba(255,255,255,.80)`，深色 `rgba(26,26,29,.84)`；`backdrop-filter: blur(24px) saturate(1.5)`（并写 `-webkit-` 前缀）；浮层内嵌的输入框与选中行用不透明或更高不透明度的 `surface-sunken`，避免"玻璃套玻璃"。
- 边缘：1px 内描边，浅色 `rgba(255,255,255,.6)` 叠外描边 `rgba(24,24,27,.08)`；深色 `rgba(255,255,255,.10)`。顶部可有 1px 高光，不做渐变彩光。
- **可读性硬规则**（2026-12-09 修订：P6d 首版按"叠在纯白与纯黑上都 ≥ 4.5:1"算，推出 94% 不透明度，几乎看不出玻璃，与要求冲突，故改口径）：浮层面分别叠在**该主题的画布底色、纯白、纯黑**三种背景上计算文字对比度。`text` 在三种背景上都须 ≥ 4.5:1；`text-secondary` 与 `text-tertiary` 在**画布底色**和**该主题的同向极端**（浅色主题取纯白，深色主题取纯黑）上须 ≥ 4.5:1，在**反向极端**（浅色主题叠纯黑、深色主题叠纯白，即设计稿内容与外壳明暗相反的少见情形）上须 ≥ 3.0:1。不满足就提高不透明度，不降低这些数值。运行时普查按此口径计算。
- 浏览器不支持 `backdrop-filter` 时回退为不透明 `surface`，不得出现半透明却不模糊的脏底。
- `prefers-reduced-transparency: reduce` 时同样回退为不透明。
- 仍然禁止：彩色阴影、发光、渐变底。玻璃只用在浮层，画布底与画板内容不加模糊。

## Dark mode

- 三档切换：**跟随系统（默认）/ 浅色 / 深色**，控件在左下状态栏旁，选择记在本机，刷新后保持；首次渲染前就应用（不得闪一下白底）。
- 实现：根元素 `data-theme="light|dark"` 加 CSS 变量；`@astryxdesign/theme-neutral` 的 `mode` 同步切换；**业务样式只读变量，不得在样式表里写浅色字面量**。
- 画板（设计稿）内容不受外壳主题影响，保持其自身颜色；外壳在深色下，画板外围的画布底、画板标题、选中框、连线、标注钉、协作光标都随主题。
- 深色取值（语义同浅色，对比度要求同浅色：正文与元信息 ≥ 4.5:1，按玻璃口径计算）：

| token | 浅色 | 深色 |
| --- | --- | --- |
| `canvas` | #F6F6F7 | #0E0E10 |
| `surface` | #FFFFFF | #1A1A1D |
| `surface-sunken` / `surface-hover` | #F4F4F5 | #26262B |
| `text` | #18181B | #F4F4F5 |
| `text-secondary` | #52525B | #A8A8B3 |
| `text-tertiary` | #6B6B74 | #8E8E99 |
| `text-disabled` | #A1A1AA | #5C5C66 |
| `border` | #E4E4E7 | #2E2E34 |
| `border-strong` | #D4D4D8 | #44444C |
| `primary` / `on-primary` | #18181B / #FFFFFF | #F4F4F5 / #18181B |
| `review` | #009BFF | #3DB0FF |
| `inspect` | #9533EC | #B684FF |
| `success` / `warning` / `danger` | #388360 / #B7791F / #F24822 | #4FB285 / #D9A441 / #FF7050 |

深色值是起点；实测对比度不达标时允许工人调整，但必须把最终值与实测对比度写进结果文档，由负责人回写本表。协作者色板在深色下需重新验证"一眼分出"（沿用上方规则）。

## Shapes

圆角只有四档：`sm` 4（输入框、小标签）、`md` 8（按钮、列表行）、`lg` 12（面板、对话框）、`full`（胶囊、圆形按钮）。设备画板的圆角由设备外形决定，不在此列。

（**实测**：当前样式表里圆角写法有 12 种，含 `2rem`、`16px`、`14px 14px 14px 3px` 等，需归并。标注钉的非对称圆角来自原画板，原样保留，列入原样度登记。）

## Iconography

用户 2026-12-09 要求：图标用组件库自带的图标库，并接入 morphicons 让图标按需变形。

1. **唯一图标来源是 Lucide**：Astryx 的 `neutralTheme` 内置的图标注册表就是 Lucide，项目已装 `lucide-react`。所有界面图标统一经项目的 `ui/icons`（一个入口）取用：有语义名的用 Astryx 的 `<Icon name>`，其余取 Lucide 同名图标。**不得**在业务文件里零散 `import … from 'lucide-react'`，不得手写内联 `<svg>` 图标，不得混入第二套图标库（morphicons 本身不带图标，它的图标数据取自同一套 Lucide，见第 3 条）。
2. **规格统一**：工具胶囊 20px、列表行与字段内 16px、面板头 16–20px；描边 1.5px，`currentColor`，颜色只读文字 token；装饰性图标 `aria-hidden`，仅图标的按钮必带 `aria-label`。
3. **变形动画（morphicons）只用在"同一控件的两种状态"上**，不做装饰：折叠箭头（右↔下）、主题切换（太阳↔月亮）、固定图钉（固定↔取消）、抽屉菜单（菜单↔关闭）、眼睛（显示↔隐藏）、复制（复制→对勾，1.2s 后复原）。其余图标不动。
   - 通过项目封装 `MorphGlyph` 使用，只允许 `spring="snappy"`（或 `smooth`），**不用 `bouncy`**；`reducedMotion="user"`，系统开启"减少动态效果"时直接切换不做动画；总时长不超过 `base`（160ms）的 2 倍。
   - 触发方式只有"状态变了"，不做悬停循环、不做无限播放。
   - 变形用的图标数据必须与静态渲染的是同一图标（同名、同描边），静止帧与 `ui/icons` 渲染结果一致，普查不得因此出现尺寸或描边差异。
4. **场景导航图标**：类型与配置图标也取 Lucide。原画板图标字体里的 16 个字形（`scene-nav-icons.mjs`）改为映射到语义最近的 Lucide 图标（`navIcon` 的 `icon-xxx` 配置继续生效，映射表有单测，未登记的名字回落到该类型默认图标）；**原画板图标字体整体移除**（字体文件、`@font-face`、码点表全部删除，用户 2026-12-09 明确要求；原样度登记中的"图标字体"项作废，`PROVENANCE.md` 同步标注）。流程、页面、分组的默认图标要肉眼可辨。
5. 依赖：`morphicons`（MIT，约 10 KB gzip）与 `lucide`（ISC，只取图标数据）作为正式依赖，任务书里写明版本，并在结果里记录体积变化。

## Motion

- 悬停、颜色变化用 `fast`（120ms）；面板展开、气泡变形用 `base`（160ms，原画板的 160ms 保留）。
- 只做位移、透明度、尺寸变化；不做弹跳、不做循环动画（协作光标除外）。图标变形是"尺寸变化"的一种，按 Iconography 第 3 条限定使用。
- 必须尊重 `prefers-reduced-motion`。

## Voice & Content

- 中文，简短，动词开头的操作用语（"复制修改单"，不写"点击此处复制"）。
- 不用感叹号、不用 emoji、不用拟人口吻。
- 空状态写法：**现状 + 下一步**，下一步必须指向界面里真实存在的入口，不得指向不存在的东西，例如"还没有标注。按 C 后点击画板添加。"
- 时间用相对时间（"2 分钟前"），悬停显示绝对时间。数字带单位，百分比与数值用 tabular-nums。

## Components

外壳里的所有界面只能由下面几类**项目级原语**拼成，业务组件**不得**直接拿基础组件库（`@astryxdesign/core`）的零件加内联样式拼界面（**推测**：这是"纯原始组件拼凑"的主因，每处各自拼、各自调，没有统一出口）。

| 原语 | 说明 |
| --- | --- |
| `Panel` / `PanelHeader` | 浮动面板与单一标题栏，按内容定高 |
| `SectionHeader` | 分组头：小标题、计数、折叠，可吸顶 |
| `ListRow` | 固定四段结构、悬停显示行内操作、选中态、省略与提示 |
| `Field` | 带图标或单位的紧凑输入框，改动标记 |
| `Pill` / `EdgeLabel` | 中性小胶囊，用于连线标签与计数 |
| `ToolCapsule` / `ToolButton` | 分组竖排工具，激活态近黑实心 |
| `Segmented` | 分段切换（全部 / 未处理 / 已处理） |
| `EmptyState` | 一行现状加一句下一步 |

每个原语在 token 里有对应条目（见 `components`），样式只读 token，不写字面量。

## Do's and Don'ts

**要**
- 先定信息层级（我在哪、选了什么、能做什么、元信息），再摆元素。
- 用留白和对齐表达分组；所有边与间距落在 4 的倍数上。
- 一个界面里最多 3 档文字层级、1 个强调色（按模式只出现 `primary`、`review`、`inspect` 之一）。
- 每个新界面先在密集夹具里看一眼（`examples/` 下的密集示例），再看空与满两种状态。

**不要（"AI 味"禁用清单）**
- 渐变、发光、彩色大阴影；毛玻璃只在浮层按"Elevation & Depth"的参数使用，不得用在画布底、画板内容或不透明的行内元素上。
- 用 emoji 或装饰图标；在业务文件里直接引入图标库或手写 `<svg>`；给与状态无关的图标加动画。
- 为了"好看"给元素上蓝、紫、绿色；颜色没有含义就用中性色（连线沿用原画板紫色是明文例外）。
- 面板里写操作说明句；没有选中对象时仍显示空面板。
- 卡片套卡片、每个元素都带描边加阴影加圆角。
- 无内容时撑满高度的空白面板，或重复出现的标题。
- 满屏同等大小同等权重的文字，让所有信息一样重要。
- 同一概念多种写法：多种圆角、多种字号、多种图标描边。
- 为了版面整齐而删掉信息（例如把评审行的序号、作者、时间删掉）。
- 库默认外观原样露出（默认水印、默认图标尺寸、默认间距）。
- 在饱和色上放小号白字。

## 验收

验收标准与流程见 `@设计验收清单.md`。规范通过后，任何界面改动都必须附"运行时样式普查"结果与截图。
