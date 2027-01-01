#!/usr/bin/env node
/**
 * Bridge postMessage 协议静态契约门禁（TypeScript AST 版）。
 * 校验桥源码、frame-loader、board-snapshots 与画板侧对 BRIDGE_CHANNEL、消息类型、
 * 顶层载荷字段、`nestedMode: 'viaNested'` 转发链与指令的引用全部与 @miyoo/schema 目录一致。
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';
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
  isKnownBridgePageType,
} from '../packages/schema/src/bridge-messages.mjs';

const defaultRepoRoot = fileURLToPath(new URL('..', import.meta.url));
const ENVELOPE_FIELD_SET = new Set(BRIDGE_ENVELOPE_FIELDS);

function readBridgeSources(rootDir) {
  const monolith = path.join(rootDir, 'packages/server/src/bridge.js');
  if (existsSync(monolith)) {
    const source = readFileSync(monolith, 'utf8');
    return [{
      file: 'bridge.js',
      source,
      sf: ts.createSourceFile('bridge.js', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS),
    }];
  }
  const modularDir = path.join(rootDir, 'packages/server/src/bridge');
  if (!existsSync(modularDir)) return [];
  return readdirSync(modularDir)
    .filter(file => file.endsWith('.js'))
    .sort()
    .map(file => {
      const source = readFileSync(path.join(modularDir, file), 'utf8');
      return {
        file,
        source,
        sf: ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS),
      };
    });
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

function getCalleeName(expr) {
  if (ts.isIdentifier(expr)) return expr.text;
  if (ts.isPropertyAccessExpression(expr)) return expr.name.text;
  return '';
}

function resolveCatalogEnumExpr(expr, enumObj, enumName, errors) {
  if (!expr) return null;
  if (ts.isStringLiteral(expr) || ts.isNoSubstitutionTemplateLiteral(expr)) {
    return expr.text;
  }
  if (
    ts.isPropertyAccessExpression(expr)
    && ts.isIdentifier(expr.expression)
    && expr.expression.text === enumName
  ) {
    const key = expr.name.text;
    if (!Object.hasOwn(enumObj, key)) {
      errors.push(`未知 ${enumName} 键：${key}`);
      return null;
    }
    return enumObj[key];
  }
  return null;
}

function extractObjectLiteralKeys(objLit) {
  const keys = [];
  const collectSpreadExpr = expr => {
    if (!expr) return;
    if (ts.isParenthesizedExpression(expr)) {
      collectSpreadExpr(expr.expression);
      return;
    }
    if (ts.isObjectLiteralExpression(expr)) {
      keys.push(...extractObjectLiteralKeys(expr));
      return;
    }
    if (ts.isConditionalExpression(expr)) {
      collectSpreadExpr(expr.whenTrue);
      collectSpreadExpr(expr.whenFalse);
      return;
    }
    if (
      ts.isBinaryExpression(expr)
      && (expr.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken
        || expr.operatorToken.kind === ts.SyntaxKind.BarBarToken)
    ) {
      collectSpreadExpr(expr.right);
    }
  };

  for (const prop of objLit.properties) {
    if (ts.isPropertyAssignment(prop) || ts.isShorthandPropertyAssignment(prop)) {
      const name = prop.name;
      if (ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNumericLiteral(name)) {
        keys.push(name.text);
      }
    } else if (ts.isSpreadAssignment(prop)) {
      collectSpreadExpr(prop.expression);
    }
  }
  return keys;
}

function validatePayloadFields(file, calleeLabel, msgType, objLit, errors) {
  const spec = BRIDGE_MESSAGE_CATALOG.pageMessages[msgType];
  if (!spec) return;
  const allowed = new Set([...ENVELOPE_FIELD_SET, ...spec.fields]);
  const keys = extractObjectLiteralKeys(objLit);
  for (const key of keys) {
    if (!allowed.has(key)) {
      errors.push(
        `[消息字段越界] ${file} 中 ${calleeLabel}('${msgType}') 包含未登记顶层字段 '${key}'（契约允许：${spec.fields.join(', ') || '无'}）`,
      );
    }
  }
}

function collectSentMessagesAndValidateFieldsAst(parsedFiles, errors) {
  const sentPageTypes = new Set();
  for (const { file, sf } of parsedFiles) {
    const visit = node => {
      if (ts.isCallExpression(node)) {
        const callee = getCalleeName(node.expression);
        if (callee === 'signal' && node.arguments.length >= 1) {
          const msgType = resolveCatalogEnumExpr(node.arguments[0], BRIDGE_PAGE_TYPES, 'BRIDGE_PAGE_TYPES', errors);
          if (msgType) {
            sentPageTypes.add(msgType);
            if (node.arguments.length >= 2 && ts.isObjectLiteralExpression(node.arguments[1])) {
              validatePayloadFields(file, 'signal', msgType, node.arguments[1], errors);
            }
          }
        } else if (callee === 'send' && node.arguments.length >= 1 && ts.isObjectLiteralExpression(node.arguments[0])) {
          const objLit = node.arguments[0];
          const typeProp = objLit.properties.find(
            prop => ts.isPropertyAssignment(prop)
              && (ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name))
              && prop.name.text === 'type',
          );
          if (typeProp && ts.isPropertyAssignment(typeProp)) {
            const msgType = resolveCatalogEnumExpr(typeProp.initializer, BRIDGE_PAGE_TYPES, 'BRIDGE_PAGE_TYPES', errors);
            if (msgType) {
              sentPageTypes.add(msgType);
              validatePayloadFields(file, 'send', msgType, objLit, errors);
            }
          }
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }
  return sentPageTypes;
}

function collectBridgeCommandsAst(parsedFiles, errors) {
  const handlers = new Map();
  let foundTable = false;

  for (const { file, sf } of parsedFiles) {
    const visit = node => {
      if (
        ts.isVariableDeclaration(node)
        && ts.isIdentifier(node.name)
        && node.name.text === 'commands'
        && node.initializer
        && ts.isObjectLiteralExpression(node.initializer)
      ) {
        foundTable = true;
        for (const prop of node.initializer.properties) {
          let cmdName = null;
          let handlerNode = null;
          if (ts.isPropertyAssignment(prop) || ts.isMethodDeclaration(prop)) {
            handlerNode = ts.isMethodDeclaration(prop) ? prop : prop.initializer;
            if (ts.isComputedPropertyName(prop.name)) {
              cmdName = resolveCatalogEnumExpr(prop.name.expression, BRIDGE_COMMANDS, 'BRIDGE_COMMANDS', errors);
            } else if (ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name)) {
              cmdName = prop.name.text;
            }
          } else if (ts.isShorthandPropertyAssignment(prop)) {
            cmdName = prop.name.text;
            handlerNode = prop.name;
          }
          if (cmdName) {
            handlers.set(cmdName, { file, node: handlerNode });
          }
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }

  if (!foundTable) {
    errors.push('未找到桥 commands 定义');
  }
  return handlers;
}

function indexBridgeFunctionBodies(parsedFiles) {
  const fnBodiesByName = new Map();
  const register = (name, bodyNode) => {
    if (!name || !bodyNode) return;
    if (!fnBodiesByName.has(name)) fnBodiesByName.set(name, []);
    fnBodiesByName.get(name).push(bodyNode);
  };

  for (const { sf } of parsedFiles) {
    const visit = node => {
      if (ts.isFunctionDeclaration(node) && node.name && node.body) {
        register(node.name.text, node.body);
      } else if (
        ts.isVariableDeclaration(node)
        && ts.isIdentifier(node.name)
        && node.initializer
        && (ts.isArrowFunction(node.initializer) || ts.isFunctionExpression(node.initializer))
      ) {
        register(node.name.text, node.initializer);
      } else if (ts.isMethodDeclaration(node) && ts.isIdentifier(node.name) && node.body) {
        register(node.name.text, node.body);
      } else if (
        ts.isPropertyAssignment(node)
        && ts.isIdentifier(node.name)
        && (ts.isArrowFunction(node.initializer) || ts.isFunctionExpression(node.initializer))
      ) {
        register(node.name.text, node.initializer);
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }
  return fnBodiesByName;
}

function collectCallsInSubtree(rootNode, errors) {
  const calls = [];
  if (!rootNode) return calls;
  const visit = node => {
    if (ts.isCallExpression(node)) {
      const name = getCalleeName(node.expression);
      if (name === 'viaNested' && node.arguments.length >= 1) {
        const cmd = resolveCatalogEnumExpr(node.arguments[0], BRIDGE_COMMANDS, 'BRIDGE_COMMANDS', errors);
        calls.push({ kind: 'viaNested', cmd });
      } else if (name === 'nestedRequest' && node.arguments.length >= 2) {
        const cmd = resolveCatalogEnumExpr(node.arguments[1], BRIDGE_COMMANDS, 'BRIDGE_COMMANDS', errors);
        calls.push({ kind: 'nestedRequest', cmd });
      } else if (name) {
        calls.push({ kind: 'helper', name });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(rootNode);
  return calls;
}

function handlerReachesNestedForwarding(cmd, handlerNode, fnBodiesByName, errors) {
  const directCalls = collectCallsInSubtree(handlerNode, errors);
  for (const call of directCalls) {
    if (call.kind === 'viaNested') {
      if (call.cmd && call.cmd !== cmd) {
        errors.push(`[viaNested 指令错配] 指令 '${cmd}' 的处理体调用了 viaNested('${call.cmd}')`);
        return false;
      }
      if (call.cmd === cmd) return true;
    }
    if (call.kind === 'nestedRequest' && call.cmd && BRIDGE_MESSAGE_CATALOG.commands[call.cmd]?.nestedMode === 'viaNested') {
      return true;
    }
  }

  // 支持命令处理体委派给同桥辅助函数（如 focusAnchor -> anchors.focus -> restoreAnchorV2 -> nestedRequest）
  const visitedHelpers = new Set();
  const queue = directCalls.filter(c => c.kind === 'helper').map(c => c.name);
  if (handlerNode && ts.isIdentifier(handlerNode)) {
    queue.push(handlerNode.text);
  }
  while (queue.length > 0) {
    const helperName = queue.shift();
    if (!helperName || visitedHelpers.has(helperName)) continue;
    visitedHelpers.add(helperName);
    const bodies = fnBodiesByName.get(helperName);
    if (!bodies) continue;
    for (const body of bodies) {
      for (const call of collectCallsInSubtree(body, errors)) {
        if (call.kind === 'viaNested' && call.cmd === cmd) return true;
        if (call.kind === 'nestedRequest' && call.cmd && BRIDGE_MESSAGE_CATALOG.commands[call.cmd]?.nestedMode === 'viaNested') {
          return true;
        }
        if (call.kind === 'helper' && !visitedHelpers.has(call.name)) {
          queue.push(call.name);
        }
      }
    }
  }
  return false;
}

function checkNestedAndReceivedTypesAst(parsedFiles, commandHandlers, errors) {
  const fnBodiesByName = indexBridgeFunctionBodies(parsedFiles);

  // 1) 所有 nestedPost / nestedRequest / viaNested 调用点与目录一致性校验
  for (const { sf } of parsedFiles) {
    const visit = node => {
      if (ts.isCallExpression(node)) {
        const callee = getCalleeName(node.expression);
        if ((callee === 'nestedPost' || callee === 'nestedRequest') && node.arguments.length >= 2) {
          const cmd = resolveCatalogEnumExpr(node.arguments[1], BRIDGE_COMMANDS, 'BRIDGE_COMMANDS', errors);
          if (cmd) {
            if (!isKnownBridgeCommand(cmd)) errors.push(`嵌套通信指令未在目录登记：${cmd}`);
            else if (BRIDGE_MESSAGE_CATALOG.commands[cmd].nestedMode === 'none') {
              errors.push(`${cmd} 应登记嵌套转发模式`);
            }
          }
        } else if (callee === 'viaNested' && node.arguments.length >= 1) {
          const cmd = resolveCatalogEnumExpr(node.arguments[0], BRIDGE_COMMANDS, 'BRIDGE_COMMANDS', errors);
          if (cmd) {
            if (!isKnownBridgeCommand(cmd)) errors.push(`viaNested 指令未在目录登记：${cmd}`);
            else if (BRIDGE_MESSAGE_CATALOG.commands[cmd].nestedMode !== 'viaNested') {
              errors.push(`${cmd} 的 nestedMode 应为 viaNested`);
            }
          }
        }
      } else if (
        ts.isBinaryExpression(node)
        && (node.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken
          || node.operatorToken.kind === ts.SyntaxKind.ExclamationEqualsEqualsToken)
        && ts.isPropertyAccessExpression(node.left)
        && ts.isIdentifier(node.left.expression)
        && node.left.expression.text === 'data'
        && node.left.name.text === 'type'
      ) {
        const rhs = node.right;
        let type = null;
        if (ts.isStringLiteral(rhs) || ts.isNoSubstitutionTemplateLiteral(rhs)) {
          type = rhs.text;
        } else if (ts.isPropertyAccessExpression(rhs) && ts.isIdentifier(rhs.expression)) {
          if (rhs.expression.text === 'BRIDGE_HOST_TYPES') {
            type = resolveCatalogEnumExpr(rhs, BRIDGE_HOST_TYPES, 'BRIDGE_HOST_TYPES', errors);
          } else if (rhs.expression.text === 'BRIDGE_PAGE_TYPES') {
            type = resolveCatalogEnumExpr(rhs, BRIDGE_PAGE_TYPES, 'BRIDGE_PAGE_TYPES', errors);
          }
        }
        if (type && !isKnownBridgeHostType(type) && !isKnownBridgePageType(type)) {
          errors.push(`桥接收了未登记消息类型：${type}`);
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }

  // 2) 全覆盖校验：所有声明 nestedMode === 'viaNested' 的指令在桥端 commands 处理体中必须真实走 viaNested / nestedRequest 转发
  if (commandHandlers.size > 0) {
    const viaNestedCmds = Object.entries(BRIDGE_MESSAGE_CATALOG.commands)
      .filter(([, meta]) => meta.nestedMode === 'viaNested')
      .map(([cmd]) => cmd)
      .sort();
    for (const cmd of viaNestedCmds) {
      const entry = commandHandlers.get(cmd);
      if (!entry) continue;
      if (!handlerReachesNestedForwarding(cmd, entry.node, fnBodiesByName, errors)) {
        errors.push(
          `[viaNested 漏转] 指令 '${cmd}' 声明 nestedMode: 'viaNested'，但桥端 commands 处理体（${entry.file}）未走 viaNested / nestedRequest 转发`,
        );
      }
    }
  }
}

function checkBridgeSources(rootDir, errors) {
  const parsedFiles = readBridgeSources(rootDir);
  if (parsedFiles.length === 0) {
    errors.push('找不到桥源码（packages/server/src/bridge.js 或 packages/server/src/bridge/*.js）');
    return;
  }
  const combined = parsedFiles.map(item => item.source).join('\n');
  const hasChannel =
    combined.includes(BRIDGE_CHANNEL) ||
    (/from\s+['"]@miyoo\/schema\/bridge-messages['"]/.test(combined) && /\bBRIDGE_CHANNEL\b/.test(combined));
  if (!hasChannel) errors.push('桥源码必须包含 BRIDGE_CHANNEL 或等价通道字符串');

  const sentPageTypes = [...collectSentMessagesAndValidateFieldsAst(parsedFiles, errors)].sort();
  const expectedBridgeSent = Object.entries(BRIDGE_MESSAGE_CATALOG.pageMessages)
    .filter(([, meta]) => meta.sender === 'bridge')
    .map(([type]) => type)
    .sort();
  if (!sameSortedSet(sentPageTypes, expectedBridgeSent)) {
    const extra = sentPageTypes.filter(t => !expectedBridgeSent.includes(t));
    const missing = expectedBridgeSent.filter(t => !sentPageTypes.includes(t));
    errors.push(`桥发送消息类型与目录不一致（多余: ${extra.join(',') || '无'}；缺失: ${missing.join(',') || '无'}）`);
  }

  const commandHandlers = collectBridgeCommandsAst(parsedFiles, errors);
  const commandNames = [...commandHandlers.keys()].sort();
  const expectedCommands = Object.values(BRIDGE_COMMANDS).sort();
  if (commandNames.length > 0 && !sameSortedSet(commandNames, expectedCommands)) {
    const extra = commandNames.filter(c => !expectedCommands.includes(c));
    const missing = expectedCommands.filter(c => !commandNames.includes(c));
    errors.push(`桥 commands 注册表与目录不一致（多余: ${extra.join(',') || '无'}；缺失: ${missing.join(',') || '无'}）`);
  }

  checkNestedAndReceivedTypesAst(parsedFiles, commandHandlers, errors);
}

function checkServerConsumers(rootDir, errors) {
  const loaderPath = path.join(rootDir, 'packages/server/src/domains/proxy-snapshot/frame-loader.mjs');
  if (!existsSync(loaderPath)) {
    errors.push('缺少 packages/server/src/domains/proxy-snapshot/frame-loader.mjs');
  } else {
    const loaderText = readFileSync(loaderPath, 'utf8');
    if (!loaderText.includes(`'${BRIDGE_CHANNEL}'`)) errors.push('frame-loader.mjs 缺少 BRIDGE_CHANNEL');
    for (const [type] of Object.entries(BRIDGE_MESSAGE_CATALOG.pageMessages).filter(([, info]) => info.sender === 'loader')) {
      if (!loaderText.includes(`'${type}'`)) errors.push(`frame-loader.mjs 缺少消息类型：${type}`);
    }
  }

  const snapshotPath = path.join(rootDir, 'packages/server/src/domains/proxy-snapshot/board-snapshots.mjs');
  if (!existsSync(snapshotPath)) {
    errors.push('缺少 packages/server/src/domains/proxy-snapshot/board-snapshots.mjs');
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
