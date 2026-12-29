#!/usr/bin/env node
/**
 * Bridge postMessage 协议静态契约门禁。
 * 校验桥源码、frame-loader、board-snapshots 与画板侧对 BRIDGE_CHANNEL、消息类型与指令的引用全部登记在 @miyoo/schema 目录中。
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  BRIDGE_CHANNEL,
  BRIDGE_COMMANDS,
  BRIDGE_HOST_TYPES,
  BRIDGE_INSPECTION_EVENTS,
  BRIDGE_MESSAGE_CATALOG,
  BRIDGE_PAGE_TYPES,
  isKnownBridgeCommand,
  isKnownBridgeHostType,
  isKnownBridgePageType,
} from '../packages/schema/src/bridge-messages.mjs';

const defaultRepoRoot = fileURLToPath(new URL('..', import.meta.url));

function readBridgeSources(rootDir) {
  const monolith = path.join(rootDir, 'packages/server/src/bridge.js');
  if (existsSync(monolith)) return [readFileSync(monolith, 'utf8')];
  const modularDir = path.join(rootDir, 'packages/server/src/bridge');
  if (!existsSync(modularDir)) return [];
  return readdirSync(modularDir)
    .filter(file => file.endsWith('.js'))
    .sort()
    .map(file => readFileSync(path.join(modularDir, file), 'utf8'));
}

function collectJsFiles(dir) {
  if (!existsSync(dir)) return [];
  const files = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) files.push(...collectJsFiles(full));
    else if (entry.isFile() && /\.(?:mjs|js|jsx)$/.test(entry.name)) files.push(full);
  }
  return files;
}

function sameSortedSet(actual, expected) {
  if (actual.length !== expected.length) return false;
  return actual.every((item, idx) => item === expected[idx]);
}

function collectSentPageTypes(sources, errors) {
  const sentPageTypes = new Set();
  for (const src of sources) {
    for (const m of src.matchAll(/\bsignal\(\s*['"]([^'"]+)['"]/g)) sentPageTypes.add(m[1]);
    for (const m of src.matchAll(/\bsignal\(\s*BRIDGE_PAGE_TYPES\.([A-Z0-9_]+)/g)) {
      if (!Object.hasOwn(BRIDGE_PAGE_TYPES, m[1])) errors.push(`未知 BRIDGE_PAGE_TYPES 键：${m[1]}`);
      else sentPageTypes.add(BRIDGE_PAGE_TYPES[m[1]]);
    }
    for (const m of src.matchAll(/\bsend\(\s*\{\s*type:\s*['"]([^'"]+)['"]/g)) sentPageTypes.add(m[1]);
    for (const m of src.matchAll(/\bsend\(\s*\{\s*type:\s*BRIDGE_PAGE_TYPES\.([A-Z0-9_]+)/g)) {
      if (!Object.hasOwn(BRIDGE_PAGE_TYPES, m[1])) errors.push(`未知 BRIDGE_PAGE_TYPES 键：${m[1]}`);
      else sentPageTypes.add(BRIDGE_PAGE_TYPES[m[1]]);
    }
  }
  return sentPageTypes;
}

function collectBridgeCommands(combined, errors) {
  const commandNames = new Set();
  const commandsMatch =
    /^([ \t]*)(?:export\s+)?(?:const|function\s+createCommands)\b[^\n]*?\bcommands\s*=\s*\{([\s\S]*?)\n\1\};|^([ \t]*)const\s+commands\s*=\s*\{([\s\S]*?)\n\3\};/m.exec(
      combined,
    );
  const cmdIndent = commandsMatch?.[1] ?? commandsMatch?.[3] ?? '';
  const cmdBody = commandsMatch?.[2] ?? commandsMatch?.[4];
  if (!cmdBody) {
    errors.push('未找到桥 commands 定义');
    return commandNames;
  }
  const memberPrefix = cmdIndent + '  ';
  for (const line of cmdBody.split('\n')) {
    if (!line.startsWith(memberPrefix) || /^[\t ]/.test(line.slice(memberPrefix.length))) continue;
    const trimmed = line.slice(memberPrefix.length).trim();
    if (!trimmed || trimmed.startsWith('//') || trimmed.startsWith('}')) continue;
    const computed = /^\[BRIDGE_COMMANDS\.([A-Z0-9_]+)\]/.exec(trimmed);
    if (computed) {
      if (!Object.hasOwn(BRIDGE_COMMANDS, computed[1])) errors.push(`未知 BRIDGE_COMMANDS 键：${computed[1]}`);
      else commandNames.add(BRIDGE_COMMANDS[computed[1]]);
      continue;
    }
    const named = /^(?:async\s+)?(?:'([^']+)'|"([^"]+)"|([A-Za-z][A-Za-z0-9]*))\s*(?:\(|:|,|$)/.exec(trimmed);
    if (named) commandNames.add(named[1] || named[2] || named[3]);
  }
  return commandNames;
}

function checkBridgeSources(rootDir, errors) {
  const sources = readBridgeSources(rootDir);
  if (sources.length === 0) {
    errors.push('找不到桥源码（packages/server/src/bridge.js 或 packages/server/src/bridge/*.js）');
    return;
  }
  const combined = sources.join('\n');
  const hasChannel =
    combined.includes(BRIDGE_CHANNEL) ||
    (/from\s+['"]@miyoo\/schema\/bridge-messages['"]/.test(combined) && /\bBRIDGE_CHANNEL\b/.test(combined));
  if (!hasChannel) errors.push('桥源码必须包含 BRIDGE_CHANNEL 或等价通道字符串');

  const sentPageTypes = [...collectSentPageTypes(sources, errors)].sort();
  const expectedBridgeSent = Object.entries(BRIDGE_MESSAGE_CATALOG.pageMessages)
    .filter(([, meta]) => meta.sender === 'bridge')
    .map(([type]) => type)
    .sort();
  if (!sameSortedSet(sentPageTypes, expectedBridgeSent)) {
    const extra = sentPageTypes.filter(t => !expectedBridgeSent.includes(t));
    const missing = expectedBridgeSent.filter(t => !sentPageTypes.includes(t));
    errors.push(`桥发送消息类型与目录不一致（多余: ${extra.join(',') || '无'}；缺失: ${missing.join(',') || '无'}）`);
  }

  const commandNames = [...collectBridgeCommands(combined, errors)].sort();
  const expectedCommands = Object.values(BRIDGE_COMMANDS).sort();
  if (commandNames.length > 0 && !sameSortedSet(commandNames, expectedCommands)) {
    const extra = commandNames.filter(c => !expectedCommands.includes(c));
    const missing = expectedCommands.filter(c => !commandNames.includes(c));
    errors.push(`桥 commands 注册表与目录不一致（多余: ${extra.join(',') || '无'}；缺失: ${missing.join(',') || '无'}）`);
  }

  for (const m of combined.matchAll(/\b(?:nestedPost|nestedRequest)\(\s*[^,]+,\s*(?:'([^']+)'|BRIDGE_COMMANDS\.([A-Z0-9_]+))/g)) {
    const cmd = m[1] ?? BRIDGE_COMMANDS[m[2]];
    if (!isKnownBridgeCommand(cmd)) errors.push(`嵌套通信指令未在目录登记：${cmd}`);
    else if (BRIDGE_MESSAGE_CATALOG.commands[cmd].nestedMode === 'none') errors.push(`${cmd} 应登记嵌套转发模式`);
  }
  for (const m of combined.matchAll(/\bviaNested\(\s*(?:'([^']+)'|BRIDGE_COMMANDS\.([A-Z0-9_]+))/g)) {
    const cmd = m[1] ?? BRIDGE_COMMANDS[m[2]];
    if (!isKnownBridgeCommand(cmd)) errors.push(`viaNested 指令未在目录登记：${cmd}`);
    else if (BRIDGE_MESSAGE_CATALOG.commands[cmd].nestedMode !== 'viaNested') {
      errors.push(`${cmd} 的 nestedMode 应为 viaNested`);
    }
  }
  for (const m of combined.matchAll(/\bdata\.type\s*(?:===|!==)\s*(?:'([^']+)'|BRIDGE_(?:HOST|PAGE)_TYPES\.([A-Z0-9_]+))/g)) {
    const type = m[1] ?? BRIDGE_HOST_TYPES[m[2]] ?? BRIDGE_PAGE_TYPES[m[2]];
    if (!isKnownBridgeHostType(type) && !isKnownBridgePageType(type)) {
      errors.push(`桥接收了未登记消息类型：${type}`);
    }
  }
}

function checkServerConsumers(rootDir, errors) {
  const loaderPath = path.join(rootDir, 'packages/server/src/frame-loader.mjs');
  if (!existsSync(loaderPath)) {
    errors.push('缺少 packages/server/src/frame-loader.mjs');
  } else {
    const loaderText = readFileSync(loaderPath, 'utf8');
    if (!loaderText.includes(`'${BRIDGE_CHANNEL}'`)) errors.push('frame-loader.mjs 缺少 BRIDGE_CHANNEL');
    for (const [type] of Object.entries(BRIDGE_MESSAGE_CATALOG.pageMessages).filter(([, info]) => info.sender === 'loader')) {
      if (!loaderText.includes(`'${type}'`)) errors.push(`frame-loader.mjs 缺少消息类型：${type}`);
    }
  }

  const snapshotPath = path.join(rootDir, 'packages/server/src/board-snapshots.mjs');
  if (!existsSync(snapshotPath)) {
    errors.push('缺少 packages/server/src/board-snapshots.mjs');
  } else {
    const snapshotText = readFileSync(snapshotPath, 'utf8');
    if (!snapshotText.includes(`'${BRIDGE_CHANNEL}'`)) errors.push('board-snapshots.mjs 缺少 BRIDGE_CHANNEL');
    for (const type of [
      BRIDGE_PAGE_TYPES.BOARD_REQUEST,
      BRIDGE_PAGE_TYPES.NESTED_RELEASE,
      BRIDGE_PAGE_TYPES.HELLO,
      BRIDGE_PAGE_TYPES.PAGEHIDE,
      BRIDGE_PAGE_TYPES.STATE,
      BRIDGE_HOST_TYPES.INIT,
      BRIDGE_HOST_TYPES.REQUEST,
      BRIDGE_COMMANDS.SET_THEME,
    ]) {
      if (!snapshotText.includes(`'${type}'`)) errors.push(`board-snapshots.mjs 缺少消息/指令：${type}`);
    }
  }
}

function checkCanvasConsumers(rootDir, errors) {
  const canvasSrcDir = path.join(rootDir, 'packages/canvas/src');
  const canvasFiles = collectJsFiles(canvasSrcDir);
  const usedRequests = new Set();
  for (const file of canvasFiles) {
    const text = readFileSync(file, 'utf8');
    const rel = path.relative(rootDir, file).replaceAll('\\', '/');
    for (const m of text.matchAll(/\b(?:request|sendRequest|broadcastBridgeCommand)(?:\?\.)?\(\s*(?:bridges\s*,\s*)?['"]([^'"]+)['"]/g)) {
      errors.push(`${rel} 直接硬编码了请求指令 '${m[1]}'，请改用 BRIDGE_COMMANDS`);
    }
    for (const m of text.matchAll(/\b(?:request|sendRequest|broadcastBridgeCommand)(?:\?\.)?\(\s*(?:bridges\s*,\s*)?BRIDGE_COMMANDS\.([A-Z0-9_]+)/g)) {
      if (!Object.hasOwn(BRIDGE_COMMANDS, m[1])) errors.push(`${rel} 使用了未知 BRIDGE_COMMANDS.${m[1]}`);
      else usedRequests.add(BRIDGE_COMMANDS[m[1]]);
    }
    for (const m of text.matchAll(/\bBRIDGE_HOST_TYPES\.([A-Z0-9_]+)/g)) {
      if (!Object.hasOwn(BRIDGE_HOST_TYPES, m[1])) errors.push(`${rel} 使用了未知 BRIDGE_HOST_TYPES.${m[1]}`);
    }
    for (const m of text.matchAll(/\bBRIDGE_PAGE_TYPES\.([A-Z0-9_]+)/g)) {
      if (!Object.hasOwn(BRIDGE_PAGE_TYPES, m[1])) errors.push(`${rel} 使用了未知 BRIDGE_PAGE_TYPES.${m[1]}`);
    }
    for (const m of text.matchAll(/\bBRIDGE_INSPECTION_EVENTS\.([A-Z0-9_]+)/g)) {
      if (!Object.hasOwn(BRIDGE_INSPECTION_EVENTS, m[1])) errors.push(`${rel} 使用了未知 BRIDGE_INSPECTION_EVENTS.${m[1]}`);
    }
  }
  if (usedRequests.size < 15) {
    errors.push(`画板侧通过 BRIDGE_COMMANDS 发起的指令数量过少：${usedRequests.size}`);
  }

  const boardBridgePath = path.join(rootDir, 'packages/canvas/src/board/board-bridge.jsx');
  if (!existsSync(boardBridgePath)) {
    errors.push('缺少 packages/canvas/src/board/board-bridge.jsx');
  } else {
    const boardBridgeText = readFileSync(boardBridgePath, 'utf8');
    if (!/from '@miyoo\/schema\/bridge-messages'/.test(boardBridgeText)) {
      errors.push('board-bridge.jsx 必须从 @miyoo/schema/bridge-messages 导入协议常量');
    }
    if (boardBridgeText.includes(`'${BRIDGE_CHANNEL}'`)) {
      errors.push(`board-bridge.jsx 禁止硬编码通道字符串 '${BRIDGE_CHANNEL}'`);
    }
  }
  return { canvasFileCount: canvasFiles.length, usedRequestCount: usedRequests.size };
}

export function checkBridgeContract(rootDir = defaultRepoRoot) {
  const absRoot = path.resolve(rootDir);
  const errors = [];
  checkBridgeSources(absRoot, errors);
  checkServerConsumers(absRoot, errors);
  const stats = checkCanvasConsumers(absRoot, errors);
  return { ok: errors.length === 0, errors, stats };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const target = process.argv[2] ?? defaultRepoRoot;
  const result = checkBridgeContract(target);
  if (!result.ok) {
    console.error(`[bridge-contract] 失败（${result.errors.length} 项）：`);
    for (const err of result.errors) console.error('  -', err);
    process.exitCode = 1;
  } else {
    console.log(
      `[bridge-contract] 实测通过：扫描 ${result.stats.canvasFileCount} 个画板源码文件，命中 ${result.stats.usedRequestCount} 项 BRIDGE_COMMANDS，0 违例`,
    );
  }
}
