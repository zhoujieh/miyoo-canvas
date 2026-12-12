# MiYoo ux Canvas

通用设计展示画布，通过本机服务查看画板、添加评论和编辑画板属性。

## 怎么跑

需要 Node.js 22.13.0 或更新版本。在仓库根目录执行：

```sh
npm ci
npm run build
npm test
npm run preview
```

在浏览器中打开 [miyoo.localhost:47632](http://miyoo.localhost:47632/)（开发预览，使用 `~/.miyoo-dev`，与 Orca 安装版独占的 `47631`、`~/.miyoo` 隔离；若直接启动安装版默认端口 `47631` 可改用 `npm start`），默认加载 `examples/schema-v0`。服务监听 `127.0.0.1`。切换场景可查看静态图片、直连页面和未配置的服务路径占位。

可用 `npm start -- --project <目录> --profile <本机配置目录>` 加载自己的描述文件。`--project` 指向包含 `canvas/` 的目录，本机覆盖层通过可选的 `--profile` 参数加载。把相对路径图片放在项目的 `canvas/assets/` 中。

在本机 `profile.json` 的 `services` 中登记回环来源后，使用 `source.service` 和 `source.path` 将页面接入画布。代理页面使用 `<服务>--<项目>.miyoo.localhost:<端口>`。选择画板可直接与页面交互，右键菜单可以返回、前进和刷新。直连或关闭桥时可从画板标题的右键菜单刷新，页面会重新打开配置的地址。变更允许嵌入的来源后需要刷新画布。外部重定向沿用上游地址，目标仍受画布的嵌入白名单约束。

代理默认只允许 `GET`、`HEAD`、`OPTIONS`。`writes.mode: "allow"` 仅放行同源写入。配置 `writes.allow` 后，还需匹配其中的方法和路径规则。`policy.liveBudget` 默认使用视口面积的 14% 并限制为 4 个实时页，选中的大画板可以单独使用超过面积预算的空间。

- 按 `V` 后可在已接入页面桥的画板内直接点选元素，未选元素时可修改画板属性。按 `Z` 返回预览，在「修改单」查看、复制或导出样式草稿。
- 按 `C` 后点击画板添加标注，按 `?` 查看快捷键。标注写入项目的 `canvas/annotations.json`，画板属性写入 `canvas/canvas.json`。
- 悬停或聚焦评注钉可预览摘要，点击聚合钉可放大。评论写到一半时按 `Esc` 可停泊，点击「…」可继续撰写。
- 每条回复可以选取最多 4 个附件。PNG/JPEG 支持粘贴，单张不超过 1 MiB 且宽高均不超过 1920px。MP4 单段不超过 25 MiB，存于本机的 `${MIYOO_HOME:-~/.miyoo}/review-media/<scope>/`。点击已发送附件可预览，删除最后一条视频引用时会清理对应文件。
- 要试改示例，可以先把 `examples/schema-v0` 复制到临时目录，再用 `--project` 打开副本。
- `npm run test:e2e` 使用 Chrome、临时示例副本和临时端口测试属性编辑、实时页面桥接、样式交接、评注钉和评论附件。需要指定浏览器时，可设置 `MIYOO_CHROME` 为 Chrome 或 Chromium 的可执行文件路径。

解耦检查使用 `MIYOO_DECOUPLE_WORDLIST=/path/to/wordlist.txt npm run check:decoupled`，也可将词表放在被 Git 忽略的 `docs/local/decouple-words.txt` 后直接运行。词表每行一个词。
