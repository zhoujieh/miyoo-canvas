import { pathToFileURL } from 'node:url';

export var MIN_NODE_MAJOR = 22;
export var MIN_NODE_MINOR = 13;
export var MIN_NODE_VERSION = MIN_NODE_MAJOR + '.' + MIN_NODE_MINOR + '.0';

/**
 * 校验 Node.js 版本是否满足最低要求（兼容 Node 18/20 语法）。
 */
export function parseNodeVersion(version) {
  var text = typeof version === 'string' ? version.trim() : '';
  if (text.charAt(0) === 'v') text = text.slice(1);
  var parts = text.split('.');
  var major = Number(parts[0]);
  var minor = Number(parts[1] || 0);
  var patch = Number(parts[2] || 0);
  if (!Number.isFinite(major) || !Number.isFinite(minor) || !Number.isFinite(patch)) {
    return null;
  }
  return { major: major, minor: minor, patch: patch };
}

export function isSupportedNodeVersion(version) {
  var parsed = parseNodeVersion(version);
  if (!parsed) return false;
  if (parsed.major > MIN_NODE_MAJOR) return true;
  if (parsed.major < MIN_NODE_MAJOR) return false;
  return parsed.minor >= MIN_NODE_MINOR;
}

export function formatNodeVersionError(currentVersion) {
  var current = currentVersion || 'unknown';
  return [
    '[miyoo-node] Node.js 版本过低：当前 ' + current + '，要求 >= ' + MIN_NODE_VERSION + '（推荐 Node 24）。',
    '可能原因：PATH 中存在旧版 npm/node 包装脚本（例如优先走 nvm 的 Node 20）。',
    '切换方式：在仓库根目录执行 `nvm use`（读取 .nvmrc），或改用 Node 24 自带的 npm（如 `/usr/local/bin/npm`）后再重试。',
  ].join('\n');
}

export function checkNodeVersion(currentVersion, stderr) {
  var version = currentVersion === undefined ? process.version : currentVersion;
  var writeErr = stderr || function (msg) { console.error(msg); };
  if (isSupportedNodeVersion(version)) return 0;
  writeErr(formatNodeVersionError(version));
  return 1;
}

var isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  process.exit(checkNodeVersion());
}
