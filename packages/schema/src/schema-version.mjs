// @ts-check

export const SCHEMA_VERSION = 'miyoo/0';

/**
 * 解析受支持的 schema 版本表示：
 * - "miyoo/<n>"（如 "miyoo/0"、"miyoo/1"）
 * - semver 字符串 "x.y" / "x.y.z"（可选前导 "v"）
 * - 非负整数
 * @param {unknown} value
 * @returns {{ family: 'numeric' | 'miyoo' | 'semver', parts: number[], tag: string } | null}
 */
export function parseSchemaVersion(value) {
  if (typeof value === 'number' && Number.isInteger(value) && value >= 0) {
    return { family: 'numeric', parts: [value], tag: String(value) };
  }
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  const miyooMatch = /^miyoo\/(\d+)$/.exec(trimmed);
  if (miyooMatch) {
    const n = Number(miyooMatch[1]);
    return { family: 'miyoo', parts: [n], tag: `miyoo-${n}` };
  }
  const semverMatch = /^v?(\d+)\.(\d+)(?:\.(\d+))?$/.exec(trimmed);
  if (semverMatch) {
    const parts = [
      Number(semverMatch[1]),
      Number(semverMatch[2]),
      semverMatch[3] !== undefined ? Number(semverMatch[3]) : 0,
    ];
    const tag = trimmed.startsWith('v') ? trimmed.slice(1) : trimmed;
    return { family: 'semver', parts, tag };
  }
  return null;
}

/**
 * 比较两个 schema 版本：a < b 返回 -1，相等返回 0，a > b 返回 1，族系不兼容或格式非法返回 null
 * @param {unknown} a
 * @param {unknown} b
 * @returns {-1 | 0 | 1 | null}
 */
export function compareSchemaVersions(a, b) {
  const pa = parseSchemaVersion(a);
  const pb = parseSchemaVersion(b);
  if (!pa || !pb || pa.family !== pb.family) return null;
  const len = Math.max(pa.parts.length, pb.parts.length);
  for (let i = 0; i < len; i += 1) {
    const da = pa.parts[i] ?? 0;
    const db = pb.parts[i] ?? 0;
    if (da < db) return -1;
    if (da > db) return 1;
  }
  return 0;
}
