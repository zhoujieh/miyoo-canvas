// @ts-check
import path from 'node:path';

const LIB_ALLOWED_PACKAGES = /^(?:react|@miyoo\/schema)(?:\/|$)/;
const UI_ALLOWED_PACKAGES = /^(?:react|react-dom|@miyoo\/schema|@astryxdesign\/[^/]+|@zhoujieh\/miyoo-design|lucide|lucide-react|morphicons|motion|@paper-design\/shaders-react)(?:\/|$)/;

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
