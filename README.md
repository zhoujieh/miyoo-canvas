# MiYoo ux Canvas

通用设计展示画布，通过本机服务查看画板、添加评论和编辑画板属性。

## 怎么跑

需要 Node.js 22.13.0 或更新版本。在仓库根目录执行：

```sh
npm ci
npm run build
npm test
npm start
```

在浏览器中打开 [canvas.localhost:47631](http://canvas.localhost:47631/)，默认加载 `examples/schema-v0`。切换场景可查看静态图片或服务路径占位。

可用 `npm start -- --project <目录> --profile <本机配置目录>` 加载自己的描述文件。`--project` 指向包含 `canvas/` 的目录，本机覆盖层通过可选的 `--profile` 参数加载。把相对路径图片放在项目的 `canvas/assets/` 中。

- 按 `C` 后点击画板添加评论，按 `V` 打开属性编辑，按 `?` 查看快捷键。评论写入项目的 `canvas/annotations.json`，属性写入 `canvas/canvas.json`。
- 要试改示例，可以先把 `examples/schema-v0` 复制到临时目录，再用 `--project` 打开副本。
- `npm run test:e2e` 使用 Chrome 和临时示例副本测试评论、属性和快捷键。需要指定浏览器时，可设置 `MIYOO_CHROME` 为 Chrome 或 Chromium 的可执行文件路径。

解耦检查使用 `MIYOO_DECOUPLE_WORDLIST=/path/to/wordlist.txt npm run check:decoupled`，也可将词表放在被 Git 忽略的 `docs/local/decouple-words.txt` 后直接运行。词表每行一个词。
