// @ts-check
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const LIB_ALLOWED_PACKAGES = /^(?:react|@miyoo\/schema)(?:\/|$)/;
const UI_ALLOWED_PACKAGES = /^(?:react|react-dom|@miyoo\/schema|@astryxdesign\/[^/]+|@zhoujieh\/miyoo-design|lucide|lucide-react|morphicons|motion|@paper-design\/shaders-react)(?:\/|$)/;
const API_MODULE_FILE_RE = /(?:^|\/)[^/]+-api(?:-client)?\.mjs$/;
const JS_STRING_LITERAL_RE = /'(?:\\.|[^'\\\n])*'|"(?:\\.|[^"\\\n])*"|`(?:\\.|[^`\\])*`/g;

const baselineFilePath = fileURLToPath(new URL('./api-path-baseline.json', import.meta.url));
const baselineJson = JSON.parse(readFileSync(baselineFilePath, 'utf8'));

/** @type {Readonly<Record<string, number>>} */
export const apiPathBaseline = Object.freeze({ ...(baselineJson?.files ?? {}) });

/**
 * 校验前端底层 `lib/` 与 `ui/` 的单向分层边界：
 * - `lib/`：零外部目录引用，仅允许 `lib/` 内部相对路径以及 `react` / `@miyoo/schema`
 * - `ui/`：只准引 `ui/`、`lib/` 与 `@miyoo/schema`（及已有白名单三方 UI/图标/动效库）
 *
 * @param {string} relative 相对 `packages/canvas/src/` 的 posix 路径
 * @param {readonly string[]} specifiers 该文件解析出的导入路径列表
 * @returns {string[]}
 */
export function layeringImportViolations(relative, specifiers) {
  const isLib = relative.startsWith('lib/');
  const isUi = relative.startsWith('ui/');
  if (!isLib && !isUi) return [];
  /** @type {string[]} */
  const found = [];
  const dir = path.posix.dirname(relative);

  for (const raw of specifiers) {
    const specifier = String(raw ?? '').trim();
    if (!specifier) continue;
    if (specifier.startsWith('.')) {
      const resolved = path.posix.normalize(path.posix.join(dir, specifier));
      if (isLib && !resolved.startsWith('lib/')) {
        found.push(`${relative} 禁止 lib/ 引用外部目录：${specifier}`);
      } else if (isUi && !resolved.startsWith('ui/') && !resolved.startsWith('lib/')) {
        found.push(`${relative} 禁止 ui/ 反向引用业务域：${specifier}`);
      }
      continue;
    }
    if (isLib && !LIB_ALLOWED_PACKAGES.test(specifier)) {
      found.push(`${relative} 禁止 lib/ 引入外部包：${specifier}`);
    } else if (isUi && !UI_ALLOWED_PACKAGES.test(specifier)) {
      found.push(`${relative} 禁止 ui/ 引入未授权包：${specifier}`);
    }
  }
  return found;
}

/**
 * 判断文件是否属于允许存放 `/api/` 路径字面量的领域 API 模块（`*-api.mjs` / `*-api-client.mjs`）。
 * @param {string} relative
 * @returns {boolean}
 */
export function isApiModuleFile(relative) {
  return API_MODULE_FILE_RE.test(relative);
}

/**
 * 统计源码字符串/模板字面量（剔除注释后）中 `/api/` 路径字面量出现次数。
 * @param {string} source
 * @returns {number}
 */
export function countApiPathLiterals(source) {
  const stripped = String(source ?? '')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:\\])\/\/[^\n]*/g, '$1');
  let count = 0;
  for (const match of stripped.matchAll(JS_STRING_LITERAL_RE)) {
    if (match[0].includes('/api/')) count += 1;
  }
  return count;
}

/**
 * 校验非 `*-api.mjs` / `*-api-client.mjs` 文件的 `/api/` 字面量只降不升棘轮。
 * @param {string} source
 * @param {string} relative
 * @param {Readonly<Record<string, number>>} [baseline]
 * @returns {string[]}
 */
export function apiPathRatchetViolations(source, relative, baseline = apiPathBaseline) {
  if (isApiModuleFile(relative)) return [];
  const count = countApiPathLiterals(source);
  const limit = Object.hasOwn(baseline, relative) ? baseline[relative] : 0;
  if (count <= limit) return [];
  if (limit === 0) {
    return [`${relative} 禁止在 *-api.mjs / *-api-client.mjs 之外新增 '/api/' 路径字面量（发现 ${count} 处，请收口至所属领域 *-api.mjs）`];
  }
  return [`${relative} 散落 '/api/' 路径字面量超出存量棘轮上限（当前 ${count} 处，上限 ${limit} 处）`];
}
