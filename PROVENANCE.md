# 来源登记

来源为原画板 app 目录，无 Git 提交号。路径相对于该目录，SHA-256 以开工时的原文件为准。登记范围为 app 的源码、素材及运行时配置，构建产物、安装依赖和版本控制元数据除外。

| 来源相对路径 | SHA-256 | 处理 | 仓库落地路径 | 说明 | 拷贝或核对日期 |
| --- | --- | --- | --- | --- | --- |
| `.gitignore` | 790e3169bc19b046fe55ba1da6d13b976c28363c8c00462a2195fe5faf260910 | 未拷 | — | 服务、配置与依赖按本仓结构建立 | 2026-12-09 |
| `app-root.cjs` | dd1803d3279f748fabace24717343644012179607b5c0d2c0e84f09021c8a5b3 | 未拷 | — | 原运行时启动或文件持久化相关 | 2026-12-09 |
| `app-root.test.cjs` | ac67f361bb9eefc4c483c33d5908ce0e438245248f72df0a24bfbbb2f2270bb3 | 未拷 | — | 旧运行时测试或数据约定 | 2026-12-09 |
| `assets/host-followed.png` | b4b2672f41e62cb2d48256d783ec59f1c65517d6adabaa907f149abd206098e3 | 未拷 | — | 原宿主业务素材 | 2026-12-09 |
| `assets/host-home.png` | 4edd5c084d9864aa08bb3e887d1db7a165f7a2225be46736f11190ecaceb705f | 未拷 | — | 原宿主业务素材 | 2026-12-09 |
| `assets/host-messages.png` | 5de75f5b3efbbe8b517664bba210ec03715647f546525ed20e6f11bb4cac754b | 未拷 | — | 原宿主业务素材 | 2026-12-09 |
| `assets/host-platform.png` | 2276d2ea757793d989252d23f729e1dca656a05edba28b60b9e9dc09b820b4d8 | 未拷 | — | 原宿主业务素材 | 2026-12-09 |
| `assets/host-user_active.png` | 4caa3697d26798dda3c98d13e2d635bf365903407ebfebe6e19818682a90eb57 | 未拷 | — | 原宿主业务素材 | 2026-12-09 |
| `assets/preview-profile-status.js` | fe1862031c8a2457819df5b9682e7a2b53e57da2eb191c9f677752962ca0ae29 | 改造 | `packages/server/src/bridge/container.js` | 迁入通用部分，业务专属块已删 | 2026-12-09 |
| `assets/preview-recording-pcm.js` | efe906aef1d9184ff6e3bb3df135bb1b44df33c3fa7da896b7a63e1358eaa246 | 未拷 | — | 评审、标注编辑、录制或回放相关 | 2026-12-09 |
| `assets/preview-review-bridge.js` | 2fc27be0a1c28f2a264d24cd59e7e2c5269e681c7e0eceda11a70fb1d3182a62 | 未拷 | — | 评审、标注编辑、录制或回放相关 | 2026-12-09 |
| 原场景导航图标字体 | 9d4c4a16f1a838f976aa8f9ee918526041c47c04bac2509ab152252ae030ca1c | 已移除 | — | 按 P7 图标来源约定统一使用 Lucide | 2026-12-09 |
| `assets/status-battery.svg` | 0da3b8bf8b663cda2c9e54609d5411bf2770713073f47a99f571c966aa3ba123 | 原样 | `packages/canvas/assets/status-battery.svg` | 通用状态栏电量图标 | 2026-12-09 |
| `assets/status-cellular.svg` | 455f49b6637ce021631ec0721c95cb0331f20e14a5a4a33f90bd6562f30578c6 | 原样 | `packages/canvas/assets/status-cellular.svg` | 通用状态栏信号图标 | 2026-12-09 |
| `assets/status-wifi.svg` | 0fd8884467ef29724e5a2def8f7c5db29fd06d9fc24b830f7919eaf86193cfc3 | 原样 | `packages/canvas/assets/status-wifi.svg` | 通用状态栏无线网络图标 | 2026-12-09 |
| `build.mjs` | b5654e34963bb3c57ba86edec7255f936dda30764da392d0d695540043613535 | 改造 | `packages/canvas/build.mjs` | 使用 esbuild 打包入口和字体、图标并复制静态入口 | 2026-12-09 |
| `config.mjs` | 2f189a91578103a835c83ea4085867af4f7ef5cc833bd4be2375acfc8456333a | 未拷 | — | 服务、配置与依赖按本仓结构建立 | 2026-12-09 |
| `config.test.mjs` | 5458903dc6f879c4ef7b5766cd54502a51a9c2ac8490cd44f076bc1a76852446 | 未拷 | — | 旧运行时测试或数据约定 | 2026-12-09 |
| `independent-share/README.md` | 994c8bcc745dfc5ead7906dc7654d85971ca6eff36005e82bd0aa90098357a23 | 未拷 | — | 共享或独立分享模块 | 2026-12-09 |
| `independent-share/fixture-ui.jsx` | 05fdfdfabd4b2c6be7b5f7631f99c1ecdb566d4536fdbf976d99898ca21753ac | 未拷 | — | 共享或独立分享模块 | 2026-12-09 |
| `independent-share/fixture.mjs` | b868c696f21e36291b10a0a2775d4ccc509ec97d640b5e9f61f6989d702fb4cf | 未拷 | — | 共享或独立分享模块 | 2026-12-09 |
| `independent-share/fixture.test.mjs` | c93315a77168d4267812d899ad7d48cfee9f235e3cf40582fd7c9621ab2cd44d | 未拷 | — | 旧运行时测试或数据约定 | 2026-12-09 |
| `independent-share/mode.test.mjs` | 727773ce48cfe651601a53a2041128ccc4d11d552647b9d069097a5a9748c500 | 未拷 | — | 旧运行时测试或数据约定 | 2026-12-09 |
| `independent-share/official-session.mjs` | a50be0043483058caa20af2b66ff0c7de63d57b8e1bcd00f887b7cf93c0ed02c | 未拷 | — | 共享或独立分享模块 | 2026-12-09 |
| `independent-share/official-session.test.mjs` | a0342b09d65e22920b022d3ce93ab25dbf49956319bd4694675e736ee9bd577a | 未拷 | — | 旧运行时测试或数据约定 | 2026-12-09 |
| `independent-share/service.mjs` | 91787ff1475f2d88124ca397c4fd1fa776d55e6720c818eaceb73a9408f19a89 | 未拷 | — | 共享或独立分享模块 | 2026-12-09 |
| `independent-share/service.test.mjs` | 9290168bad4c5199874bc7f93c685d70e5279e2cd2b0e51b29966ab34e1a689f | 未拷 | — | 旧运行时测试或数据约定 | 2026-12-09 |
| `independent-share/share-result.test.mjs` | 1808b5d7d9aa4de135f7946b2f3738cdb5e085fc346397cbe0bd66068ae0ea9e | 未拷 | — | 旧运行时测试或数据约定 | 2026-12-09 |
| `index.html` | 0d8fca2ae11334bf80e9730e0d029e8b1c12031587a107e808f7d4bf6025465f | 改造 | `packages/canvas/index.html` | 保留单页入口，改静态资源路由和标题 | 2026-12-09 |
| `opaque-config.test.mjs` | 5f7e0863e2eecf44714ce1774159c47bdb642b9604ed363a40745c0bb64ecd0f | 未拷 | — | 旧运行时测试或数据约定 | 2026-12-09 |
| `opaque-entry.mjs` | b9678fc076f29def03735e5578bbf77dc1a60ff9f58afc1bbde53770560d15a3 | 未拷 | — | 原登录、宿主或嵌入页相关逻辑 | 2026-12-09 |
| `opaque-entry.test.mjs` | 640aad9ec3a9035e174a8e7505620fb96d0da26a851f16de198654fd7b887873 | 未拷 | — | 旧运行时测试或数据约定 | 2026-12-09 |
| `open-system-browser.cjs` | 83bfad5259a5d20db85b32590163e03c7b1abedc301de6ade3241bbf6d9fd252 | 未拷 | — | 原运行时启动或文件持久化相关 | 2026-12-09 |
| `open-system-browser.test.cjs` | 1f6a5529b43fff8de18a1d67629556b8f99b4f8cccf53521a2f5ddd140988baa | 未拷 | — | 旧运行时测试或数据约定 | 2026-12-09 |
| `orca-style-repair.mjs` | 8d8ee02186577c8a3602b08ab6cfb8efa42ac1dc3c62d93bc35538589540df04 | 未拷 | — | 样式编辑、样式检查或交接相关 | 2026-12-09 |
| `orca-style-repair.test.mjs` | 2741146b061631da79f746e3929d376a4f40167025e0205507f3b50152a8555c | 未拷 | — | 旧运行时测试或数据约定 | 2026-12-09 |
| `package-lock.json` | 375ed11befdd283e4eff29988e462eab0ff5282d3e38fd18f4ec75acb2347bb1 | 未拷 | — | 服务、配置与依赖按本仓结构建立 | 2026-12-09 |
| `package.json` | d6e16cb1514a3b464d300b8bc58945b2e30d5e9790bd4b3e3af23af48c8482db | 未拷 | — | 服务、配置与依赖按本仓结构建立 | 2026-12-09 |
| `preview-target.cjs` | 7443917bde2b604e789844858c96ac5a83661a0e7f65b3d17fcd4f0185d8f96e | 未拷 | — | 评审、标注编辑、录制或回放相关 | 2026-12-09 |
| `runtime-version.cjs` | 424a39ccda955cdb1c359352090310187c661d9ab9b72c35bbd86d3f9a7d49dc | 未拷 | — | 原运行时启动或文件持久化相关 | 2026-12-09 |
| `runtime-version.test.cjs` | 9bc5bfd6ff7edf16c5b00862abd053aa96e69cb64f66c1e8d2aad0b3a24fbc71 | 未拷 | — | 旧运行时测试或数据约定 | 2026-12-09 |
| `scene-order-file.mjs` | 8b53d293f29296abb0e49fbdc19e0b825865d56d547e31014123dee38d2eea94 | 未拷 | — | 原运行时启动或文件持久化相关 | 2026-12-09 |
| `scene-order-file.test.mjs` | 5b6cf2795054ef0f4e943b3a815f283f89e35179d62cbcd196513d0dbc6e126a | 未拷 | — | 旧运行时测试或数据约定 | 2026-12-09 |
| `server-assets.test.mjs` | 40b932c66412ad6064b77a451e282db8ea080f11bd982f18a9b921e611cc0cbe | 未拷 | — | 旧运行时测试或数据约定 | 2026-12-09 |
| `server.mjs` | 6430c7e0b222beb0db6925c2e260d5a364865b3c74b8c1fed3a3cbd709c5d170 | 未拷 | — | 服务、配置与依赖按本仓结构建立 | 2026-12-09 |
| `share/README.md` | 34843fa9ff7ed949f522a8e23ae158b9ecbe5124e5317d69855321b5fe74d763 | 未拷 | — | 共享或独立分享模块 | 2026-12-09 |
| `share/adapter.mjs` | db1d4b9cdf873025f161e12c03fcc03df033812256860e1f35927447ad7eda50 | 未拷 | — | 共享或独立分享模块 | 2026-12-09 |
| `share/adapter.test.mjs` | f18d384d223d2169e9ca2479f276169485ebb9e632775b1a455a520d79767101 | 未拷 | — | 旧运行时测试或数据约定 | 2026-12-09 |
| `share/fixture-ui.jsx` | 0cbc03cfe2ebc6f9a2dd151dd2a77d05e8a2211729cdf60709753abe4f5e56d3 | 未拷 | — | 共享或独立分享模块 | 2026-12-09 |
| `share/integration.test.mjs` | b1578b350af19c42a805820609b2b2d1af77b0199a5ffd9beb3054cc6e397bca | 未拷 | — | 旧运行时测试或数据约定 | 2026-12-09 |
| `share/server-integration.test.mjs` | 83a2d59377f0c1f6e38c6f9721dc730656cf78eed8418078be163a50b1b99dda | 未拷 | — | 旧运行时测试或数据约定 | 2026-12-09 |
| `share/share-menu.css` | a3b86e20c2c07641c57c1a0951614c8626786b87403d4f8ec51d143117399301 | 未拷 | — | 共享或独立分享模块 | 2026-12-09 |
| `share/share-menu.jsx` | 487cf16bed1f6f75fd5ed9142852bbdf06dccab7235f37f077fcb050d2e78df4 | 未拷 | — | 共享或独立分享模块 | 2026-12-09 |
| `share/share-result.mjs` | 32c58d08ab1038dc61aae7e0a52b15069148e2541b3bb1b28363c2fb816cbe87 | 未拷 | — | 共享或独立分享模块 | 2026-12-09 |
| `share/startup.mjs` | 3098f6c9ba76e0efb37e02015b9a538b8918b9ab9436a00fa00527d5f62c3058 | 未拷 | — | 共享或独立分享模块 | 2026-12-09 |
| `src/annotation-input.jsx` | a31c324b1703b4d53fe494bbdb82d9c9f5f1d271ad387a5dbbdc0670c49f832f | 改造 | `packages/canvas/src/review/annotation-input.jsx` | 沿用 Astryx 文本域与随内容调整高度，移除旧弹层尺寸耦合 | 2026-12-09 |
| `src/annotation-time.mjs` | 04b39e1bf7e20e69281119430d27d49481261bb3c6ad70add5b27abfdc840aa6 | 改造 | `packages/canvas/src/review/annotation-time.mjs` | 沿用评论时间格式，移除旧序号元数据 | 2026-12-09 |
| `src/auth-gate-view.jsx` | fe783ac764c006c5c16e39f479ff54199183f1e176c619d1440529446ea92973 | 未拷 | — | 原登录、宿主或嵌入页相关逻辑 | 2026-12-09 |
| `src/board-context.jsx` | b27dc495936e6cbd0b4f9e0a39f0fa3a198a44c60cb20c4291a44345f6122f79 | 改造 | `packages/canvas/src/board/board-context.jsx` | 保留三类对象菜单和键盘触发，恢复占位板的禁用导航项 | 2026-12-09 |
| `src/camera-session.mjs` | e3c9c48b902061338b1dc7fe1471c0da20133b21aecf235fe0f0494f710f8b54 | 改造 | `packages/canvas/src/canvas/camera-session.mjs` | 换本机存储前缀，保留按场景相机及最近场景 | 2026-12-09 |
| `src/camera-session.test.mjs` | eeb2ba862ab01d8e35d54adcd6e8f1d1522c7377e23d80c42642e91465c9a382 | 未拷 | — | 旧运行时测试或数据约定 | 2026-12-09 |
| `src/canvas-guides.jsx` | c1a7a55d1dcea75b7f0c749fbdaf0009a0a65bab2b3f2dcdc0c10be10909f9f0 | 改造 | `packages/canvas/src/canvas/canvas-guides.jsx` | 接入适配层映射后的屏幕相机，保留参考线操作 | 2026-12-09 |
| `src/canvas-guides.mjs` | a3d1b9101959420582e62cc0b18c342263fe2c65e06576e6e5c8eeeb7bbe74cb | 改造 | `packages/canvas/src/canvas/canvas-guides.mjs` | 换本机存储前缀，保留选中板内容的原生菜单分支 | 2026-12-09 |
| `src/canvas-guides.test.mjs` | 66bf89a28c960fb7dc11040042b82a886de7c8c699a913b5f27ad0f5a4331148 | 未拷 | — | 旧运行时测试或数据约定 | 2026-12-09 |
| `src/canvas-inspector-controls.jsx` | 749a57f598a0331e2bd8b4a49d192b242710138256e1c879b10bc014c06add46 | 改造 | `packages/canvas/src/inspector/canvas-inspector-controls.jsx` | 沿用 Astryx 字段、数值步进及 HSV 选色交互，接入页面桥样式草稿 | 2026-12-09 |
| `src/canvas-recording.jsx` | 3b0cb575346f9c8ee10280afe832ea2e808ca893f580f46ba9a4e2d6c77a2226 | 未拷 | — | 评审、标注编辑、录制或回放相关 | 2026-12-09 |
| `src/canvas-review.jsx` | 3c4ea4449093233bfd0b5f216b9a5a03429f3a702aac548c61fab9c46822fb8a | 改造 | `packages/canvas/src/review/canvas-review.jsx` | 沿用标注草稿单框、停泊和列表结构，锚点接入真实滚动坐标 | 2026-12-09 |
| `src/canvas-toolbar.jsx` | cae653f162f526c45465ec7a64c02d25bff1a13ad7e25657c51db6383515cbea | 改造 | `packages/canvas/src/canvas/canvas-toolbar.jsx` | 恢复原工具顺序、竖分隔和窄屏标注菜单，接入本仓缩放及模式切换 | 2026-12-09 |
| `src/canvas-zoom-input.mjs` | 629b444148db34f7ec018cb5548563c1bdf0d09edf3cf3e2bdc05731e486aaa4 | 改造 | `packages/canvas/src/canvas/canvas-zoom-input.mjs` | 修饰键滚轮和触控捏合输入，补齐 @ts-check 与 JSDoc 类型标注 | 2026-12-28 |
| `src/canvas-zoom-input.test.mjs` | fed97deab3a323cf71d7ea88cd27896d36bd56b22da47d6477d62011a008b523 | 未拷 | — | 旧运行时测试或数据约定 | 2026-12-09 |
| `src/canvas.jsx` | 84dde9fbf2936479484d7524fb0b916ea64e77c93e8ecda4d2f1a2608b84f371 | 改造 | `packages/canvas/src/canvas/canvas.jsx` | 保留相机阈值、缩放、适应视图及标题比例，接入 React Flow 适配层 | 2026-12-09 |
| `src/color-token-usage.mjs` | e679ad6f58e6d5adf21bc525a7f653718a8be956dd8ccd05fae5ed246325f929 | 未拷 | — | 样式编辑、样式检查或交接相关 | 2026-12-09 |
| `src/device-frame.jsx` | cf9084d7158d04fd54188da6b98707fd421058a7ac3e9aab29e6d18f809596c8 | 重写 | `packages/canvas/src/board/device-frame.jsx` | 只实现通用设备外壳、状态栏、安全区、静态图片和占位 | 2026-12-09 |
| `src/devices.mjs` | 15e2d9ec7345f20f060588987063cd4140277e0e141be419e5809bc789f3b2f5 | 改造 | `packages/canvas/src/board/devices.mjs` | 使用 schema 设备尺寸和通用安全区，保留旧圆角比例 | 2026-12-09 |
| `src/devices.test.mjs` | 26f085c6a3513f16c2e28dda04498d8c30c7612dfd3870b0ad631f415510d198 | 未拷 | — | 旧运行时测试或数据约定 | 2026-12-09 |
| `src/feedback-freeze.test.cjs` | 80cb5449441016bec451df708bd6516a61d7fee8e7d76c6ac51c6fc4e18b1bb5 | 未拷 | — | 旧运行时测试或数据约定 | 2026-12-09 |
| `src/flow-links.css` | 05027f8a1c93035043137f724e6a12f18099cc3b9684964d73d0d6bacc64c4e2 | 改造 | `packages/canvas/src/flow/flow-links.css` | 保留紫色描边、标签样式和键盘焦点环，按缩放换算命中区及焦点环 | 2026-12-09 |
| `src/flow-links.jsx` | 5d626c0b67f78f2af0c66f07c4b4c09ec8dce72f2350fbf1a7b4a180b18ccc56 | 改造 | `packages/canvas/src/flow/flow-links.jsx` | 将旧曲线、端点、箭头和标签移植到 React Flow 自定义边，缩放低于 12% 仅保留曲线 | 2026-12-09 |
| `src/frame-styles.jsx` | a51fb014213e186e9d394a5dbb9cfd32baa58bb63f8374347cac6abb8b1417cc | 未拷 | — | 原登录、宿主或嵌入页相关逻辑 | 2026-12-09 |
| `src/inspector-panel.jsx` | 68dab676c820850452d77640ef0bf21fa7a19b5f1f988f2e935156cc8fb9ecdf | 改造 | `packages/canvas/src/inspector/inspector-panel.jsx` | 检查器通用容器，前序已接入 ui/ 原语与面板壳并按分域调整导入路径 | 2026-12-09 |
| `src/ios-navigation.test.cjs` | 136c5ad0f3f64ccecc5527dbed2115f63fd945fe9453c83394068daba6965c33 | 未拷 | — | 旧运行时测试或数据约定 | 2026-12-09 |
| `src/ios-page-stack.jsx` | 644ef14e0c7ca131476e4eec5c19e2266099340c9d29e1ce1c0d5ee20bc926e6 | 未拷 | — | 原登录、宿主或嵌入页相关逻辑 | 2026-12-09 |
| `src/opaque-frame-link.mjs` | 964f9a0667d26dc0faa5e57725490cc2442b874a61016e209684b9e2671d4ceb | 未拷 | — | 原登录、宿主或嵌入页相关逻辑 | 2026-12-09 |
| `src/opaque-frame-link.test.mjs` | 4a7b04556e0f0a02754c22447f137ebb4496a6d3827978f3a3d2f4e575ba44df | 未拷 | — | 旧运行时测试或数据约定 | 2026-12-09 |
| `src/opening-page.test.cjs` | de7ed8305558c1b365794e0962f4e7ba6e6caa68b77a39ab79bc11167923f105 | 未拷 | — | 旧运行时测试或数据约定 | 2026-12-09 |
| `src/preview-dialog.jsx` | af26d9a32b19ba1aa25f53d62cee03a68ed0ab8700655e668ac67032452148bd | 已移除 | — | 无生产引用死代码，已于 Wave 1C 清理 | 2026-12-28 |
| `src/preview-recording-local.js` | ec426cd8e9e862a887df97458d9d7a0131166fc49c9402b8bcb6c383cdee750a | 未拷 | — | 评审、标注编辑、录制或回放相关 | 2026-12-09 |
| `src/profile-obstruction.mjs` | b47d3eac8cc8826e790d4ac52fc0b3808fa4ffeb619423965beaba6d4a5edcae | 未拷 | — | 原登录、宿主或嵌入页相关逻辑 | 2026-12-09 |
| `src/profile-obstruction.test.mjs` | 103e8f4530b26e865ef7bef0cc947d6cbc5d2f04a407bac68d3da07740705300 | 未拷 | — | 旧运行时测试或数据约定 | 2026-12-09 |
| `src/remote-reveal.mjs` | a3d516f0f35d065afecdc8aa3a61e605a037e72c4ae2359b54af0c89b4983740 | 未拷 | — | 原登录、宿主或嵌入页相关逻辑 | 2026-12-09 |
| `src/remote-reveal.test.mjs` | f01cfb24e021911691a38aef0d0854f963d4df19f336ece3838a1364199dcad4 | 未拷 | — | 旧运行时测试或数据约定 | 2026-12-09 |
| `src/replay-controls.jsx` | 2dca194f5a56378a12d4474d63d34f4da0caadbd946738ccaa6ae2060fef9233 | 未拷 | — | 评审、标注编辑、录制或回放相关 | 2026-12-09 |
| `src/replay-url.mjs` | 7a5ca01527bc2c0fc3d4de2047c32e1d8affda26b210f5c0bc7df416840cafbf | 未拷 | — | 评审、标注编辑、录制或回放相关 | 2026-12-09 |
| `src/replay-url.test.mjs` | e016eeb103aaffc8c89c5f821696c5dd868091339abb32d2c586fcee480df8d4 | 未拷 | — | 旧运行时测试或数据约定 | 2026-12-09 |
| `src/request-json.mjs` | e98e3be77090b5d83dcb1178b0e2c4bd1510cbe4d350a1ceeb0159dec2b65f28 | 未拷 | — | 原运行时辅助功能，本期入口未使用 | 2026-12-09 |
| `src/review-storage/preview-review-store.mjs` | 8bb0269f58761e128ea8f8805aa024733057255b1de2fb9508d214abcd69e925 | 未拷 | — | 评审、标注编辑、录制或回放相关 | 2026-12-09 |
| `src/review-storage/review-data.mjs` | 4dfb9095fa610ae19d7ec3ccece486960496406c5da5e8bb6e4950ca6eb67495 | 未拷 | — | 评审、标注编辑、录制或回放相关 | 2026-12-09 |
| `src/review-storage/review-images.mjs` | d430019ed1d6329d9e165708c7cce76f9830fed62bc4db58346672a9bcf7144d | 未拷 | — | 评审、标注编辑、录制或回放相关 | 2026-12-09 |
| `src/review-storage/review-recordings.mjs` | 0a533ed6bb4901b614be7f8030719683b905a393d367035ff587d88afbaea525 | 未拷 | — | 评审、标注编辑、录制或回放相关 | 2026-12-09 |
| `src/review-storage/review-recordings.test.mjs` | bd11c9e5a805a60f841432aff3253ab38f181d3e4404de89424085afd55b7ce8 | 未拷 | — | 旧运行时测试或数据约定 | 2026-12-09 |
| `src/review-storage/review-videos.mjs` | 05bda8d63b7a0e46b43d261d7881727f5950b5cd8311ca024da9727dba77c74b | 未拷 | — | 评审、标注编辑、录制或回放相关 | 2026-12-09 |
| `src/review-tools.css` | 4e70b40217dea5b1216cf9d658a8dcd73bf273d5217cb3b345f8e07656fbf614 | 改造 | `packages/canvas/src/workspace.css` | 恢复检查器动效、水滴钉原地展开、悬浮卡和内嵌发送框，合入工作区样式 | 2026-12-09 |
| `src/review-tools.jsx` | e0184c3b0f43d449690326519292fd5777f370989e59a5e9e5aaec2d804e10bf | 改造 | `packages/canvas/src/review/review-tools.jsx` | 提取按键分发和键位一览，水滴钉、详情与附件界面用于画布标注 | 2026-12-09 |
| `src/safe-area-policy.mjs` | aad54e6f45320e52c06ac6246b49fbfc59be5b58b2226546ca4fe2e60c834f6f | 未拷 | — | 原登录、宿主或嵌入页相关逻辑 | 2026-12-09 |
| `src/safe-area-policy.test.mjs` | 3d2e27b402ae3ea9b32e11d87ea30cb285e6f9b5ee53134e4546941072f9d20d | 未拷 | — | 旧运行时测试或数据约定 | 2026-12-09 |
| `src/safe-viewport.mjs` | be255b1c8e598120b2df2d8b055b398aaaa1e5e627a63ec2995e45bde9fcdbd1 | 未拷 | — | 原登录、宿主或嵌入页相关逻辑 | 2026-12-09 |
| `src/safe-viewport.test.mjs` | 7a63bb8f06de6760c8cbe2f6731264d7ed6292b5131399e8f74f6dc58de4f217 | 未拷 | — | 旧运行时测试或数据约定 | 2026-12-09 |
| `src/scene-nav-icons.mjs` | 7358e53557bb781937c6f6c26ced7aa255ad8b5135262d5fff8f709856cc3491 | 改造 | `packages/canvas/src/workspace/scene-nav-icons.mjs` | 改造为 Lucide 映射，保留 16 个配置名称和类型回退语义，移除图标字体码点 | 2026-12-09 |
| `src/scene-nav.jsx` | 085967cb77d483bfad0b9a93aecb43f2cc90480b5fd248957822085bb5df4b66 | 改造 | `packages/canvas/src/workspace/scene-nav.jsx` | 保留 Astryx、拖拽与键盘排序，导航分区按 schema 映射 | 2026-12-09 |
| `src/scene-order.mjs` | fbe856aac5bb5f62c0c0f54c63f69859a795a433ba11cde9a26954fcb39fc4bd | 改造 | `packages/canvas/src/workspace/scene-order.mjs` | 浏览器本地排序，移除文件同步逻辑和存储前缀 | 2026-12-09 |
| `src/scene-order.test.mjs` | 1233198c3b6de720533e83f54d20124a94897d738530bc3786f84603581d06df | 未拷 | — | 旧运行时测试或数据约定 | 2026-12-09 |
| `src/shared-preview.mjs` | d0a062a28121bf150a183e9405a0bb081dd05c2e3f260ea2d0cd2ee3c0dd5c57 | 未拷 | — | 评审、标注编辑、录制或回放相关 | 2026-12-09 |
| `src/shared-recording.mjs` | 25729cc3d791435553f34a4cf10151656b0f21c0add1d7c07351a8863d0b1e03 | 未拷 | — | 评审、标注编辑、录制或回放相关 | 2026-12-09 |
| `src/shortcut-tooltip.jsx` | e3a546824402a61c8fe21a4673eab62c278e2a71eed47a07bffc945786d40f8b | 改造 | `packages/canvas/src/workspace/shortcut-tooltip.jsx` | 快捷键提示，前序已接入 ui/ 控件与键位提示并按分域调整导入路径 | 2026-12-09 |
| `src/state-replay.test.cjs` | f113b988d9c2d63d995abd7e57492a195bc8c4046264bcb1d51446f9b7e6cfda | 未拷 | — | 旧运行时测试或数据约定 | 2026-12-09 |
| `src/status-tone.mjs` | ab8a3fe6e532023f21d55eb1df35f2145e902490a778445fe383d07d0e66f567 | 未拷 | — | 原登录、宿主或嵌入页相关逻辑 | 2026-12-09 |
| `src/status-tone.test.mjs` | 7086db253fc82d70d2f958549b7cc20ffce1ae840f6e67334d9082e99561c682 | 未拷 | — | 旧运行时测试或数据约定 | 2026-12-09 |
| `src/style-draft.mjs` | db31995e6373ada682fbd37a311a09e670501211baa3dc0862c2d85bc26923c6 | 改造 | `packages/canvas/src/inspector/style-handoff-model.mjs` | 沿用同组编辑合并撤销的规则，适配页面桥草稿与重做 | 2026-12-09 |
| `src/style-handoff-data.mjs` | 308296e154431f0597dbcec0d0c1ee714cf4d7af415f2d73d44e68eab799ae48 | 未拷 | — | 样式编辑、样式检查或交接相关 | 2026-12-09 |
| `src/style-handoff-data.test.mjs` | 0d4c80f42d428082e8a1e480d99babbfe27c3ac9002e07f25d37979b9e5dafff | 未拷 | — | 旧运行时测试或数据约定 | 2026-12-09 |
| `src/style-handoff.jsx` | dec89c62211aabb04c18bf729ad30f756a18bea2bfd5ed67a739d63f0d821fdd | 未拷 | — | 样式编辑、样式检查或交接相关 | 2026-12-09 |
| `src/style-inspector.jsx` | 6a739c21f8d1a4ad5ac87a13d10ed44b7bfc56b30ad6510a08113327cbe6cac3 | 改造 | `packages/canvas/src/inspector/style-inspector.jsx` | 恢复元素标题、顶栏与六组自适应控件，接入页面桥与本仓草稿 | 2026-12-09 |
| `src/token-picker.jsx` | 13347218c8d50b28d1147cad85a508dab7311b102647c320d9fbe06229835291 | 改造 | `packages/canvas/src/inspector/token-picker.jsx` | 迁移 Token 浮层、搜索及键盘操作，按通用 CSS 变量语义重写分组 | 2026-12-09 |
| `src/workspace-header.jsx` | 25992b18e0842a0b9b39a85d8f758d91ab9320e0452e25c67bc24a5a03aaa4d0 | 已移除 | — | 重构为单轨三栏+底部通栏布局壳（#244），原悬浮顶栏与旧场景壳移除 | 2026-12-27 |
| `src/workspace.css` | a0246b06430b4d47cd1b3ac8ec0c0c8c25cc972c8eae24020a68d8bab1452bf1 | 改造 | `packages/canvas/src/workspace.css` | 保留点阵、毛玻璃、板与面板样式，恢复工具栏高亮和焦点抑制规则 | 2026-12-09 |
| `src/workspace.jsx` | 9cfd4be4c8febacf32e6c6310aea0dccf21faa51de3512d67c216e3aacac32bb | 改造 | `packages/canvas/src/workspace.jsx` | 恢复预览、元素编辑、评审的独立面板，保留窄屏抽屉与画板属性写盘 | 2026-12-09 |
| `style-handoff-mcp.mjs` | 7b8aa9d9c5d065b0ede28823c5cf0a44b9cbaa0ed3ff65b35e6d3a2a77e433f7 | 未拷 | — | 样式编辑、样式检查或交接相关 | 2026-12-09 |
| `style-handoff-store.mjs` | 85814be0d6602795170df4a225a3d31b99bfec36b42f4cf1bf7c80c52faec941 | 未拷 | — | 样式编辑、样式检查或交接相关 | 2026-12-09 |
| `style-handoff-store.test.mjs` | 8aeb8c34ff73785404168261ef1afd9282d1ba2235e0108f53e8ecdb72c4f236 | 未拷 | — | 旧运行时测试或数据约定 | 2026-12-09 |

## 自建前端文件

- `packages/canvas/src/flow/flow-adapter.jsx`
- `packages/canvas/src/flow/link-anchors.jsx`
- `packages/canvas/src/workspace/scene-model.mjs`
- `packages/canvas/src/canvas/canvas-data.jsx`
- `packages/canvas/src/board/board-properties.jsx`
- `packages/canvas/src/board/board-bridge.jsx`
- `packages/canvas/src/board/live-budget.mjs`
- `packages/canvas/src/board/live-pool.mjs`
- `packages/canvas/src/board/live-scheduler.mjs`
- `packages/canvas/src/board/route-recovery.mjs`
- `packages/canvas/src/board/snapshot-cache.mjs`
- `packages/canvas/src/board/snapshot-capture.mjs`
- `packages/canvas/src/inspector/change-sheet-model.mjs`
- `packages/canvas/src/inspector/change-sheet-row.jsx`
- `packages/canvas/src/inspector/change-sheet-trigger.jsx`
- `packages/canvas/src/inspector/change-sheet-visibility.mjs`
- `packages/canvas/src/inspector/draft-playback.mjs`
- `packages/canvas/src/inspector/style-drafts.jsx`
- `packages/canvas/src/inspector/unified-change-sheet.css`
- `packages/canvas/src/inspector/unified-change-sheet.jsx`
- `packages/canvas/src/inspector/use-change-sheet.jsx`
- `packages/canvas/src/review/comment-components.jsx`
- `packages/canvas/src/review/inline-review.jsx`
- `packages/canvas/src/review/review-author-popover.jsx`
- `packages/canvas/src/review/review-author.mjs`
- `packages/canvas/src/review/review-geometry.mjs`
- `packages/canvas/src/review/review-inline.css`
- `packages/canvas/src/review/review-portraits.mjs`
- `packages/canvas/src/review/review-position.jsx`
- `packages/canvas/src/review/review-attachments.jsx`
- `packages/canvas/assets/portraits/miyoo-1.png`
- `packages/canvas/assets/portraits/miyoo-2.png`
- `packages/canvas/assets/portraits/miyoo-3.png`
- `packages/canvas/assets/portraits/miyoo-4.png`
- `packages/canvas/assets/portraits/miyoo-5.png`
- `packages/canvas/assets/portraits/miyoo-6.png`
- `packages/canvas/assets/apple-touch-icon.png`
- `packages/canvas/assets/favicon.svg`
- `packages/canvas/assets/icon-192.png`
- `packages/canvas/assets/icon-512.png`
- `assets/icon-512.png`
- `packages/canvas/src/workspace/status-bar-connection.jsx`
- `packages/canvas/src/workspace/status-bar-menus.jsx`
- `packages/canvas/src/workspace/status-bar.jsx`
- `packages/canvas/src/workspace/viewport-insets.mjs`
- `packages/canvas/src/workspace/workspace-registry.mjs`
- `packages/canvas/src/workspace/workspace-slots.jsx`
- `packages/canvas/src/workspace/workspace-layout-model.mjs`
- `packages/canvas/src/workspace/workspace-left-nav.jsx`
- `packages/canvas/src/workspace/workspace-right-pane.jsx`
- `packages/canvas/src/workspace/workspace-shell.jsx`
- `packages/canvas/src/workspace/use-workspace-layout.jsx`
- `packages/canvas/src/agents/agent-cursors.jsx`
- `packages/canvas/src/agents/agent-aurora-glow.jsx`
- `packages/canvas/src/ui/agent-presence.css`
- `packages/canvas/src/ui/branched-menu.css`
- `packages/canvas/src/agents/agent-presence.jsx`
- `packages/canvas/src/agents/agent-session-manager.jsx`
- `packages/canvas/src/agents/agent-status-pill.jsx`
- `packages/canvas/src/tokens.css`
- `packages/canvas/src/ui/controls.jsx`
- `packages/canvas/src/ui/error-boundary.jsx`
- `packages/canvas/src/ui/icons.css`
- `packages/canvas/src/ui/icons.jsx`
- `packages/canvas/src/ui/index.jsx`
- `packages/canvas/src/ui/loading-overlay.css`
- `packages/canvas/src/ui/loading-overlay.jsx`
- `packages/canvas/src/ui/miyoo-avatar.jsx`
- `packages/canvas/src/ui/miyoo-status-ring.css`
- `packages/canvas/src/ui/miyoo-status-ring.jsx`
- `packages/canvas/src/ui/motion/index.jsx`
- `packages/canvas/src/ui/motion/motion.css`
- `packages/canvas/src/ui/motion/settings-stack.jsx`
- `packages/canvas/src/ui/motion/spring-world.mjs`
- `packages/canvas/src/ui/panel-state.mjs`
- `packages/canvas/src/ui/primitives/agent-companion.css`
- `packages/canvas/src/ui/primitives/core.css`
- `packages/canvas/src/ui/primitives/settings.css`
- `packages/canvas/src/ui/primitives/shell-appearance.css`
- `packages/canvas/src/ui/primitives/toolbar.css`
- `packages/canvas/src/ui/shell.css`
- `packages/canvas/src/ui/state-view-model.mjs`
- `packages/canvas/src/ui/state-view.css`
- `packages/canvas/src/ui/state-view.jsx`
- `packages/canvas/src/ui/use-panel-state.jsx`
- `packages/canvas/src/workspace/color-contrast.mjs`
- `packages/canvas/src/workspace/empty-scenes-guide.jsx`
- `packages/canvas/src/workspace/floating-panel.jsx`
- `packages/canvas/src/workspace/floating-panel.mjs`
- `packages/canvas/src/workspace/global-settings-menu.jsx`
- `packages/canvas/src/workspace/global-settings-runtime.mjs`
- `packages/canvas/src/workspace/host-browser.mjs`
- `packages/canvas/src/workspace/preferences.mjs`
- `packages/canvas/src/workspace/theme-toggle.jsx`
- `packages/canvas/src/workspace/theme.mjs`
- `packages/canvas/src/workspace/workspace-visibility.mjs`
- `packages/canvas/src/flow/edge-anchor-lead.mjs`
- `packages/canvas/src/flow/edge-corridors.mjs`
- `packages/canvas/src/flow/edge-geometry.mjs`
- `packages/canvas/src/flow/edge-routing.mjs`
- `packages/canvas/src/flow/expand-board-model.mjs`
- `packages/canvas/src/flow/flow-links-model.mjs`
- `packages/canvas/src/flow/use-expand-board.jsx`
- `packages/canvas/src/flow/use-flow-links.jsx`
- `packages/canvas/src/board/board-status.mjs`
- `packages/canvas/src/board/container-handshake.mjs`
- `packages/canvas/src/board/board-open-url.mjs`
- `packages/canvas/src/board/app-stack.mjs`
- `packages/canvas/src/board/app-tab-bar.jsx`
- `packages/canvas/src/board/back-boundary.mjs`
- `packages/canvas/src/board/direct-board-connect.mjs`
- `packages/canvas/src/board/curtain-reveal-model.mjs`
- `packages/canvas/src/board/curtain-reveal.jsx`
- `packages/canvas/src/ui/icon-names.mjs`
- `packages/canvas/src/ui/voice-pill.jsx`
- `packages/canvas/src/ui/voice-pill.css`
- `packages/canvas/src/review/voice-audio.mjs`
- `packages/canvas/src/review/voice-browser-stt.mjs`
- `packages/canvas/src/review/voice-browser-stt-worker.mjs`
- `packages/canvas/src/review/voice-comment-model.mjs`
- `packages/canvas/src/review/voice-speech-recognition.mjs`
- `packages/canvas/src/review/use-voice-comment.jsx`
- `packages/canvas/src/review/voice-comment-ui.jsx`
- `packages/canvas/src/review/voice-local-stream-client.mjs`
- `packages/canvas/src/review/voice-hotwords.mjs`
- `packages/canvas/src/review/sensevoice-frontend.mjs`
- `packages/canvas/src/agents/agent-catalog-adapter.mjs`
- `packages/canvas/src/agents/agent-launch-model.mjs`
- `packages/canvas/src/agents/agent-picker-popover.jsx`
- `packages/canvas/src/agents/agent-picker-views.jsx`
- `packages/canvas/src/agents/effort-elastic-slider.jsx`
- `packages/canvas/src/agents/use-agent-launch.jsx`
- `packages/canvas/src/agents/agent-palette.mjs`
- `packages/canvas/src/agents/agent-target.mjs`
- `packages/canvas/src/agents/agent-activity-selector.mjs`
- `packages/canvas/src/agents/scene-working-ring.jsx`
- `packages/canvas/src/agents/empty-canvas-chat.jsx`
- `packages/canvas/src/agents/empty-scene-agent-banner.jsx`
- `packages/canvas/src/agents/companion-anchor-dom.mjs`
- `packages/canvas/src/agents/companion-entry-model.mjs`
- `packages/canvas/src/agents/companion-placement-model.mjs`
- `packages/canvas/src/agents/companion-stream-store.mjs`
- `packages/canvas/src/agents/direct-error-copy.mjs`
- `packages/canvas/src/agents/companion-capsule.jsx`
- `packages/canvas/src/agents/companion-ask-user-card.jsx`
- `packages/canvas/src/agents/companion-session-card.jsx`
- `packages/canvas/src/agents/companion-entry.jsx`
- `packages/canvas/src/agents/companion-inline-error.jsx`
- `packages/canvas/src/agents/use-companion-pill-interaction.jsx`
- `packages/canvas/src/agents/use-companion-workspace.jsx`
- `packages/canvas/src/agents/use-pane-thread-controller.mjs`
- `packages/canvas/src/agents/slash-command-model.mjs`
- `packages/canvas/src/agents/slash-command-menu.jsx`
- `packages/canvas/src/review/unified-avatar-pin-model.mjs`
- `packages/canvas/src/review/unified-avatar-pins.jsx`
- `packages/canvas/src/review/anchor-crop-uploader.mjs`
- `packages/canvas/src/ui/companion-entry.css`
- `packages/canvas/src/ui/slash-command-menu.css`
- `packages/canvas/src/ui/companion-session-card.css`
- `packages/canvas/src/workspace/project-list.jsx`
- `packages/canvas/src/workspace/project-list-model.mjs`
- `packages/canvas/src/workspace/project-kanban-parts.jsx`
- `packages/canvas/src/workspace/project-kanban.css`
- `packages/canvas/src/workspace/use-project-kanban-drag.jsx`
- `packages/canvas/src/board/device-selector.jsx`
- `packages/canvas/src/board/snapshot-controller.mjs`
- `packages/canvas/src/ui/companion-composer-motion.jsx`
- `packages/canvas/src/ui/companion-composer-multiline.jsx`
- `packages/canvas/src/workspace/global-settings-parts.jsx`
- `packages/canvas/src/workspace/workspace-left-nav-parts.jsx`
- `packages/canvas/src/agents/companion-capsule-effects.jsx`
- `packages/canvas/src/agents/pane-companion-dock-effects.jsx`
- `packages/canvas/src/agents/use-companion-workspace-effects.jsx`
- `packages/canvas/src/board/snapshot-store.mjs`
- `packages/canvas/src/board/batch-board-properties.jsx`
- `packages/canvas/src/workspace/inspector-state.mjs`
- `packages/canvas/src/workspace/scene-icon-picker.jsx`
- `packages/canvas/src/workspace/scene-navigation-model.mjs`
- `packages/canvas/src/workspace/selection-mode-model.mjs`
- `packages/canvas/src/workspace/panel-toggles-model.mjs`
- `packages/canvas/src/workspace/agent-selection-model.mjs`
- `packages/canvas/src/workspace/board-refresh-model.mjs`
- `packages/canvas/src/workspace/branched-menu-geometry.mjs`
- `packages/canvas/src/workspace/canvas-background.mjs`
- `packages/canvas/src/workspace/capabilities.mjs`
- `packages/canvas/src/workspace/public-review-gates.jsx`
- `packages/canvas/src/workspace/use-scene-navigation.jsx`
- `packages/canvas/src/workspace/use-selection-mode.jsx`
- `packages/canvas/src/workspace/use-panel-toggles.jsx`
- `packages/canvas/src/workspace/use-agent-selection.jsx`
- `packages/canvas/src/workspace/use-board-refresh.jsx`
- `packages/canvas/src/workspace/workspace-store.mjs`
- `packages/canvas/src/workspace/use-workspace-bus-wiring.jsx`
- `packages/canvas/src/canvas/board-avoidance.mjs`
- `packages/canvas/src/canvas/board-selection.mjs`
- `packages/canvas/src/canvas/board-swap.mjs`
- `packages/canvas/src/canvas/free-element-node.jsx`
- `packages/canvas/src/canvas/free-text-toolbar.jsx`
- `packages/canvas/src/canvas/layout-save-queue.mjs`
- `packages/canvas/src/canvas/deferred-refresh.mjs`
- `packages/canvas/src/canvas/dual-write.mjs`
- `packages/canvas/src/canvas/free-elements-model.mjs`
- `packages/canvas/src/canvas/free-text-html.mjs`
- `packages/canvas/src/canvas/free-text-markdown.mjs`
- `packages/canvas/src/canvas/property-history.mjs`
- `packages/canvas/src/canvas/resize-handles.jsx`
- `packages/canvas/src/canvas/scene-group-history.mjs`
- `packages/canvas/src/canvas/section-history.mjs`
- `packages/canvas/src/canvas/section-model.mjs`
- `packages/canvas/src/canvas/section-node.jsx`
- `packages/canvas/src/canvas/section-scope-freeze.mjs`
- `packages/canvas/src/canvas/top-level-selection.mjs`
- `packages/canvas/src/canvas/use-board-resize.jsx`
- `packages/canvas/src/canvas/use-free-elements.jsx`
- `packages/canvas/src/canvas/use-sections.jsx`
- `packages/canvas/src/board/group-properties.jsx`
- `packages/canvas/src/board/board-scenario-section.jsx`
- `packages/canvas/src/board/snapshot-request-queue.mjs`
- `packages/canvas/src/workspace/workspace-inspector.jsx`
- `packages/server/src/bridge/anchor-replay.js`
- `packages/server/src/bridge/anchors.js`
- `packages/server/src/bridge/container-legacy.js`
- `packages/server/src/bridge/index.js`
- `packages/server/src/bridge/measure.js`
- `packages/server/src/bridge/messaging.js`
- `packages/server/src/bridge/navigation.js`
- `packages/server/src/bridge/nested.js`
- `packages/server/src/bridge/phishing-hint.js`
- `packages/server/src/bridge/replay-write-guard.js`
- `packages/server/src/bridge/safe-area-wait.js`
- `packages/server/src/bridge/selection.js`
- `packages/server/src/bridge/snapshot.js`
- `packages/server/src/bridge/styles.js`
- `packages/canvas/src/ui/service-login.css`
- `packages/canvas/src/ui/spotlight-guide.css`
- `packages/canvas/src/ui/spotlight-guide.jsx`
- `packages/canvas/src/workspace/service-login-footer.jsx`
- `packages/canvas/src/workspace/service-login-modal.jsx`
- `packages/canvas/src/workspace/service-login-model.mjs`
- `packages/canvas/src/workspace/use-service-login.jsx`
- `packages/canvas/src/lib/request-json.mjs`
- `packages/canvas/src/lib/create-store.mjs`
- `packages/canvas/src/lib/command-bus.mjs`
- `packages/canvas/src/ui/overlay-dismiss.mjs`
- `packages/canvas/src/ui/use-overlay-dismiss.jsx`
- `packages/canvas/src/ui/use-sliding-highlight.mjs`
- `packages/canvas/src/canvas/use-board-drag.jsx`
- `packages/canvas/src/canvas/use-canvas-viewport-input.jsx`
- `packages/canvas/src/canvas/canvas-zoom-tool.mjs`
- `packages/canvas/src/canvas/use-canvas-zoom-tool.jsx`
- `packages/canvas/src/inspector/change-sheet-delivery.mjs`
- `packages/canvas/src/inspector/change-sheet-mutations.mjs`
- `packages/canvas/src/inspector/change-sheet-projection.mjs`
- `packages/canvas/src/inspector/change-sheet-state.mjs`
- `packages/server/src/bridge/login-monitor.js`
- `packages/server/src/bridge/snapshot-assets.js`
- `packages/server/src/bridge/snapshot-styles.js`
- `packages/canvas/src/board/snapshot-external-queue.mjs`
- `packages/canvas/src/board/snapshot-pipeline.mjs`
- `packages/canvas/src/history/canvas-commands.mjs`
- `packages/canvas/src/history/comment-commands.mjs`
- `packages/canvas/src/history/element-history.mjs`
- `packages/canvas/src/history/footprint.mjs`
- `packages/canvas/src/history/guide-commands.mjs`
- `packages/canvas/src/history/history-engine.mjs`
- `packages/canvas/src/history/style-commands.mjs`
- `packages/canvas/src/history/top-level-delete.mjs`
- `packages/canvas/src/history/use-canvas-history.jsx`
- `packages/canvas/src/canvas/canvas-camera-store.mjs`
- `packages/canvas/src/canvas/canvas-anchor-store.mjs`
- `packages/canvas/src/agents/companion-pin-popover-model.mjs`
- `packages/canvas/src/review/world-avatar-pins.jsx`
- `packages/canvas/src/review/pin-interaction-matrix.mjs`
- `packages/canvas/src/ui/companion-composer.jsx`
- `packages/canvas/src/board/board-bridge-connect.mjs`
- `packages/canvas/src/board/board-bridge-hooks.mjs`
- `packages/canvas/src/canvas/gesture-controller.mjs`
- `packages/canvas/src/canvas/canvas-types.d.ts`
- `packages/canvas/src/board/board-content-layers.jsx`
- `packages/canvas/src/board/board-live-content.jsx`
- `packages/canvas/src/board/board-property-form.jsx`
- `packages/canvas/src/board/miniapp-capsule.jsx`
- `packages/canvas/src/board/native-live-container.jsx`
- `packages/canvas/src/board/native-live-model.mjs`
- `packages/canvas/src/board/safe-area-mode.mjs`
- `packages/canvas/src/board/surface-chrome.css`
- `packages/canvas/src/board/surface-drivers.mjs`
- `packages/canvas/src/board/use-property-history.mjs`
- `packages/canvas/src/canvas/free-element-dom.mjs`
- `packages/canvas/src/canvas/free-elements-scene-model.mjs`
- `packages/canvas/src/canvas/use-canvas-runtime.jsx`
- `packages/canvas/src/canvas/use-sections-helpers.mjs`
- `packages/canvas/src/flow/edge-label-layout.mjs`
- `packages/canvas/src/flow/edge-routing-cache.mjs`
- `packages/canvas/src/flow/expand-board-intent.mjs`
- `packages/canvas/src/flow/expand-board-ops.mjs`
- `packages/canvas/src/flow/orthogonal-astar.mjs`
- `packages/canvas/src/inspector/change-sheet-trackers.mjs`
- `packages/canvas/src/inspector/style-draft-helpers.mjs`
- `packages/canvas/src/inspector/surface-unit-model.mjs`
- `packages/canvas/src/inspector/use-change-sheet-actions.mjs`
- `packages/canvas/src/review/surface-tree-overlay-model.mjs`
- `packages/canvas/src/review/surface-tree-overlay.jsx`
- `packages/canvas/src/workspace/workspace-change-sheet.jsx`
- `packages/server/src/bridge/gestures-zoom.js`
- `packages/server/src/bridge/status-sampler.js`
- `packages/server/src/bridge/virtual-scrollbar.js`
- `packages/canvas/src/review/use-inline-voice-field.mjs`
- `packages/canvas/src/review/use-voice-inline-session.jsx`
- `packages/canvas/src/review/voice-companion-model.mjs`
- `packages/canvas/src/review/voice-inline-session-helpers.mjs`
- `packages/canvas/src/review/voice-pause-polish.mjs`
- `packages/canvas/src/review/voice-pcm-capture.mjs`
- `packages/canvas/src/ui/voice-bars-model.mjs`
- `packages/canvas/src/ui/voice-bars.jsx`
- `packages/canvas/src/ui/voice-inline-editor.jsx`
- `packages/canvas/src/ui/data-charts.css`
- `packages/canvas/src/ui/data-charts.jsx`
- `packages/canvas/src/ui/side-pane.css`
- `packages/canvas/src/ui/requirement-board.css`
- `packages/canvas/src/requirement-board/register-requirement-board.jsx`
- `packages/canvas/src/requirement-board/requirement-board-empty.jsx`
- `packages/canvas/src/requirement-board/requirement-board-entry.jsx`
- `packages/canvas/src/requirement-board/requirement-board-metrics.jsx`
- `packages/canvas/src/requirement-board/requirement-board-model.mjs`
- `packages/canvas/src/requirement-board/requirement-board-overview.jsx`
- `packages/canvas/src/requirement-board/requirement-board-pane.jsx`
- `packages/canvas/src/requirement-board/requirement-board-tracking.jsx`
- `packages/canvas/src/requirement-board/use-requirement-board.jsx`
- `packages/canvas/src/env.d.ts`
- `packages/server/src/bridge/tsconfig.json`
- `packages/server/src/bridge/anchor-fingerprint.js`
- `packages/server/src/bridge/bridge-env.d.ts`
- `packages/server/src/bridge/browser-errors.js`
- `packages/server/src/bridge/link-anchors.js`
- `packages/server/src/bridge/safe-area-css.js`
- `packages/canvas/src/agents/agent-picker-reducer.mjs`
- `packages/canvas/src/agents/companion-entry-reducer.mjs`
- `packages/canvas/src/agents/companion-entry-views.jsx`
- `packages/canvas/src/agents/companion-session-card-model.mjs`
- `packages/canvas/src/agents/companion-session-card-views.jsx`
- `packages/canvas/src/agents/companion-workspace-model.mjs`
- `packages/canvas/src/agents/use-companion-workspace-pins.jsx`
- `packages/canvas/src/ui/rich-controls.jsx`
- `packages/canvas/src/app-entry.jsx`
- `packages/canvas/src/workspace-layout.css`
- `packages/canvas/src/workspace-boards.css`
- `packages/canvas/src/workspace-panels.css`
- `packages/canvas/src/workspace-free-elements.css`
- `packages/canvas/src/ui/agent-presence-cursors.css`
- `packages/canvas/src/ui/agent-presence-popovers.css`
- `packages/canvas/src/ui/agent-presence-picker.css`
- `packages/canvas/src/ui/agent-presence-sessions.css`
- `packages/canvas/src/ui/shell-controls.css`
- `packages/canvas/src/ui/shell-overlays.css`
- `packages/canvas/src/ui/shell-workbench.css`
- `packages/canvas/src/agents/pane-companion-dock.css`
- `packages/canvas/src/agents/pane-companion-dock.jsx`
- `packages/canvas/src/component-library/component-demo-frame.jsx`
- `packages/canvas/src/component-library/component-library-catalog.jsx`
- `packages/canvas/src/component-library/component-library-detail.jsx`
- `packages/canvas/src/component-library/component-library-empty.jsx`
- `packages/canvas/src/component-library/component-library-entry.jsx`
- `packages/canvas/src/component-library/component-library-model.mjs`
- `packages/canvas/src/component-library/component-library-pane.jsx`
- `packages/canvas/src/component-library/component-library-specimen.jsx`
- `packages/canvas/src/component-library/component-library.css`
- `packages/canvas/src/component-library/register-component-library.jsx`
- `packages/canvas/src/component-library/use-component-library.jsx`
- `packages/canvas/src/workspace/use-workspace-extensions.jsx`
- `packages/canvas/assets/portrait-miyoo-1.png`
- `packages/canvas/assets/portrait-miyoo-2.png`
- `packages/canvas/assets/portrait-miyoo-3.png`
- `packages/canvas/assets/portrait-miyoo-4.png`
- `packages/canvas/assets/portrait-miyoo-5.png`
- `packages/canvas/assets/portrait-miyoo-6.png`
- `packages/canvas/src/agents/companion-anchor-geometry.mjs`
- `packages/canvas/src/agents/companion-entry-portal.jsx`
- `packages/canvas/src/agents/companion-session-card-loader.mjs`
- `packages/canvas/src/agents/pulsing-border-shader.mjs`
- `packages/canvas/src/agents/use-agent-picker-bots.jsx`
- `packages/canvas/src/agents/use-agent-picker-navigation.jsx`
- `packages/canvas/src/agents/use-agent-picker-popover.jsx`
- `packages/canvas/src/agents/use-companion-entry-draft.jsx`
- `packages/canvas/src/agents/use-companion-entry-motion.jsx`
- `packages/canvas/src/agents/use-slash-command-trigger.mjs`
- `packages/canvas/src/board/board-scenario-model.mjs`
- `packages/canvas/src/board/native-live-expand-model.mjs`
- `packages/canvas/src/board/use-live-content-capture.jsx`
- `packages/canvas/src/board/use-live-content-snapshot.jsx`
- `packages/canvas/src/board/use-native-live-frame-cache.jsx`
- `packages/canvas/src/board/use-native-live-input.jsx`
- `packages/canvas/src/board/use-native-live-stream.jsx`
- `packages/canvas/src/canvas/sse-topic-hub.mjs`
- `packages/canvas/src/review/canvas-review-helpers.mjs`
- `packages/canvas/src/review/review-attachments-model.mjs`
- `packages/canvas/src/review/review-avatar.jsx`
- `packages/canvas/src/review/review-shortcuts.mjs`
- `packages/canvas/src/runner/runner-board-builder.mjs`
- `packages/canvas/src/runner/runner-chat-pane.jsx`
- `packages/canvas/src/runner/runner-model.mjs`
- `packages/canvas/src/runner/runner-overlay.jsx`
- `packages/canvas/src/runner/runner-stage-content.jsx`
- `packages/canvas/src/runner/runner-topbar.jsx`
- `packages/canvas/src/runner/runner.css`
- `packages/canvas/src/runner/use-runner-session.jsx`
- `packages/canvas/src/ui/app-shell-boot.jsx`
- `packages/canvas/src/ui/core-controls.jsx`
- `packages/canvas/src/ui/motion/presets.mjs`
- `packages/canvas/src/ui/popover-list-highlight.mjs`
- `packages/canvas/src/ui/pulsing-border-shader.mjs`
- `packages/canvas/src/ui/sliding-highlight.jsx`
- `packages/canvas/src/ui/workspace-controls.jsx`
- `packages/canvas/src/ui/workspace-ui.jsx`
- `packages/canvas/src/workspace/builtin-extensions.mjs`
- `packages/canvas/src/workspace/extension-descriptor.mjs`
- `packages/canvas/src/workspace/workspace-shell-drawers.jsx`
- `packages/server/src/bridge/anchor-locator.js`
- `packages/server/src/bridge/anchor-trail.js`
- `packages/server/src/bridge/bridge-dom-observer.js`
- `packages/server/src/bridge/container-safe-area.js`
- `packages/server/src/bridge/measure-layout-mode.js`
- `packages/server/src/bridge/messaging-commands.js`
- `packages/server/src/bridge/navigation-layer-history.js`
- `packages/server/src/bridge/navigation-policy.js`
- `packages/server/src/bridge/navigation-probe.js`
- `packages/server/src/bridge/selection-comment-pointer.js`
- `packages/server/src/bridge/selection-describe.js`
- `packages/server/src/bridge/selection-events.js`
- `packages/server/src/bridge/status-color-math.js`
- `packages/server/src/bridge/styles-inline-patch.js`
- `packages/server/src/bridge/styles-rule-winner.js`
- `packages/canvas/src/figma/figma-api-client.mjs`
- `packages/canvas/src/figma/figma-clipboard-detect.mjs`
- `packages/canvas/src/figma/figma-import-dialog.jsx`
- `packages/canvas/src/figma/figma-import-progress.jsx`
- `packages/canvas/src/figma/figma-token-card.jsx`
- `packages/canvas/src/figma/figma.css`
- `packages/canvas/src/figma/use-figma-import-controller.jsx`
- `packages/canvas/src/workspace/use-workspace-frame-figma.jsx`
- `packages/canvas/src/frame/frame-api-client.mjs`
- `packages/canvas/src/frame/frame-draw.css`
- `packages/canvas/src/frame/frame-preset-inspector.jsx`
- `packages/canvas/src/frame/frame-preset-model.mjs`
- `packages/canvas/src/frame/frame-style-persistence.mjs`
- `packages/canvas/src/frame/frame-text-editor.jsx`
- `packages/canvas/src/frame/use-frame-creation.jsx`
- `packages/canvas/src/frame/use-frame-draw.jsx`
- `packages/canvas/src/frame/use-frame-style-bridge.jsx`
- `packages/server/src/domains/kernel/ui-static-cache.mjs`
- `packages/canvas/src/ui/app-theme-provider.jsx`
- `packages/canvas/src/lib/project-path.mjs`
- `packages/canvas/src/lib/shared-utils.mjs`
- `packages/canvas/src/lib/voice-inline-text.mjs`
- `packages/canvas/src/ui/board-cover-layout.mjs`
- `packages/canvas/src/lib/list-navigation.mjs`
- `packages/canvas/src/canvas/canvas-bags.mjs`
- `packages/canvas/src/inspector/changes-api.mjs`
- `packages/canvas/src/agents/agents-api.mjs`
- `packages/canvas/src/review/voice-api.mjs`

服务端图片二进制尺寸校验和 MP4 容器、引用与回收逻辑参考来源 `src/review-storage/review-images.mjs` 与 `src/review-storage/review-videos.mjs`，实现于 `packages/server/src/review-media.mjs`。本仓的评注坐标投影使用页面桥状态，固定水滴钉和悬浮卡结构参考来源 `src/review-tools.jsx`。修改单把本仓 Astryx 差异卡和交接弹窗接到原面板的标题栏和固定底栏。端到端测试使用本机生成的六帧 H.264 视频。

## 第三方开源图标来源

- `@lobehub/icons-static-svg`（MIT License）：`claude-color.svg`、`antigravity-color.svg`、`openai.svg`、`cursor.svg`、`githubcopilot.svg`，落地于图标入口组件中的 Agent 品牌图标路径。

## 第三方开源着色器组件来源

- `@paper-design/shaders-react`（Apache-2.0 License）：`PulsingBorder`，落地于 `packages/canvas/src/agents/agent-aurora-glow.jsx`，用于画板工作态与元素级 AI 修改态脉动流光。
