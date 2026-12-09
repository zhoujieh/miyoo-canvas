# MiYoo ux Canvas

通用设计展示画布。当前可通过本机服务打开只读画板。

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

解耦检查使用 `MIYOO_DECOUPLE_WORDLIST=/path/to/wordlist.txt npm run check:decoupled`，也可将词表放在被 Git 忽略的 `docs/local/decouple-words.txt` 后直接运行。词表每行一个词。
