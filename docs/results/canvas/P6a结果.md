# P6a 连线回归原画板样式

## 任务

- **实测** 从包含最新设计规范的 `p5c-polish` 后继提交 `e471fe1` 开工，以 `p5a-shell` 为连线样式底版。

## 结果

- **实测** 恢复紫色三次贝塞尔曲线、白色端点、开口箭头和紫底白字标签。原版曲线、端点、箭头和标签几何逐行相同。描边、标签背景和焦点轮廓取 `--canvas-highlight`，线宽由画布设置的 `--canvas-highlight-width` 提供。
- **实测** 35% 缩放下标签默认隐藏，悬停连线或键盘焦点进入标签时显示。80% 和 160% 截图显示常态标签。沿用原版标签按钮的 `aria-label`、焦点样式和跳转行为，以及低于 12% 的仅绘曲线路径。
- **实测** 删除圆角折线路由及专属单测。普查改为验证贝塞尔路径、主题描边色、标签底色和字色，并按原连线规则检查标签字号、圆角、内边距和完全遮盖。其余组件的阈值原样保留，豁免清单无改动。

## 证据

**实测** `git diff p5a-shell --numstat -- packages/canvas/src/flow-links.jsx packages/canvas/src/flow-links.css` 的结果如下。

| 文件 | 新增 | 删除 | 差异 |
| --- | ---: | ---: | --- |
| `flow-links.jsx` | 4 | 2 | 概览档的标签可见标记和悬停命中路径 |
| `flow-links.css` | 9 | 0 | 追加概览档可见性和悬停命中规则 |

**实测** 从 `git show p5a-shell:<路径>` 读取登记区间，按最长公共子序列比对，JSX 为 50/54 行（92.59%），原版 CSS 样式块为 29/29 行（100%）。

| 命令或检查 | 结果 |
| --- | --- |
| `npm test` | **实测** 88 个测试通过 |
| `npm run test:e2e` | **实测** 最终复跑 6 套脚本全部通过，退出码 0 |
| `node packages/canvas/e2e/annotations.mjs` | **实测** 独立运行 3 次，全部通过 |
| `node packages/canvas/e2e/design-census.mjs --strict` | **实测** 26 个状态全部通过，退出码 0 |
| 密集夹具 S2 浏览器点击 | **实测** 点击标签按钮及箭头透明命中区均跳转并选中 `board-2` |
| `sips -g pixelWidth -g pixelHeight docs/results/p6a-shots/*.png` | **实测** 3 张均为 1440×900 |
| `git diff --check HEAD` | **实测** 通过 |

**实测** 密集夹具截图存于 [S1](p6a-shots/S1-1440x900.png)、[S2](p6a-shots/S2-1440x900.png)、[S3](p6a-shots/S3-1440x900.png)。

## 未解决问题

- **实测** 现有 `check-verbatim.mjs` 只接受单个来源目录，不能直接读取清单登记的 Git 分支；新增两条登记通过独立的 Git 区间对照核验。若运行整份清单，需将 `p5a-shell` 的两份源文件按登记路径和此前的来源文件一起提供给脚本。
- **实测** 两次全量复跑在 `style-handoff.mjs:486` 等待字号撤销时超时。起点提交单跑通过，最终版本单跑通过同一断言，但随后在 CDP 鼠标事件处超时。最后一次全量复跑退出 0，间歇超时原因尚未定位。
