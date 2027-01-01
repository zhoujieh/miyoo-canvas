#!/usr/bin/env node
// @ts-check
/**
 * 架构不变量静态门禁（G1 / G2 / G3）：
 * - G1 画布只能从一个入口写：扫描 packages/{server,mcp}/src，统一写盘模块白名单外禁止对 canvas.json / layout.json 直接 writeFile / rename / 自写原子写
 * - G2 能本地访问的都能发布：将 scripts/publish.mjs 导出的 PUBLISHABLE_CANVAS_MANIFEST 与服务端静态托管目录及仓内共享 JSON 对账
 * - G3 对外请求只走安全通道：packages/server/src 除 safe-fetch.mjs 与登记白名单外禁止裸 fetch( / globalThis.fetch；
 *      public-ws-upgrade.mjs 中所有 proxyUpgrade 调用必须在同源握手校验之后
 */

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';

const DEFAULT_REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));

/** G1: 允许直接对 canvas.json / layout.json 调底层写盘 API 的模块白名单（当前全部应走 @miyoo/schema） */
export const UNIFIED_CANVAS_WRITE_WHITELIST = Object.freeze(new Set([]));

/** G3: 允许在 packages/server/src 中出现 fetch / globalThis.fetch 的登记白名单及原因 */
export const BARE_FETCH_WHITELIST = Object.freeze({
  'packages/server/src/domains/proxy-snapshot/safe-fetch.mjs': '外链安全抓取内核自身',
  'packages/server/src/domains/surfaces/figma/figma-rest-client.mjs': '固定官方 https://api.figma.com/v1/* + redirect:error；切图下载已委托 safe-fetch.mjs',
  'packages/server/src/domains/surfaces/figma/figma-token-store.mjs': '固定官方 https://api.figma.com/v1/me + redirect:error',
  'packages/server/src/domains/surfaces/miniapp-runtime.mjs': '本机回环小程序开发工具 RPC',
  'packages/server/src/bridge/login-monitor.js': '注入浏览器页面的同源脚本（非服务端对外请求）',
  'packages/server/src/domains/security-public/public-admin-page.mjs': '内联浏览器管理页前端脚本字符串（非服务端对外请求）',
  'packages/server/src/domains/proxy-snapshot/board-snapshots.mjs': '内联浏览器帧回传脚本字符串（非服务端对外请求）',
});

const CANVAS_SCHEMA_DOC_RE = /(?:^|[/\\])(?:canvas|layout|requirement-board|metrics-snapshots|component-library(?:\.local)?)\.json$/;
const PROTECTED_FILENAME_CONSTANTS = new Set([
  'REQUIREMENT_BOARD_FILENAME',
  'METRICS_SNAPSHOTS_FILENAME',
  'COMPONENT_LIBRARY_FILENAME',
  'COMPONENT_LIBRARY_LOCAL_FILENAME',
]);
const PROTECTED_PATH_FACTORY_FNS = new Set([
  'snapshotFilePath',
  'localMountFilePath',
  'resolveBoardFiles',
]);
const CANVAS_DOC_HANDLE_ARGS = new Set(['canvas', 'layout']);
const DIRECT_WRITE_FN_NAMES = new Set([
  'writeFile',
  'writeFileSync',
  'rename',
  'renameSync',
  'copyFile',
  'copyFileSync',
  'atomicWriteFile',
  'atomicWriteJson',
  'atomicWrite',
  'writeAtomic',
  'writeAtomicFile',
]);
const SECOND_ARG_TARGET_FNS = new Set(['rename', 'renameSync', 'copyFile', 'copyFileSync']);

const WS_ORIGIN_GUARD_NAMES = new Set([
  'verifyLocalProxyUpgradeOrigin',
  'acquirePublicProxyUpgrade',
]);

/** @param {string} dir @returns {string[]} */
function collectJsFiles(dir) {
  if (!existsSync(dir)) return [];
  /** @type {string[]} */
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...collectJsFiles(full));
    else if (entry.isFile() && /\.(?:mjs|js|cjs)$/.test(entry.name)) out.push(full);
  }
  return out.sort();
}

/** @param {string} filePath */
function parseFileAst(filePath) {
  const source = readFileSync(filePath, 'utf8');
  return ts.createSourceFile(filePath, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
}

/** @param {ts.SourceFile} sf @param {ts.Node} node */
function lineOf(sf, node) {
  return sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
}

/** @param {ts.Expression} expr @returns {string} */
function getCalleeName(expr) {
  if (ts.isIdentifier(expr)) return expr.text;
  if (ts.isPropertyAccessExpression(expr)) return expr.name.text;
  return '';
}

/**
 * 判断表达式是否来自 `projectFiles(...)` 工厂调用（MCP 文档路径解析句柄）。
 * @param {ts.Node | undefined} node
 * @returns {boolean}
 */
function isProjectFilesFactoryExpr(node) {
  if (!node) return false;
  if (ts.isAwaitExpression(node) || ts.isParenthesizedExpression(node) || ts.isAsExpression(node)) {
    return isProjectFilesFactoryExpr(node.expression);
  }
  return ts.isCallExpression(node) && getCalleeName(node.expression) === 'projectFiles';
}

/**
 * 判断表达式字面量/拼接或 MCP `file('canvas'|'layout')` 句柄是否指向 canvas.json 或 layout.json。
 * @param {ts.Node | undefined} node
 * @param {Set<string>} trackedVars
 * @param {Set<string>} projectFilesHandles
 * @returns {boolean}
 */
function exprTargetsCanvasOrLayout(node, trackedVars, projectFilesHandles) {
  if (!node) return false;
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
    return CANVAS_SCHEMA_DOC_RE.test(node.text);
  }
  if (ts.isTemplateExpression(node)) {
    if (CANVAS_SCHEMA_DOC_RE.test(node.head.text)) return true;
    for (const span of node.templateSpans) {
      if (CANVAS_SCHEMA_DOC_RE.test(span.literal.text)) return true;
      if (exprTargetsCanvasOrLayout(span.expression, trackedVars, projectFilesHandles)) return true;
    }
    return false;
  }
  if (ts.isIdentifier(node)) {
    return trackedVars.has(node.text) || PROTECTED_FILENAME_CONSTANTS.has(node.text);
  }
  if (ts.isAwaitExpression(node) || ts.isParenthesizedExpression(node) || ts.isAsExpression(node)) {
    return exprTargetsCanvasOrLayout(node.expression, trackedVars, projectFilesHandles);
  }
  if (ts.isCallExpression(node)) {
    const calleeName = getCalleeName(node.expression);
    if (PROTECTED_PATH_FACTORY_FNS.has(calleeName)) return true;
    const firstArg = node.arguments[0];
    if (
      (projectFilesHandles.has(calleeName) || calleeName === 'file')
      && firstArg
      && (ts.isStringLiteral(firstArg) || ts.isNoSubstitutionTemplateLiteral(firstArg))
      && CANVAS_DOC_HANDLE_ARGS.has(firstArg.text)
    ) {
      return true;
    }
    return node.arguments.some(arg => exprTargetsCanvasOrLayout(arg, trackedVars, projectFilesHandles));
  }
  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    return exprTargetsCanvasOrLayout(node.left, trackedVars, projectFilesHandles)
      || exprTargetsCanvasOrLayout(node.right, trackedVars, projectFilesHandles);
  }
  return false;
}

/**
 * 按词法作用域递归扫描单个文件，追踪指向 canvas.json / layout.json 的变量绑定并检查直接写盘调用。
 * @param {ts.SourceFile} sf
 * @param {string} rel
 * @param {string[]} errors
 */
function scanFileForDirectCanvasWrites(sf, rel, errors) {
  /** @param {ts.Node} node @param {Set<string>} scopedVars @param {Set<string>} scopedHandles */
  const visit = (node, scopedVars, scopedHandles) => {
    const isScopeBoundary = ts.isBlock(node)
      || ts.isFunctionDeclaration(node)
      || ts.isFunctionExpression(node)
      || ts.isArrowFunction(node)
      || ts.isMethodDeclaration(node)
      || ts.isSourceFile(node);
    const activeVars = isScopeBoundary ? new Set(scopedVars) : scopedVars;
    const activeHandles = isScopeBoundary ? new Set(scopedHandles) : scopedHandles;

    if (ts.isVariableDeclaration(node) && node.initializer) {
      if (ts.isIdentifier(node.name)) {
        if (isProjectFilesFactoryExpr(node.initializer)) {
          activeHandles.add(node.name.text);
        } else {
          activeHandles.delete(node.name.text);
        }
        if (exprTargetsCanvasOrLayout(node.initializer, activeVars, activeHandles)) {
          activeVars.add(node.name.text);
        } else {
          // 同名内层变量遮蔽外层绑定时，移除外层追踪防止误报
          activeVars.delete(node.name.text);
        }
      } else if (ts.isObjectBindingPattern(node.name) && exprTargetsCanvasOrLayout(node.initializer, activeVars, activeHandles)) {
        for (const el of node.name.elements) {
          if (ts.isIdentifier(el.name)) activeVars.add(el.name.text);
        }
      }
    }

    if (ts.isCallExpression(node)) {
      const fnName = getCalleeName(node.expression);
      if (DIRECT_WRITE_FN_NAMES.has(fnName)) {
        const targetArg = SECOND_ARG_TARGET_FNS.has(fnName)
          ? node.arguments[1]
          : node.arguments[0];
        if (exprTargetsCanvasOrLayout(targetArg, activeVars, activeHandles)) {
          errors.push(
            `[G1] ${rel}:${lineOf(sf, node)} 禁止在统一写盘模块外直接调用 ${fnName}() 写入受保护 JSON（canvas/layout/requirement-board/metrics-snapshots/component-library），必须走 @miyoo/schema 跨进程锁写入`,
          );
        }
      }
    }

    ts.forEachChild(node, child => visit(child, activeVars, activeHandles));
  };
  visit(sf, new Set(), new Set());
}

/**
 * G1: 扫描 packages/{server,mcp}/src，拦截统一写盘模块白名单外直接对 canvas.json / layout.json 写盘/重命名。
 * @param {string} rootDir
 * @returns {string[]}
 */
export function checkSingleWriteEntry(rootDir = DEFAULT_REPO_ROOT) {
  /** @type {string[]} */
  const errors = [];
  const dirs = [
    path.join(rootDir, 'packages/server/src'),
    path.join(rootDir, 'packages/mcp/src'),
  ];

  for (const dir of dirs) {
    for (const filePath of collectJsFiles(dir)) {
      const rel = path.relative(rootDir, filePath).split(path.sep).join('/');
      if (UNIFIED_CANVAS_WRITE_WHITELIST.has(rel)) continue;
      scanFileForDirectCanvasWrites(parseFileAst(filePath), rel, errors);
    }
  }
  return errors;
}

/**
 * 从源码 AST 提取 `export const <varName> = Object.freeze([...])` 或 `[...]` 中的字符串数组字面量。
 * @param {ts.SourceFile} sf
 * @param {string} varName
 * @returns {string[] | null}
 */
function extractExportedStringArray(sf, varName) {
  /** @type {string[] | null} */
  let found = null;
  /** @param {ts.Node} node */
  const visit = node => {
    if (found) return;
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === varName && node.initializer) {
      let expr = node.initializer;
      if (ts.isCallExpression(expr) && getCalleeName(expr.expression) === 'freeze' && expr.arguments[0]) {
        expr = expr.arguments[0];
      }
      if (ts.isArrayLiteralExpression(expr)) {
        found = expr.elements
          .filter(el => ts.isStringLiteral(el) || ts.isNoSubstitutionTemplateLiteral(el))
          .map(el => /** @type {ts.StringLiteral} */ (el).text);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return found;
}

/**
 * 从 `frame-static-service.mjs` AST 自动提取全部允许的顶层静态目录名（如 `frames`、`assets`）。
 * @param {ts.SourceFile} sf
 * @returns {Set<string>}
 */
function extractFrameStaticHostedDirs(sf) {
  /** @type {Set<string>} */
  const dirs = new Set();

  /** @param {ts.Node} node */
  const visit = node => {
    // 1) segments[0] === '<dir>'
    if (ts.isBinaryExpression(node) && (node.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken || node.operatorToken.kind === ts.SyntaxKind.EqualsEqualsToken)) {
      const checkPair = (/** @type {ts.Expression} */ left, /** @type {ts.Expression} */ right) => {
        if (
          ts.isElementAccessExpression(left)
          && ts.isIdentifier(left.expression)
          && left.expression.text === 'segments'
          && ts.isNumericLiteral(left.argumentExpression)
          && left.argumentExpression.text === '0'
          && (ts.isStringLiteral(right) || ts.isNoSubstitutionTemplateLiteral(right))
        ) {
          dirs.add(right.text);
        }
      };
      checkPair(node.left, node.right);
      checkPair(node.right, node.left);
    }
    // 2) relativePath: '<dir>/...'
    if (ts.isPropertyAssignment(node) && ts.isIdentifier(node.name) && node.name.text === 'relativePath') {
      let head = '';
      if (ts.isStringLiteral(node.initializer) || ts.isNoSubstitutionTemplateLiteral(node.initializer)) {
        head = node.initializer.text;
      } else if (ts.isTemplateExpression(node.initializer)) {
        head = node.initializer.head.text;
      }
      const firstSeg = head.split('/')[0]?.trim();
      if (firstSeg && !firstSeg.includes('$')) dirs.add(firstSeg);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return dirs;
}

/**
 * 从源码 AST 提取指定导出字符串常量值（例如 `COMPONENT_LIBRARY_FILENAME = 'component-library.json'`）。
 * @param {ts.SourceFile} sf
 * @param {string} constName
 * @returns {string | null}
 */
function extractExportedStringConst(sf, constName) {
  /** @type {string | null} */
  let result = null;
  /** @param {ts.Node} node */
  const visit = node => {
    if (result !== null) return;
    if (
      ts.isVariableDeclaration(node)
      && ts.isIdentifier(node.name)
      && node.name.text === constName
      && node.initializer
      && (ts.isStringLiteral(node.initializer) || ts.isNoSubstitutionTemplateLiteral(node.initializer))
    ) {
      result = node.initializer.text;
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return result;
}

/**
 * G2: 校验 `scripts/publish.mjs` 导出的可发布清单覆盖全部服务端静态托管目录与仓内共享 JSON。
 * @param {string} rootDir
 * @returns {string[]}
 */
export function checkPublishableStaticParity(rootDir = DEFAULT_REPO_ROOT) {
  /** @type {string[]} */
  const errors = [];
  const publishPath = path.join(rootDir, 'scripts/publish.mjs');
  if (!existsSync(publishPath)) {
    return ['[G2] 缺少 scripts/publish.mjs，无法校验公网发布白名单'];
  }
  const publishSf = parseFileAst(publishPath);
  const whitelistDirs = extractExportedStringArray(publishSf, 'WHITELIST_DIRS');
  const whitelistFiles = extractExportedStringArray(publishSf, 'WHITELIST_FILES');
  if (!whitelistDirs || !whitelistFiles) {
    return ['[G2] scripts/publish.mjs 必须导出静态字面量 WHITELIST_DIRS 与 WHITELIST_FILES'];
  }
  const dirSet = new Set(whitelistDirs);
  const fileSet = new Set(whitelistFiles);

  // 1) 对账 frame-static-service.mjs 全部托管静态目录
  const frameStaticPath = path.join(rootDir, 'packages/server/src/domains/surfaces/frames/frame-static-service.mjs');
  if (existsSync(frameStaticPath)) {
    const hostedDirs = extractFrameStaticHostedDirs(parseFileAst(frameStaticPath));
    if (hostedDirs.size === 0) {
      errors.push('[G2] 未能从 frame-static-service.mjs 提取托管目录，请检查解析规则');
    }
    for (const dir of hostedDirs) {
      if (!dirSet.has(dir)) {
        errors.push(`[G2] frame-static-service.mjs 托管目录 "${dir}" 未列入 scripts/publish.mjs 的 WHITELIST_DIRS`);
      }
    }
  }

  // 2) 对账服务端其余本地可访问 canvas 资产目录（assets / thumbnails / snapshots / mocks）
  const serverDirSources = [
    { rel: 'packages/server/src/domains/storage/assets.mjs', dirs: ['assets', 'thumbnails'] },
    { rel: 'packages/server/src/domains/proxy-snapshot/board-snapshots.mjs', dirs: ['snapshots'] },
    { rel: 'packages/server/src/domains/surfaces/mock-engine.mjs', dirs: ['mocks'] },
  ];
  for (const spec of serverDirSources) {
    if (!existsSync(path.join(rootDir, spec.rel))) continue;
    for (const dir of spec.dirs) {
      if (!dirSet.has(dir)) {
        errors.push(`[G2] ${spec.rel} 托管目录 "${dir}" 未列入 scripts/publish.mjs 的 WHITELIST_DIRS`);
      }
    }
  }

  // 3) 对账仓内共享 JSON 常量（component-library / requirement-board / metrics-snapshots）
  const sharedJsonConsts = [
    { rel: 'packages/schema/src/component-library.mjs', constName: 'COMPONENT_LIBRARY_FILENAME' },
    { rel: 'packages/schema/src/requirement-board.mjs', constName: 'REQUIREMENT_BOARD_FILENAME' },
    { rel: 'packages/schema/src/requirement-board.mjs', constName: 'METRICS_SNAPSHOTS_FILENAME' },
  ];
  for (const item of sharedJsonConsts) {
    const abs = path.join(rootDir, item.rel);
    if (!existsSync(abs)) continue;
    const filename = extractExportedStringConst(parseFileAst(abs), item.constName);
    if (filename && !fileSet.has(filename)) {
      errors.push(`[G2] ${item.rel} 声明的共享文档 "${filename}" 未列入 scripts/publish.mjs 的 WHITELIST_FILES`);
    }
  }

  return errors;
}

/**
 * 判断纯表达式中是否直接调用同源 WS 守卫（不进入嵌套语句块或闭包体）。
 * @param {ts.Expression | undefined} expr
 * @returns {boolean}
 */
function exprCallsWsOriginGuard(expr) {
  if (!expr) return false;
  if (ts.isCallExpression(expr) && WS_ORIGIN_GUARD_NAMES.has(getCalleeName(expr.expression))) return true;
  if (ts.isPrefixUnaryExpression(expr)) return exprCallsWsOriginGuard(expr.operand);
  if (ts.isParenthesizedExpression(expr) || ts.isAwaitExpression(expr) || ts.isAsExpression(expr)) {
    return exprCallsWsOriginGuard(expr.expression);
  }
  return false;
}

/**
 * 判断语句块/语句是否必然通过 `return` 或 `throw` 终止当前控制流。
 * @param {ts.Statement | undefined} stmt
 * @returns {boolean}
 */
function statementAlwaysExits(stmt) {
  if (!stmt) return false;
  if (ts.isReturnStatement(stmt) || ts.isThrowStatement(stmt)) return true;
  if (ts.isBlock(stmt)) {
    return stmt.statements.some(s => ts.isReturnStatement(s) || ts.isThrowStatement(s));
  }
  return false;
}

/**
 * 从 `const x = guard(...)` 或 `x = guard(...)` 提取被赋值的守卫结果变量名。
 * @param {ts.Statement} stmt
 * @returns {string | null}
 */
function extractAssignedGuardVar(stmt) {
  if (ts.isVariableStatement(stmt)) {
    for (const decl of stmt.declarationList.declarations) {
      if (ts.isIdentifier(decl.name) && exprCallsWsOriginGuard(decl.initializer)) return decl.name.text;
    }
  }
  if (
    ts.isExpressionStatement(stmt)
    && ts.isBinaryExpression(stmt.expression)
    && stmt.expression.operatorToken.kind === ts.SyntaxKind.EqualsToken
    && ts.isIdentifier(stmt.expression.left)
    && exprCallsWsOriginGuard(stmt.expression.right)
  ) {
    return stmt.expression.left.text;
  }
  return null;
}

/**
 * 判断 `if (!guardVar) return/throw;` 是否对已赋值的守卫变量执行失败即终止检查。
 * @param {ts.Statement} stmt
 * @param {string} varName
 * @returns {boolean}
 */
function isFalsyExitGuardForVar(stmt, varName) {
  if (!ts.isIfStatement(stmt) || !statementAlwaysExits(stmt.thenStatement)) return false;
  let cond = stmt.expression;
  while (ts.isParenthesizedExpression(cond)) cond = cond.expression;
  return ts.isPrefixUnaryExpression(cond)
    && cond.operator === ts.SyntaxKind.ExclamationToken
    && ts.isIdentifier(cond.operand)
    && cond.operand.text === varName;
}

/**
 * 判断单个代码块在 `limitIdx` 之前的直通语句链中是否存在必经的同源握手守卫（严禁把兄弟 `if` 块内的守卫算作外层守卫）。
 * @param {ts.NodeArray<ts.Statement>} statements
 * @param {number} limitIdx
 * @returns {boolean}
 */
function blockHasMandatoryWsOriginGuardBefore(statements, limitIdx) {
  /** @type {Set<string>} */
  const assignedGuardVars = new Set();
  for (let i = 0; i < limitIdx; i += 1) {
    const stmt = statements[i];
    // 模式 A：if (!verifyLocalProxyUpgradeOrigin(...)) return;
    if (ts.isIfStatement(stmt) && exprCallsWsOriginGuard(stmt.expression) && statementAlwaysExits(stmt.thenStatement)) {
      return true;
    }
    // 模式 B：releaseWs = acquirePublicProxyUpgrade(...); if (!releaseWs) return;
    const assigned = extractAssignedGuardVar(stmt);
    if (assigned) {
      assignedGuardVars.add(assigned);
      continue;
    }
    for (const varName of assignedGuardVars) {
      if (isFalsyExitGuardForVar(stmt, varName)) return true;
    }
  }
  return false;
}

/**
 * 向上查找 `proxyUpgrade(...)` 所在代码块链，仅承认同一代码块（或其直通外层块）内必经的同源握手校验守卫。
 * @param {ts.CallExpression} callNode
 * @returns {boolean}
 */
function hasPrecedingWsOriginGuard(callNode) {
  /** @type {ts.Node | undefined} */
  let current = callNode;
  while (current) {
    const parent = current.parent;
    if (parent && ts.isBlock(parent)) {
      const idx = parent.statements.indexOf(/** @type {ts.Statement} */ (current));
      if (idx > 0 && blockHasMandatoryWsOriginGuardBefore(parent.statements, idx)) return true;
    }
    if (parent && (ts.isFunctionDeclaration(parent) || ts.isFunctionExpression(parent) || ts.isArrowFunction(parent))) {
      break;
    }
    current = parent;
  }
  return false;
}

/**
 * G3: 扫描 packages/server/src 禁止白名单外裸 fetch，并校验 public-ws-upgrade.mjs 的 proxyUpgrade 前置同源守卫。
 * @param {string} rootDir
 * @returns {string[]}
 */
export function checkSafeOutboundAndWsOrigin(rootDir = DEFAULT_REPO_ROOT) {
  /** @type {string[]} */
  const errors = [];
  const serverSrcDir = path.join(rootDir, 'packages/server/src');

  for (const filePath of collectJsFiles(serverSrcDir)) {
    const rel = path.relative(rootDir, filePath).split(path.sep).join('/');
    const sf = parseFileAst(filePath);

    if (!Object.hasOwn(BARE_FETCH_WHITELIST, rel)) {
      /** @param {ts.Node} node */
      const scanFetch = node => {
        if (ts.isCallExpression(node)) {
          const expr = node.expression;
          const isBareFetch = ts.isIdentifier(expr) && expr.text === 'fetch';
          const isGlobalFetch = ts.isPropertyAccessExpression(expr)
            && ts.isIdentifier(expr.expression)
            && (expr.expression.text === 'globalThis' || expr.expression.text === 'window')
            && expr.name.text === 'fetch';
          if (isBareFetch || isGlobalFetch) {
            errors.push(`[G3] ${rel}:${lineOf(sf, node)} 禁止在 safe-fetch.mjs 与登记白名单外直接调用 fetch()，请复用 safe-fetch.mjs`);
          }
        } else if (
          ts.isPropertyAccessExpression(node)
          && ts.isIdentifier(node.expression)
          && node.expression.text === 'globalThis'
          && node.name.text === 'fetch'
        ) {
          errors.push(`[G3] ${rel}:${lineOf(sf, node)} 禁止在 safe-fetch.mjs 与登记白名单外直接引用 globalThis.fetch`);
        }
        ts.forEachChild(node, scanFetch);
      };
      scanFetch(sf);
    }

    if (rel === 'packages/server/src/domains/surfaces/figma/figma-rest-client.mjs') {
      const rawText = sf.getFullText();
      if (!rawText.includes('../../proxy-snapshot/safe-fetch.mjs')) {
        errors.push('[G3] packages/server/src/domains/surfaces/figma/figma-rest-client.mjs 必须委托 safe-fetch.mjs 下载切图');
      }
      if (/BLOCKED_DOWNLOAD_HOSTS/.test(rawText) || /redirect\s*:\s*['"]follow['"]/.test(rawText)) {
        errors.push('[G3] packages/server/src/domains/surfaces/figma/figma-rest-client.mjs 禁止自建主机黑名单或 redirect: "follow"');
      }
    }
  }

  // 检查 public-ws-upgrade.mjs：每个 proxyUpgrade(...) 必须在同源校验之后
  const wsUpgradePath = path.join(rootDir, 'packages/server/src/domains/security-public/public-ws-upgrade.mjs');
  if (existsSync(wsUpgradePath)) {
    const sf = parseFileAst(wsUpgradePath);
    let proxyUpgradeCalls = 0;
    /** @param {ts.Node} node */
    const checkWs = node => {
      if (ts.isCallExpression(node) && getCalleeName(node.expression) === 'proxyUpgrade') {
        proxyUpgradeCalls += 1;
        if (!hasPrecedingWsOriginGuard(node)) {
          errors.push(
            `[G3] packages/server/src/domains/security-public/public-ws-upgrade.mjs:${lineOf(sf, node)} proxyUpgrade() 调用前缺少同源握手校验（verifyLocalProxyUpgradeOrigin / acquirePublicProxyUpgrade）`,
          );
        }
      }
      ts.forEachChild(node, checkWs);
    };
    checkWs(sf);
    if (proxyUpgradeCalls === 0) {
      errors.push('[G3] packages/server/src/domains/security-public/public-ws-upgrade.mjs 未检测到 proxyUpgrade 调用，请检查门禁规则');
    }
  }

  return errors;
}

/**
 * 运行全部架构不变量静态检查。
 * @param {string} [rootDir]
 */
export function checkArchInvariants(rootDir = DEFAULT_REPO_ROOT) {
  const errors = [
    ...checkSingleWriteEntry(rootDir),
    ...checkPublishableStaticParity(rootDir),
    ...checkSafeOutboundAndWsOrigin(rootDir),
  ];
  return { ok: errors.length === 0, errors };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const res = checkArchInvariants(DEFAULT_REPO_ROOT);
  if (!res.ok) {
    console.error(`架构不变量检查失败（${res.errors.length} 项违例）：`);
    for (const err of res.errors) console.error(`  - ${err}`);
    process.exit(1);
  }
  console.log('check-arch-invariants: ok (G1 single-write, G2 publish-parity, G3 safe-fetch & ws-origin)');
}
