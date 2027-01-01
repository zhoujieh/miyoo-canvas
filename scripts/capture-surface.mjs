#!/usr/bin/env node
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { isMainEntry } from '../packages/server/src/domains/kernel/runtime-utils.mjs';
import { parseAutoUiTreeInput, stageSnapshotAsset } from '../packages/server/src/domains/surfaces/surface-capture.mjs';
import { createCanvasTools, resolveMcpServerTarget } from '../packages/mcp/src/server.mjs';

const HELP_TEXT = `用法：npm run capture -- [选项]

选项：
  --probe                     探测本机已启动的 iOS 模拟器、Android adb、HarmonyOS hdc 与小程序工程
  --platform <type>           ios | android | harmony | miniapp
  --project <dir>             目标项目目录（默认当前目录）
  --profile <dir>             可选本机 profile 目录
  --board-id <id>             画板 ID（省略则按平台与页面自动生成）
  --title <text>              画板标题
  --parent <id>               目标左侧场景 ID
  --parent-title <text>       新建场景标题
  --after <id>                紧跟指定画板右侧落位
  --device <preset>           设备预设名（如 iphone-15-pro、pixel-8）
  --device-id <id>            模拟器 UDID 或 adb / hdc 设备序列号
  --app-id <id>               应用 ID / 包名 / 小程序 AppID
  --route <route>             原生页面路由
  --screenshot <file>         从本地 PNG/JPEG/WebP 导入截图到项目 canvas/assets/
  --tree <file>               从本地 XML/JSON 导入控件树（UiNodeTree / uiautomator / uitest / idb）
  --miniapp-dir <dir>         小程序目录（相对项目根目录）
  --page <entryPath>          小程序页面路径（如 pages/home/index）
  --service <id>              小程序活页接入的已登记服务 ID
  --path <path>               小程序活页服务相对路径（以 / 开头）
  --url <httpUrl>             小程序活页直连地址
  --json                      以 JSON 输出结果
  --help                      显示帮助
`;

function platformToMode(platform) {
  const lower = String(platform ?? '').trim().toLowerCase();
  if (lower === 'ios' || lower === 'ios-simulator') return 'ios-simulator';
  if (lower === 'android' || lower === 'android-adb') return 'android-adb';
  if (lower === 'harmony' || lower === 'harmonyos' || lower === 'ohos' || lower === 'harmony-hdc') return 'harmony-hdc';
  if (lower === 'miniapp' || lower === 'wxa' || lower === 'mp') return 'miniapp';
  throw new Error(`不支持的 --platform 参数：${platform}（可选 ios / android / harmony / miniapp）`);
}

function makeFallbackBoardId(platform, routeOrPage) {
  const prefix = platform === 'miniapp' ? 'mp' : platform.slice(0, 8);
  const slug = String(routeOrPage || 'page').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 44);
  return `${prefix}-${slug || 'page'}`;
}

export async function runCaptureCli(argv = process.argv.slice(2), deps = {}) {
  const { values } = parseArgs({
    args: argv,
    options: {
      probe: { type: 'boolean', default: false },
      platform: { type: 'string' },
      project: { type: 'string' },
      profile: { type: 'string' },
      'board-id': { type: 'string' },
      title: { type: 'string' },
      parent: { type: 'string' },
      'parent-title': { type: 'string' },
      after: { type: 'string' },
      device: { type: 'string' },
      'device-id': { type: 'string' },
      'app-id': { type: 'string' },
      route: { type: 'string' },
      screenshot: { type: 'string' },
      tree: { type: 'string' },
      'miniapp-dir': { type: 'string' },
      page: { type: 'string' },
      service: { type: 'string' },
      path: { type: 'string' },
      url: { type: 'string' },
      json: { type: 'boolean', default: false },
      help: { type: 'boolean', default: false },
    },
  });

  if (values.help) {
    return { exitCode: 0, text: HELP_TEXT };
  }

  const projectDir = path.resolve(values.project || process.cwd());
  const resolveTarget = deps.resolveTarget ?? resolveMcpServerTarget;
  const createTools = deps.createTools ?? createCanvasTools;
  const target = await resolveTarget({ project: projectDir, profile: values.profile });
  const callTool = createTools({
    project: target.project ?? projectDir,
    server: target.server,
    profile: target.profileDir ?? target.profile ?? values.profile,
    miyooHomeDir: target.miyooHomeDir,
  });

  let result;
  if (values.probe || !values.platform) {
    result = await callTool('miyoo_capture_surface', {
      mode: 'probe',
      ...(values['miniapp-dir'] ? { miniappDir: values['miniapp-dir'] } : {}),
    });
  } else {
    const mode = platformToMode(values.platform);
    const boardId = values['board-id'] || makeFallbackBoardId(values.platform.toLowerCase(), values.page || values.route || 'page');
    let snapshotSrc;
    if (values.screenshot) {
      const imageBuffer = await readFile(path.resolve(values.screenshot));
      const staged = await stageSnapshotAsset({ projectDir, assetBasename: boardId, imageBuffer });
      snapshotSrc = staged.snapshotSrc;
    }
    let uiTree;
    if (values.tree) {
      const rawTree = await readFile(path.resolve(values.tree), 'utf8');
      uiTree = parseAutoUiTreeInput(rawTree, {
        surfaceKind: mode === 'miniapp' ? 'miniapp' : 'native-app',
        platform: mode === 'miniapp' ? undefined : mode.split('-')[0],
      });
    }

    if (snapshotSrc && mode !== 'miniapp') {
      const platform = mode === 'ios-simulator' ? 'ios' : mode === 'android-adb' ? 'android' : 'harmony';
      result = await callTool('miyoo_upsert_board', {
        boardId,
        title: values.title || values.route || boardId,
        ...(values.parent ? { parent: values.parent } : { parent: 'native-surfaces', parentTitle: values['parent-title'] || '原生客户端' }),
        ...(values.after ? { after: values.after } : {}),
        device: values.device || (platform === 'android' ? 'pixel-8' : 'iphone-15-pro'),
        source: {
          kind: 'native-app',
          platform,
          route: values.route || '/',
          ...(values['app-id'] ? { appId: values['app-id'] } : {}),
          snapshotSrc,
          ...(uiTree ? { uiTree } : {}),
        },
        'x-agent-status': 'ready',
      });
      result = { ok: true, mode, imported: true, ...result };
    } else {
      result = await callTool('miyoo_capture_surface', {
        mode,
        boardId,
        ...(values.title ? { title: values.title } : {}),
        ...(values.parent ? { parent: values.parent } : {}),
        ...(values['parent-title'] ? { parentTitle: values['parent-title'] } : {}),
        ...(values.after ? { after: values.after } : {}),
        ...(values.device ? { device: values.device } : {}),
        ...(values['device-id'] ? { deviceId: values['device-id'] } : {}),
        ...(values['app-id'] ? { appId: values['app-id'] } : {}),
        ...(values.route ? { route: values.route } : {}),
        ...(values['miniapp-dir'] ? { miniappDir: values['miniapp-dir'] } : {}),
        ...(values.page ? { entryPath: values.page } : {}),
        ...(values.service ? { service: values.service } : {}),
        ...(values.path ? { path: values.path } : {}),
        ...(values.url ? { url: values.url } : {}),
        ...(snapshotSrc ? { snapshotSrc } : {}),
        ...(uiTree ? { uiTree } : {}),
      });
    }
  }

  if (values.json) return { exitCode: 0, text: JSON.stringify(result, null, 2) + '\n', result };
  if (result.mode === 'probe') {
    const lines = [
      `iOS 已启动模拟器：${result.ios?.booted?.length ?? 0} 台（idb：${result.ios?.hasIdb ? '已安装' : '未安装'}）`,
      `Android 已连接设备：${result.android?.devices?.length ?? 0} 台`,
      `HarmonyOS 已连接设备：${result.harmony?.devices?.length ?? 0} 台`,
      `小程序工程：${result.miniapp?.detected ? `已识别（${result.miniapp.pageCount} 页）` : '未检测到'}`,
    ];
    return { exitCode: 0, text: lines.join('\n') + '\n', result };
  }
  const summary = [
    `已上墙画板：${result.board?.id ?? '-'}（${result.board?.title ?? '-'}）`,
    `模式：${result.mode}${result.capsuleCollisions?.hasCollisions ? ` · 胶囊禁区遮挡 ${result.capsuleCollisions.count} 个控件` : ''}`,
    ...(result.captureMeta?.note ? [`说明：${result.captureMeta.note}`] : []),
  ];
  return { exitCode: 0, text: summary.join('\n') + '\n', result };
}

if (isMainEntry(import.meta.url)) {
  runCaptureCli()
    .then(out => {
      process.stdout.write(out.text);
      process.exitCode = out.exitCode;
    })
    .catch(error => {
      console.error(error?.message || String(error));
      process.exitCode = 1;
    });
}
