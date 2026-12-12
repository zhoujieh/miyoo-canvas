import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

// 仅供显式运行的历史实验工具使用。一次性材料留在封存时的 Git 对象中。
export const revision = '07fa85259826d347dea1ee6edf4dcb6d9efe0f6a';
export function frozenFile(file) {
  return execFileSync('git', ['show', revision + ':' + file], {
    cwd: fileURLToPath(new URL('../../', import.meta.url)),
    maxBuffer: 20 * 1024 * 1024,
  });
}
export const input = name => frozenFile('probes/ablation/' + name).toString('utf8');
