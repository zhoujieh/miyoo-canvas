const engines = ['A', 'B', 'D'];
const modes = {
  'pan-vec': '全景平移',
  'pan-thumb': '页面平移',
  zoom: '缩放扫描 0.05↔1.0',
  'pan-live': '实时页平移',
  'zoom-live': '实时页缩放 0.6↔1.0',
};
const list = cells => '| ' + cells.join(' | ') + ' |';
const table = (header, rows) => [list(header), list(header.map(() => '---')), ...rows.map(list)].join('\n');
const engineTable = rows => table(['指标或功能', 'A React Flow', 'B Konva', 'D Canvas2D + rbush'], rows);
const fmt = n => n == null ? '—' : Number(n.toFixed(2)).toString();
const mib = n => fmt(n == null ? null : n / 1024 ** 2);
const support = [
  ['视口裁剪', '原生，onlyRenderVisibleElements', '自写，显隐与连线包围盒', '自写，rbush 查板与连线'],
  ['自定义分档渲染', '自写，节点组件与共享缓存', '自写，图元更新与共享缓存', '自写，Canvas2D 画法与共享缓存'],
  ['实时 iframe 承载', '自写，DOM 遮罩层', '自写，DOM 叠加层', '自写，DOM 叠加层'],
  ['拖板落点回调', '原生，onNodeDragStop', '原生，dragend', '自写，Pointer Events'],
  ['程序化相机', '原生，setCenter / fitView', '自写，组合 position / scale', '自写，Canvas2D 变换'],
  ['受控视口', '原生，viewport / onViewportChange', '自写，Stage 属性与事件同步', '自写，单一相机状态'],
  ['小地图', '原生，MiniMap', '自写', '自写'],
  ['撤销重做', '自写，应用历史栈', '自写，应用历史栈', '自写，应用历史栈'],
  ['键盘无障碍', '原生节点移动及 ARIA，自定义板仍要补语义', '自写，DOM 焦点、键盘和 ARIA', '自写，DOM 焦点、键盘和 ARIA'],
  ['序列化', '原生，toObject；业务字段另存', '原生，toJSON；位图、监听器与 iframe 另存', '自写，场景与布局 JSON'],
];
const perEngine = (title, value) => [title, ...engines.map(value)];
const clean = value => String(value).replaceAll('|', '\\|').replaceAll('\n', ' ');
const known = license => /^(MIT|Apache-2\.0|ISC|BSD-\d-Clause)$/.test(license);

function sceneRows(prefix, sizes, measurements) {
  const rows = [];
  for (const n of sizes) {
    for (const [mode, title] of Object.entries(modes)) {
      if (prefix.endsWith('/重页') && !mode.endsWith('-live')) continue;
      const key = prefix + '/' + n + '/' + mode;
      const get = id => measurements[id]?.[key];
      const data = render => id => {
        const m = get(id);
        return m?.error ? '未测成，见下' : m ? render(m) : '待测';
      };
      const label = n + ' 板 · ' + title;
      rows.push(perEngine(label + ' · P50/P95/P99/最大 ms；>33ms 帧数', data(m =>
        [m.p50, m.p95, m.p99, m.max].map(fmt).join('/') + '；' + m.over33 + '/' + m.frames
        + (m.stutter ? '（卡顿）' : ''))));
      rows.push(perEngine(label + ' · JS P95 ms；长任务次数/ms', data(m =>
        fmt(m.jsP95) + '；' + fmt(m.longTasks) + '/' + fmt(m.longTaskMs))));
      rows.push(perEngine(label + ' · 堆/RSS 增量 MiB；位图峰值 MiB/未命中率', data(m =>
        fmt(m.heapMiB) + '/' + fmt(m.rssMiB) + '；' + mib(m.thumbs.peakBytes) + '/'
        + (m.thumbs.missingRatio == null ? '—' : fmt(m.thumbs.missingRatio * 100) + '%'))));
      if (mode.endsWith('-live')) rows.push(perEngine(label + ' · 挂满四个/加载四个/总采样；创建/离开', data(m =>
        m.live.four + '/' + m.live.readyFour + '/' + m.live.samples + '；' + m.live.created + '/' + m.live.removed)));
    }
  }
  return rows;
}

export function summary({ packages, bundles, measurements }) {
  const candidates = { A: '@xyflow/react', B: 'konva', D: 'rbush' };
  const samples = engines.flatMap(id => Object.entries(measurements[id] ?? {}).map(([key, m]) => ({ id, key, m })));
  const valid = samples.filter(({ m }) => m.view);
  const environments = [...new Set(valid.map(({ m }) =>
    m.view.w + '×' + m.view.h + '，DPR ' + m.view.dpr + '，' + m.ua))];
  const failures = samples.filter(({ m }) => m.error || typeof m === 'string');
  const discarded = samples.reduce((total, { m }) => total + (m.rejected?.length ?? 0), 0);
  const jpeg = valid[0]?.m.thumbJPEGBytes;
  const idle = valid.map(({ m }) => m.idle.p50);
  const weakest = engines.flatMap(id => {
    const worst = valid.filter(item => item.id === id && item.key.startsWith('合成/') && !item.key.includes('/重页/'))
      .sort((a, b) => b.m.p95 - a.m.p95)[0];
    if (!worst) return [];
    const { m } = worst;
    return '- **实测** ' + id + ' 的普通合成靶子中，最慢的 P95 出现在 ' + m.count + ' 板' + modes[m.kind]
      + '，帧 P95 ' + fmt(m.p95) + ' ms，' + m.over33 + '/' + m.frames + ' 帧超过 33 ms。';
  });
  const rows = [
    perEngine('压缩 JS 字节 / gzip 字节', id => bundles[id].bytes + ' / ' + bundles[id].gzip),
    perEngine('另发 CSS 字节 / gzip 字节', id => bundles[id].cssBytes + ' / ' + bundles[id].cssGzip),
    perEngine('生产安装树的包数 / 其中类型包', id => bundles[id].licenses.length + ' / '
      + bundles[id].licenses.filter(dep => dep.name.startsWith('@types/')).length),
    perEngine('引擎适配行数 / 含共享浏览器代码总行数', id => {
      const build = bundles[id];
      return build.source[build.adapter] + ' / ' + Object.values(build.source).reduce((a, b) => a + b, 0);
    }),
    perEngine('引擎主版本；近 12 个月发布数 / 稳定版数', id => {
      const p = packages[candidates[id]];
      return p.version.split('.')[0] + '；' + p.releases + ' / ' + p.stable;
    }),
  ];
  const licenses = engines.flatMap(id => bundles[id].licenses.map(dep => [
    id, dep.name + '@' + dep.version, dep.license ?? '未声明',
    dep.texts.map(file => file.file).join('、') || '包内无独立 LICENSE，见下',
  ]));
  const outside = licenses.filter(row => !known(row[2]));
  const archive = Object.entries(packages).map(([name, p]) => [
    name, p.version, p.license, p['dist.unpackedSize'], p['time.modified'], p.releases + '/' + p.stable,
  ]);
  const extra = [...new Set(samples.filter(({ key }) => /^外部\/\d+\//.test(key))
    .map(({ key }) => Number(key.split('/')[1])))];
  const heavy = [...new Set(samples.filter(({ key }) => /^合成\/重页\/\d+\//.test(key))
    .map(({ key }) => Number(key.split('/')[2])))];
  const heavy300 = valid.filter(({ key }) => key.startsWith('合成/重页/300/'));

  return [
    '# S1c 画布引擎选型对标',
    '## 实测环境和有效性',
    '复现使用 `node probes/s1c/setup.mjs`，用 `orca tab show --page <id>` 把 Orca 标签切前台后运行对应档。可用 `orca viewport --page <id> --width 1638 --height 1043 --scale 2` 统一尺寸，扣除工具条后画布高 1015。每个负载路径 3 秒，各项内存差值在场景创建前与清理前取样。',
    '画布与浏览器 · ' + (environments.join('；') || '待测') + '。空载帧 P50 · '
      + (idle.length ? fmt(Math.min(...idle)) + '–' + fmt(Math.max(...idle)) + ' ms' : '待测')
      + '。丢弃 ' + discarded + ' 个样本，保留 ' + valid.length + ' 项。空载 P50 ≤25 ms 后开跑，负载 P50 ≥500 ms、至少两个 ≥900 ms 间隔、隐藏或视口变化时重试。负载 P50 >25 ms 的有效样本标为卡顿。',
    '缩略图 · 60 张 780×1688 JPEG（S1b 生成方法），每张 ' + (jpeg?.join('–') ?? '待测') + ' 字节。现场场景另通过 `?scene=/scenes/example.json` 读取分组转换示例。',
    '## 实测性能',
    '300/1000/3000 板的尺寸比例均为 70%/15%/15%。连线分别 600/2000/6000，标签分别 100/334/1000。普通缩放扫描不挂 iframe，实时平移和实时缩放单列。每次从新建场景与冷解码缓存开始，缩略图 JPEG 在场景前生成。',
    engineTable(sceneRows('合成', [300, 1000, 3000], measurements)),
    ...heavy.map(n => '### 实测重页面 ' + n + ' 板\n\n' + engineTable(sceneRows('合成/重页', [n], measurements))),
    ...extra.map(n => '### 实测外部 JSON ' + n + ' 板\n\n' + engineTable(sceneRows('外部', [n], measurements))),
    'JS P95 包括每次 rAF 同步更新与绘制调用，异步解码、后续布局与合成另反映在帧间隔和长任务中。RSS 为全体 Orca 渲染和 GPU 进程聚合，只作参考。实时项以 iframe load 事件统计四页已加载的采样。',
    '**推测** 每个组合保留一次有效样本，系统与其他 Orca 进程未隔离。接近一帧刷新间隔的差异仍需要独立重复采样确认。',
    ...(measurements.A?.['检查/前台恢复'] ? ['**实测** 初次空载约 1 秒一帧，未进入负载采样。用户切换 Orca 到系统前台后，右侧可见分栏恢复到约 16.7 ms。正式测试使用同一分栏，并以 Orca 视口覆盖统一尺寸。'] : []),
    ...(measurements.A?.['检查/全景交互'] ? ['**实测** 3000 板的全景交互允许低于 0.05 倍，复测三家均能纳入全部 3000 板。基础采样后修正预览缩放下限，基准相机仍使用原来的缩放范围。'] : []),
    ...(engines.every(id => measurements[id]?.['检查/交互']) ? [
      '**实测** 三家用 Orca 鼠标完成板内标注、拖板落点、滚轮缩放和拖空白平移。程序化聚焦、全景和分组转换示例均已通过；全景时已挂 iframe 清空。',
    ] : []),
    failures.length ? failures.map(({ id, key, m }) => '- **实测失败** ' + id + ' ' + key + ' · '
      + clean(String(m.error ?? m).split('\n')[0])).join('\n') : '实测记录无失败条目。',
    '## 实测构建与集成成本',
    engineTable(rows),
    '行数按适配器与共享浏览器脚本的物理行统计。HTML 外壳、构建和汇总代码另计。生产树包数包含 npm 安装的类型包，JS 体积以 esbuild 产物为准。',
    '**实测** A 使用 React 节点和 SVG 边、原生裁剪与拖动、受控视口。v13 移除了 applyNodeChanges 导出，需调用 changes.applyTo。同步提交计入 JS 耗时。DOM 缩略图转入节点自己的 canvas，额外 backing 估计峰值 '
      + mib(valid.filter(x => x.id === 'A').reduce((max, { m }) => Math.max(max, m.peakThumbCanvasBytesEstimate ?? 0), 0)) + ' MiB。',
    '**实测** B 用 Konva Core 与 Rect/Image/Text/Circle/Line 加载，Stage 与 Group 原生拖拽。场景对象常驻，应用扫描并隐藏视口外图元。禁用自动重绘并同步画单层。D 沿用 Canvas2D，rbush 同时索引板和边，由 Pointer Events 处理拖动、落点和缩放。',
    '**实测** 三家共享 64 MiB 位图估算预算，按可见度、缩放与 DPR 选 195/390/780 宽度，最多 4 个并发任务，释放时关闭 ImageBitmap。预算覆盖驻留与预留的输出位图。浏览器内部解码临时内存、GPU、DOM 与 canvas backing 独立于这项估算。',
    '**实测** 交互层穿透 iframe，拖板、滚轮、平移命中画布；离开一律先置 about:blank 再移除。标注保存相对坐标，实时层投影同一组标注。基准隐藏小地图。',
    '## 功能清单',
    '实测探针使用的接口及推测补齐成本。程序化相机三家本次统一用共享路径；A 的原生相机接口、序列化与 B 的序列化分类据包内 API。',
    engineTable(support.map(row => [row[0], ...row.slice(1).map((cell, i) => {
      const inferred = ['程序化相机', '序列化', '撤销重做', '键盘无障碍', '小地图'].includes(row[0])
        && !(row[0] === '小地图' && i === 0);
      return (inferred ? '推测 · ' : '实测 · ') + cell;
    })])),
    '## 实测 npm 与商用许可核对',
    table(['包', '版本', '声明许可', '解包字节', '元数据修改时间（UTC）', '近 12 个月发布/稳定'], archive),
    '逐包读取 npm 安装树的许可声明与 LICENSE 原文。A 的 react-compiler-runtime@1.0.0 包内 src/dist 头部与清单均标 MIT，独立 LICENSE 未包含在 npm 包内。对应 gitHead 的 React 根 LICENSE 为 MIT。Konva 的 GitHub 识别有 NOASSERTION，npm 包内 LICENSE 原文为 MIT License 并含版权与许可通知条款。 [React 对应提交的 LICENSE](https://github.com/facebook/react/blob/5c15c1cd3442f28044217703b5625f98c40042ee/LICENSE)',
    table(['候选', '生产安装树中的包', '许可', '包内原文来源'], licenses),
    outside.length ? '**实测** 许可例外 · ' + outside.map(row => row.slice(0, 3).join(' ')).join('、')
      : '**实测** 生产安装树中未发现 MIT、Apache-2.0、ISC、BSD 以外的许可。',
    table(['候选', '范围'], [
      ['C tldraw', '**推测（任务书许可核对）** 5.7.0 使用自家许可，生产使用须取得 License Key，本次不测。'],
      ['Excalidraw', '**推测** 面向白板，和承载大量实时页面板的场景不匹配，本次不测。'],
      ['PixiJS', '**推测** 与 Konva 同属画布图库，本轮不展开。'],
    ]),
    '## 我看到的风险',
    ...weakest,
    ...(heavy300.length === 6 ? ['- **实测** 300 板同时挂 4 个 S1b 重动画页，三家平移和缩放的帧 P95 范围 '
      + fmt(Math.min(...heavy300.map(({ m }) => m.p95))) + '–' + fmt(Math.max(...heavy300.map(({ m }) => m.p95)))
      + ' ms。重动画页的负载是三家共同的风险。'] : []),
    '- **推测** A 在大量 SVG 边或缩略图 DOM 节点同时进入视口时，可能受布局、画布 backing 和 DOM 挂载成本影响。B 在高密度全景需要遍历常驻节点，拖拽时还需要命中图。D 自写手势、键盘语义与撤销栈的长期维护成本待验证。',
    '- **推测** 三家只测本机合成页与同站 iframe，外部 69 板、跨站页面、交互态 iframe 输入与嵌入策略仍待后续验证。实时页 load 后自己的资源与长任务不由画布页独立分摊。',
    '- **推测** 这些结果适用于本探针的裁剪、缓存和视口实现，真实分组密度和真正的截图内容可能改变内存与帧间隔。',
  ].join('\n\n') + '\n';
}
