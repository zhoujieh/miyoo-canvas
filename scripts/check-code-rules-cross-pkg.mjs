import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import { walkFiles } from './fs-utils.mjs';

export const CROSS_PACKAGE_SUBPATH_ALLOWLIST = Object.freeze({
  mcp: new Set([
    '@miyoo/schema',
    '@miyoo/schema/board-subdomain',
    '@miyoo/schema/canvas-mutations',
    '@miyoo/schema/component-library',
    '@miyoo/schema/document-types',
    '@miyoo/schema/errors',
    '@miyoo/schema/feedback-report',
    '@miyoo/schema/identity-credentials',
    '@miyoo/schema/layout',
    '@miyoo/schema/mock-sanitizer',
    '@miyoo/schema/presence',
    '@miyoo/schema/redaction',
    '@miyoo/schema/requirement-board',
    '@miyoo/schema/runtime-primitives',
    '@miyoo/schema/schema-types',
    '@miyoo/schema/service-login',
    '@miyoo/schema/surface-model',
    '@miyoo/server/agent-sessions',
    '@miyoo/server/changes',
    '@miyoo/server/component-library-store',
    '@miyoo/server/control',
    '@miyoo/server/figma-import',
    '@miyoo/server/layout-guard',
    '@miyoo/server/loopback-http',
    '@miyoo/server/mock-engine',
    '@miyoo/server/project-location',
    '@miyoo/server/requirement-board-api',
    '@miyoo/server/runtime-utils',
    '@miyoo/server/surface-capture',
    '@miyoo/server/surface-doctor',
    '@miyoo/server/version',
  ]),
  plugin: new Set([
    '@miyoo/schema/document-types',
    '@miyoo/schema/errors',
    '@miyoo/schema/redaction',
    '@miyoo/schema/schema-types',
    '@miyoo/server/control',
    '@miyoo/server/project-location',
    '@miyoo/server/runtime-utils',
    '@miyoo/server/surface-doctor',
    '@miyoo/server/version',
  ]),
});

const CROSS_PACKAGE_TYPED_SPEC_RE = /^@miyoo\/(?:schema|server)(?:\/.*)?$/;
const JSDOC_ANY_CAST_RE = /\/\*\*[\s\S]*?@type\s*\{\s*any\s*\}[\s\S]*?\*\//;
const SERVER_EXPORT_CONSUMER_DIRS = Object.freeze(['packages/mcp', 'packages/plugin', 'scripts', 'probes']);
const CONSUMER_SOURCE_EXT_RE = /\.(?:mjs|js|jsx|ts|tsx|mts|cjs)$/;

function resolveTsScriptKind(rel) {
  if (rel.endsWith('.tsx')) return ts.ScriptKind.TSX;
  if (rel.endsWith('.ts') || rel.endsWith('.mts')) return ts.ScriptKind.TS;
  if (rel.endsWith('.jsx')) return ts.ScriptKind.JSX;
  return ts.ScriptKind.JS;
}

/**
 * 扫描文件中对 `@miyoo/schema*` 或 `@miyoo/server*` 跨包导入符号直接套 `/** @type {any} *\/ (importedFn)`
 * 或 `importedFn as any` 抹除跨包类型检查的写法。
 */
export function findCrossPackageAnyCasts(code, rel) {
  const sf = ts.createSourceFile(rel, code, ts.ScriptTarget.Latest, true, resolveTsScriptKind(rel));
  const importedNames = new Map();
  for (const stmt of sf.statements) {
    if (!ts.isImportDeclaration(stmt) || !ts.isStringLiteral(stmt.moduleSpecifier)) continue;
    const spec = stmt.moduleSpecifier.text;
    if (!CROSS_PACKAGE_TYPED_SPEC_RE.test(spec)) continue;
    const clause = stmt.importClause;
    if (!clause) continue;
    if (clause.name) importedNames.set(clause.name.text, spec);
    if (clause.namedBindings) {
      if (ts.isNamespaceImport(clause.namedBindings)) {
        importedNames.set(clause.namedBindings.name.text, spec);
      } else if (ts.isNamedImports(clause.namedBindings)) {
        for (const el of clause.namedBindings.elements) {
          importedNames.set(el.name.text, spec);
        }
      }
    }
  }
  if (importedNames.size === 0) return [];

  const rootIdentOf = expr => {
    if (ts.isIdentifier(expr)) return expr.text;
    if (ts.isPropertyAccessExpression(expr)) return rootIdentOf(expr.expression);
    return null;
  };

  const hits = [];
  const visit = node => {
    if (ts.isParenthesizedExpression(node)) {
      const rootName = rootIdentOf(node.expression);
      if (rootName && importedNames.has(rootName)) {
        const trivia = code.slice(node.pos, node.getStart(sf));
        const jsdocType = ts.getJSDocType(node);
        const isAny = (jsdocType && jsdocType.kind === ts.SyntaxKind.AnyKeyword) || JSDOC_ANY_CAST_RE.test(trivia);
        if (isAny) {
          const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
          hits.push({ name: rootName, spec: importedNames.get(rootName), line });
        }
      }
    } else if (ts.isAsExpression(node) && node.type.kind === ts.SyntaxKind.AnyKeyword) {
      const rootName = rootIdentOf(node.expression);
      if (rootName && importedNames.has(rootName)) {
        const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
        hits.push({ name: rootName, spec: importedNames.get(rootName), line });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return hits;
}

function collectAstModuleSpecifiers(code, rel) {
  const sf = ts.createSourceFile(rel, code, ts.ScriptTarget.Latest, true, resolveTsScriptKind(rel));
  const specs = [];
  const visit = node => {
    if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      specs.push(node.moduleSpecifier.text);
    } else if (ts.isCallExpression(node) && node.arguments.length >= 1 && ts.isStringLiteral(node.arguments[0])) {
      if (node.expression.kind === ts.SyntaxKind.ImportKeyword) {
        specs.push(node.arguments[0].text);
      } else if (ts.isIdentifier(node.expression) && node.expression.text === 'require') {
        specs.push(node.arguments[0].text);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return specs;
}

/**
 * 门禁 ②：校验 `packages/server/package.json#exports`（除 `.` 根入口外）每个导出子路径在外部消费方中至少有 1 处真实引用。
 */
export function findDeadServerExportSubpaths(rootDir) {
  const serverPkgPath = path.join(rootDir, 'packages/server/package.json');
  if (!existsSync(serverPkgPath)) return [];
  const serverPkg = JSON.parse(readFileSync(serverPkgPath, 'utf8'));
  const exportsMap = serverPkg.exports && typeof serverPkg.exports === 'object' && !Array.isArray(serverPkg.exports)
    ? serverPkg.exports
    : null;
  if (!exportsMap) return [];
  const subpaths = Object.keys(exportsMap).filter(key => key !== '.' && key.startsWith('./')).sort();
  if (subpaths.length === 0) return [];

  const referenced = new Set();
  for (const dirRel of SERVER_EXPORT_CONSUMER_DIRS) {
    const dirAbs = path.join(rootDir, dirRel);
    if (!existsSync(dirAbs)) continue;
    for (const rel of walkFiles(dirAbs, { skipDirs: new Set(['node_modules', 'dist']) })) {
      if (!CONSUMER_SOURCE_EXT_RE.test(rel)) continue;
      const full = path.join(dirAbs, rel);
      const code = readFileSync(full, 'utf8');
      if (!code.includes('@miyoo/server/')) continue;
      for (const spec of collectAstModuleSpecifiers(code, `${dirRel}/${rel}`)) {
        if (spec.startsWith('@miyoo/server/')) referenced.add(spec);
      }
    }
  }

  const errors = [];
  for (const subpath of subpaths) {
    const spec = `@miyoo/server/${subpath.slice(2)}`;
    if (!referenced.has(spec)) {
      errors.push(
        `[零死子路径] packages/server/package.json#exports 导出子路径 "${subpath}"（${spec}）无任何外部消费方引用，请清理死子路径`,
      );
    }
  }
  return errors;
}

/**
 * 核对单文件跨包裸 any 强转单向棘轮（只减不增，禁止整目录免检）。
 */
export function reconcileCrossPackageAnyCasts({
  foundAnyCastHits,
  baseAnyCasts,
  allSrcFiles,
  update,
  allowNewExemption,
  errors,
}) {
  const nextAnyCasts = {};
  let changed = false;
  for (const [rel, hits] of [...foundAnyCastHits.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    const count = hits.length;
    if (Object.hasOwn(baseAnyCasts, rel)) {
      const baseLimit = baseAnyCasts[rel];
      if (!Number.isInteger(baseLimit) || baseLimit <= 0) {
        errors.push(`[跨包裸 any 强转] 基线数量配置无效：${rel} -> ${JSON.stringify(baseLimit)}`);
      } else if (count < baseLimit) {
        if (update) {
          nextAnyCasts[rel] = count;
          changed = true;
        } else {
          nextAnyCasts[rel] = baseLimit;
          errors.push(`[跨包裸 any 强转] 基线文件已减少裸 any 强转，请运行 npm run check:code-rules -- --update 下调基线：${rel}（当前 ${count} 处，基线 ${baseLimit} 处）`);
        }
      } else {
        nextAnyCasts[rel] = baseLimit;
        if (count > baseLimit) {
          errors.push(`[跨包裸 any 强转] 基线文件新增裸 any 强转（只减不增）：${rel}（当前 ${count} 处，基线 ${baseLimit} 处）`);
        }
      }
    } else if (update && allowNewExemption) {
      nextAnyCasts[rel] = count;
      changed = true;
    } else {
      const detail = hits.map(h => `${h.name}@L${h.line}`).join(', ');
      errors.push(`[跨包裸 any 强转] 禁止对 @miyoo/schema* / @miyoo/server* 导入符号套 /** @type {any} */ 抹除类型检查：${rel}（${detail}）`);
    }
  }
  for (const rel of Object.keys(baseAnyCasts)) {
    if (!foundAnyCastHits.has(rel)) {
      if (update) changed = true;
      else if (!allSrcFiles.has(rel)) {
        errors.push(`[跨包裸 any 强转] 基线文件已删除，请运行 npm run check:code-rules -- --update 移出基线：${rel}`);
      } else {
        errors.push(`[跨包裸 any 强转] 基线文件已清零裸 any 强转，请运行 npm run check:code-rules -- --update 移出基线：${rel}`);
      }
    }
  }
  return { nextAnyCasts, changed };
}
