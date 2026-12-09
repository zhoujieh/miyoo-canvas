# S1d 站点形态与重页面隔离探针

在仓库根目录运行。Node.js 24 实测，无第三方依赖和构建步骤。

```sh
node probes/site/setup.mjs
```

在另一终端用 Orca 内置浏览器采样。

```sh
node probes/site/run.mjs base:inspect b:inspect a:inspect
node probes/site/run.mjs --fresh base b a
node probes/site/run.mjs --fresh c hide recover
node probes/site/run.mjs --fresh bc ac pixels
node probes/site/run.mjs --fresh base:burst c:burst bp::30,60
node probes/site/report.mjs
```

`run.mjs` 按 `$TMPDIR/miyoo-bench.lock` 协议排队，用 `tab show` 显示自己创建的页签，再运行页面的 `S1d.run()`。`--fresh` 每次试验开关一个独立页签，避免复用页签时测到持续约 1 秒一帧。每批最多持锁 14 分钟，等待锁最多 40 分钟。结束、报错或收到 SIGINT / SIGTERM 时会关闭本批页签并释放锁。服务前台运行，完成后 Ctrl-C 关闭。结果逐行写到 `$TMPDIR/miyoo-s1d/results.jsonl`。`report.mjs` 默认汇总跑完的批次，可传入 `run.mjs` 打印的批次 ID 选定原始记录。

若同站持续负载始终落入约 1 秒帧节律，可另跑 `node probes/site/run.mjs --fresh base:paced:30,60 b:paced:30,60`。这个补充对照每 600 ms 留约 200 ms 安静期，CPU 列表示工作阶段的名义值。全程交付负载会低于持续场景。

手动采样时先取同一把锁并写入 `owner=s1d`，在 Orca 中创建并显示目标页签。在该页签运行 `orca eval --page <id> --expression 'void window.S1d.run()'`。完成后关闭自己的页签并移除锁。URL 支持 `mode`、`cpu=0,10,30,60`、`repeats=3`、`threshold=200`、`budget=0.14` 和 `burst=1`。用 `inspect=1` 跑 Cookie 和文档访问检查。

| 模式 | 画布 | 项目 | 策略 |
|---|---|---|---|
| `base` | `canvas.localhost:47740` | `app.canvas.localhost:47741` | 同站，无 OAC 头 |
| `a` | 同上 | `127.0.0.1:47742` | 跨站，代理改写响应 Cookie |
| `b` | `canvas.localhost:47743` | `app.canvas.localhost:47744` | 同站，两端显式 OAC |
| `bp` | `canvas.localhost:47740` | `app.canvas.localhost:47744` | 同站，仅项目显式 OAC |
| `c` / `hide` | 同基线 | 同基线 | 长任务超阈值时卸载 / CSS 隐藏 |
| `bc` / `ac` | 同 b / a | 同 b / a | 隔离加长任务卸载 |
| `pixels` | 同基线 | 同基线 | 按距视口中心排序，先按可见实时像素准入，再监测长任务 |
| `recover` | 同基线 | 同基线 | 60% 卸载后翻回一页试探，重负载结束后逐页恢复 |

使用 S1 纯 Canvas2D 画布和 S1b 的同屏平移做法。预生成 300 块板的缩略图并按视口裁剪绘制，挑选相邻 2×2 块板。普通负载每页 100 ms 周期，忙等 0、10、30、60 ms，四页用短相位偏移启动。`burst` 使用 300 ms 周期，30% 对照每次忙等 90 ms。CPU 一列为单页名义占比。同进程四页总需求可超过一核，可用 JSON 中的 `children.*.busyMs` / `runs` 核对交付负载。

逐轮统计约 3.5 秒的画布 rAF 帧间隔和画布可观察的 longtask 数。窗口隐藏、尺寸改动、无帧或连续出现 900–1150 ms 间隔或此类间隔占整个采样跨度 55% 以上时重测。其余孤立的约 1 秒间隔在至少有 8 个间隔时保留并标注，其余高 P50 也保留。加载前、加载后、运行中和测末用 `ps` 统计整台机器的 Orca renderer，绝对数包括其他 Orca 标签和界面。新 PID 与进程 CPU 是隔离旁证。画布、隐式 OAC 的 `window.originAgentCluster` 和显式 OAC 的进程效果分别用记录验证。

降级桥只采集本页归因（`self`）的 ≥50 ms 长任务，以完成时间为基准计算最近 1 秒的重叠总时长。默认到 200 ms 便发一次通知。画布验证消息来源后移除 iframe，露出原有缩略图，或以 `display:none` 做保留运行上下文的对照。恢复指标要求连续 30 个帧间隔中 P95 ≤33.5 ms 且每帧 ≤50 ms，同时记录 P95 ≤25 ms 的更严格口径。恢复测试使用 1.2 秒冷却并只回迁一页试探，负载仍重就撤回。夹具在负载开始后 4 秒停止工作，随后模拟手动重试并逐页恢复。可见实时像素按 CSS 像素的视口交集算，默认上限为视口面积的 0.14 倍。较近的页面优先，长任务阈值限制准入后的页面重量。

Cookie 夹具用独立路径和随机标记识别当前用例，结果只包含本轮 Cookie 名称。跨站对照分别使用原始响应、仅代理改写，以及代理改写加项目脚本显式声明属性。请求的 `Sec-Fetch-Site` 由浏览器生成。HTTP loopback 用于本地测试，线上部署的安全 Cookie 需 HTTPS。
