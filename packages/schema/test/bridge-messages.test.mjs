import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  BRIDGE_CHANNEL,
  BRIDGE_COMMANDS,
  BRIDGE_ENVELOPE_FIELDS,
  BRIDGE_HOST_TYPES,
  BRIDGE_INSPECTION_EVENTS,
  BRIDGE_MESSAGE_CATALOG,
  BRIDGE_PAGE_TYPES,
  isKnownBridgeCommand,
  isKnownBridgeHostType,
  isKnownBridgeInspectionEvent,
  isKnownBridgePageType,
} from '../src/index.mjs';
import * as subpathCatalog from '../src/bridge-messages.mjs';

const repoRoot = fileURLToPath(new URL('../../..', import.meta.url));

function readBridgeSources() {
  const monolith = path.join(repoRoot, 'packages/server/src/bridge.js');
  if (existsSync(monolith)) return [readFileSync(monolith, 'utf8')];
  const modularDir = path.join(repoRoot, 'packages/server/src/bridge');
  return readdirSync(modularDir)
    .filter(file => file.endsWith('.js'))
    .sort()
    .map(file => readFileSync(path.join(modularDir, file), 'utf8'));
}

function collectJsFiles(dir) {
  const files = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) files.push(...collectJsFiles(full));
    else if (entry.isFile() && /\.(?:mjs|js|jsx)$/.test(entry.name)) files.push(full);
  }
  return files;
}

test('[业务] bridge-messages 目录与 @miyoo/schema 导出一致且不可变', () => {
  assert.equal(BRIDGE_CHANNEL, 'miyoo-bridge/1');
  assert.equal(BRIDGE_MESSAGE_CATALOG.channel, BRIDGE_CHANNEL);
  assert.deepEqual(BRIDGE_MESSAGE_CATALOG.envelopeFields, BRIDGE_ENVELOPE_FIELDS);
  assert.ok(Object.isFrozen(BRIDGE_MESSAGE_CATALOG));
  assert.ok(Object.isFrozen(BRIDGE_MESSAGE_CATALOG.commands));
  assert.ok(Object.isFrozen(BRIDGE_MESSAGE_CATALOG.hostMessages));
  assert.ok(Object.isFrozen(BRIDGE_MESSAGE_CATALOG.pageMessages));
  assert.ok(Object.isFrozen(BRIDGE_MESSAGE_CATALOG.inspectionEvents));
  assert.equal(subpathCatalog.BRIDGE_CHANNEL, BRIDGE_CHANNEL);
  assert.deepEqual(subpathCatalog.BRIDGE_COMMANDS, BRIDGE_COMMANDS);

  assert.deepEqual(
    Object.keys(BRIDGE_MESSAGE_CATALOG.hostMessages).sort(),
    Object.values(BRIDGE_HOST_TYPES).sort(),
  );
  assert.deepEqual(
    Object.keys(BRIDGE_MESSAGE_CATALOG.pageMessages).sort(),
    Object.values(BRIDGE_PAGE_TYPES).sort(),
  );
  assert.deepEqual(
    Object.keys(BRIDGE_MESSAGE_CATALOG.commands).sort(),
    Object.values(BRIDGE_COMMANDS).sort(),
  );
  assert.deepEqual(
    Object.keys(BRIDGE_MESSAGE_CATALOG.inspectionEvents).sort(),
    Object.values(BRIDGE_INSPECTION_EVENTS).sort(),
  );

  for (const type of Object.values(BRIDGE_HOST_TYPES)) assert.equal(isKnownBridgeHostType(type), true);
  for (const type of Object.values(BRIDGE_PAGE_TYPES)) assert.equal(isKnownBridgePageType(type), true);
  for (const cmd of Object.values(BRIDGE_COMMANDS)) assert.equal(isKnownBridgeCommand(cmd), true);
  for (const ev of Object.values(BRIDGE_INSPECTION_EVENTS)) assert.equal(isKnownBridgeInspectionEvent(ev), true);
  assert.equal(isKnownBridgeCommand('nonexistent'), false);
  assert.equal(isKnownBridgePageType('nonexistent'), false);
});

test('[业务] 桥侧源码使用的收发消息类型与指令均在目录中登记', () => {
  const sources = readBridgeSources();
  assert.ok(sources.length > 0, '找不到桥源码');
  const combined = sources.join('\n');

  assert.ok(
    combined.includes(BRIDGE_CHANNEL) ||
      (/from\s+['"]@miyoo\/schema\/bridge-messages['"]/.test(combined) && /\bBRIDGE_CHANNEL\b/.test(combined)),
    '桥源码必须包含 BRIDGE_CHANNEL 或等价通道字符串',
  );

  // 1. 提取 signal('...') 与 send({ type: ... }) 发送的消息类型
  const sentPageTypes = new Set();
  for (const src of sources) {
    for (const m of src.matchAll(/\bsignal\(\s*['"]([^'"]+)['"]/g)) sentPageTypes.add(m[1]);
    for (const m of src.matchAll(/\bsignal\(\s*BRIDGE_PAGE_TYPES\.([A-Z0-9_]+)/g)) {
      assert.ok(Object.hasOwn(BRIDGE_PAGE_TYPES, m[1]), `未知 BRIDGE_PAGE_TYPES 键：${m[1]}`);
      sentPageTypes.add(BRIDGE_PAGE_TYPES[m[1]]);
    }
    for (const m of src.matchAll(/\bsend\(\s*\{\s*type:\s*['"]([^'"]+)['"]/g)) sentPageTypes.add(m[1]);
    for (const m of src.matchAll(/\bsend\(\s*\{\s*type:\s*BRIDGE_PAGE_TYPES\.([A-Z0-9_]+)/g)) {
      assert.ok(Object.hasOwn(BRIDGE_PAGE_TYPES, m[1]), `未知 BRIDGE_PAGE_TYPES 键：${m[1]}`);
      sentPageTypes.add(BRIDGE_PAGE_TYPES[m[1]]);
    }
  }
  const expectedBridgeSent = Object.entries(BRIDGE_MESSAGE_CATALOG.pageMessages)
    .filter(([, meta]) => meta.sender === 'bridge')
    .map(([type]) => type)
    .sort();
  assert.deepEqual([...sentPageTypes].sort(), expectedBridgeSent);

  // 2. 提取 commands 注册表中的全部指令名（含字面量键、简写属性、async 方法与 [BRIDGE_COMMANDS.X] 计算属性键）
  const commandNames = new Set();
  const commandsMatch = /^([ \t]*)(?:export\s+)?(?:const|function\s+createCommands)\b[^\n]*?\bcommands\s*=\s*\{([\s\S]*?)\n\1\};|^([ \t]*)const\s+commands\s*=\s*\{([\s\S]*?)\n\3\};/m.exec(combined);
  const cmdIndent = commandsMatch?.[1] ?? commandsMatch?.[3] ?? '';
  const cmdBody = commandsMatch?.[2] ?? commandsMatch?.[4];
  assert.ok(cmdBody, '未找到桥 commands 定义');
  const memberPrefix = cmdIndent + '  ';
  for (const line of cmdBody.split('\n')) {
    if (!line.startsWith(memberPrefix) || /^[\t ]/.test(line.slice(memberPrefix.length))) continue;
    const trimmed = line.slice(memberPrefix.length).trim();
    if (!trimmed || trimmed.startsWith('//') || trimmed.startsWith('}')) continue;
    const computed = /^\[BRIDGE_COMMANDS\.([A-Z0-9_]+)\]/.exec(trimmed);
    if (computed) {
      assert.ok(Object.hasOwn(BRIDGE_COMMANDS, computed[1]), `未知 BRIDGE_COMMANDS 键：${computed[1]}`);
      commandNames.add(BRIDGE_COMMANDS[computed[1]]);
      continue;
    }
    const named = /^(?:async\s+)?(?:'([^']+)'|"([^"]+)"|([A-Za-z][A-Za-z0-9]*))\s*(?:\(|:|,|$)/.exec(trimmed);
    if (named) commandNames.add(named[1] || named[2] || named[3]);
  }
  assert.deepEqual([...commandNames].sort(), Object.values(BRIDGE_COMMANDS).sort());

  // 3. 核对 nestedPost / nestedRequest / viaNested 指令全部在目录登记且标注了 nestedMode
  for (const m of combined.matchAll(/\b(?:nestedPost|nestedRequest)\(\s*[^,]+,\s*(?:'([^']+)'|BRIDGE_COMMANDS\.([A-Z0-9_]+))/g)) {
    const cmd = m[1] ?? BRIDGE_COMMANDS[m[2]];
    assert.ok(isKnownBridgeCommand(cmd), `嵌套通信指令未在目录登记：${cmd}`);
    assert.notEqual(BRIDGE_MESSAGE_CATALOG.commands[cmd].nestedMode, 'none', `${cmd} 应登记嵌套转发模式`);
  }
  for (const m of combined.matchAll(/\bviaNested\(\s*(?:'([^']+)'|BRIDGE_COMMANDS\.([A-Z0-9_]+))/g)) {
    const cmd = m[1] ?? BRIDGE_COMMANDS[m[2]];
    assert.ok(isKnownBridgeCommand(cmd), `viaNested 指令未在目录登记：${cmd}`);
    assert.equal(BRIDGE_MESSAGE_CATALOG.commands[cmd].nestedMode, 'viaNested');
  }

  // 4. 核对 data.type === 检查的宿主机与嵌套帧消息类型
  for (const m of combined.matchAll(/\bdata\.type\s*(?:===|!==)\s*(?:'([^']+)'|BRIDGE_(?:HOST|PAGE)_TYPES\.([A-Z0-9_]+))/g)) {
    const type = m[1] ?? BRIDGE_HOST_TYPES[m[2]] ?? BRIDGE_PAGE_TYPES[m[2]];
    assert.ok(isKnownBridgeHostType(type) || isKnownBridgePageType(type), `桥接收了未登记消息类型：${type}`);
  }
});

test('[业务] frame-loader、board-snapshots 与画板侧引用的消息类型及指令均在目录中登记', () => {
  const loaderText = readFileSync(path.join(repoRoot, 'packages/server/src/frame-loader.mjs'), 'utf8');
  assert.ok(loaderText.includes(`'${BRIDGE_CHANNEL}'`));
  for (const meta of Object.entries(BRIDGE_MESSAGE_CATALOG.pageMessages).filter(([, info]) => info.sender === 'loader')) {
    assert.ok(loaderText.includes(`'${meta[0]}'`), `frame-loader.mjs 缺少消息类型：${meta[0]}`);
  }

  const snapshotText = readFileSync(path.join(repoRoot, 'packages/server/src/board-snapshots.mjs'), 'utf8');
  assert.ok(snapshotText.includes(`'${BRIDGE_CHANNEL}'`));
  for (const type of [BRIDGE_PAGE_TYPES.BOARD_REQUEST, BRIDGE_PAGE_TYPES.NESTED_RELEASE, BRIDGE_PAGE_TYPES.HELLO, BRIDGE_PAGE_TYPES.PAGEHIDE, BRIDGE_PAGE_TYPES.STATE]) {
    assert.ok(snapshotText.includes(`'${type}'`), `board-snapshots.mjs 缺少消息类型：${type}`);
  }
  assert.ok(snapshotText.includes(`'${BRIDGE_HOST_TYPES.INIT}'`));
  assert.ok(snapshotText.includes(`'${BRIDGE_HOST_TYPES.REQUEST}'`));
  assert.ok(snapshotText.includes(`'${BRIDGE_COMMANDS.SET_THEME}'`));

  const canvasSrcDir = path.join(repoRoot, 'packages/canvas/src');
  const canvasFiles = collectJsFiles(canvasSrcDir);
  const usedRequests = new Set();
  for (const file of canvasFiles) {
    const text = readFileSync(file, 'utf8');
    // 禁止画板侧绕过目录硬编码指令名或通道名（route-recovery/style-drafts 等直接调用点）
    for (const m of text.matchAll(/\b(?:request|sendRequest|broadcastBridgeCommand)(?:\?\.)?\(\s*(?:bridges\s*,\s*)?['"]([^'"]+)['"]/g)) {
      assert.fail(`${path.relative(repoRoot, file)} 直接硬编码了请求指令 '${m[1]}'，请改用 BRIDGE_COMMANDS`);
    }
    for (const m of text.matchAll(/\b(?:request|sendRequest|broadcastBridgeCommand)(?:\?\.)?\(\s*(?:bridges\s*,\s*)?BRIDGE_COMMANDS\.([A-Z0-9_]+)/g)) {
      assert.ok(Object.hasOwn(BRIDGE_COMMANDS, m[1]), `画板使用了未知 BRIDGE_COMMANDS.${m[1]}`);
      usedRequests.add(BRIDGE_COMMANDS[m[1]]);
    }
    for (const m of text.matchAll(/\bBRIDGE_HOST_TYPES\.([A-Z0-9_]+)/g)) {
      assert.ok(Object.hasOwn(BRIDGE_HOST_TYPES, m[1]), `画板使用了未知 BRIDGE_HOST_TYPES.${m[1]}`);
    }
    for (const m of text.matchAll(/\bBRIDGE_PAGE_TYPES\.([A-Z0-9_]+)/g)) {
      assert.ok(Object.hasOwn(BRIDGE_PAGE_TYPES, m[1]), `画板使用了未知 BRIDGE_PAGE_TYPES.${m[1]}`);
    }
    for (const m of text.matchAll(/\bBRIDGE_INSPECTION_EVENTS\.([A-Z0-9_]+)/g)) {
      assert.ok(Object.hasOwn(BRIDGE_INSPECTION_EVENTS, m[1]), `画板使用了未知 BRIDGE_INSPECTION_EVENTS.${m[1]}`);
    }
  }
  assert.ok(usedRequests.size >= 15, `画板侧通过 BRIDGE_COMMANDS 发起的指令数量过少：${usedRequests.size}`);

  const boardBridgeText = readFileSync(path.join(repoRoot, 'packages/canvas/src/board/board-bridge.jsx'), 'utf8');
  assert.match(boardBridgeText, /from '@miyoo\/schema\/bridge-messages'/);
  assert.doesNotMatch(boardBridgeText, /'miyoo-bridge\/1'/);
  // 核对 board-bridge.jsx 的 safeAreaUpdate 字段与目录登记一致
  const safeAreaFields = BRIDGE_MESSAGE_CATALOG.hostMessages[BRIDGE_HOST_TYPES.SAFE_AREA_UPDATE].fields;
  for (const field of ['safeArea', 'isPc', 'theme', 'stackEnabled', 'hasStackParent', 'themeParam', 'deviceSafeArea', 'clientType', 'version']) {
    assert.ok(safeAreaFields.includes(field), `目录缺少 safeAreaUpdate 字段：${field}`);
  }
});

test('[业务] 首层返回边界事件登记为页面桥发出的无字段消息', () => {
  assert.equal(BRIDGE_PAGE_TYPES.BACK_BOUNDARY, 'back-boundary');
  assert.equal(isKnownBridgePageType('back-boundary'), true);
  assert.deepEqual(BRIDGE_MESSAGE_CATALOG.pageMessages[BRIDGE_PAGE_TYPES.BACK_BOUNDARY], {
    direction: 'page->host',
    sender: 'bridge',
    envelopeAuth: true,
    fields: [],
    nestedForwarding: false,
  });
});
