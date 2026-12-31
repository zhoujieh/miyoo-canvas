import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// 防回归守卫：单测进程未设置 MIYOO_HOME（或指向真实 ~/.miyoo）时，
// 自动重定向到进程级临时目录并在退出时清理，避免污染真实用户目录。
const defaultRealHome = path.resolve(os.homedir(), '.miyoo');
const current = process.env.MIYOO_HOME?.trim();

if (!current || path.resolve(current) === defaultRealHome) {
  const isolated = mkdtempSync(path.join(os.tmpdir(), 'miyoo-test-home-'));
  process.env.MIYOO_HOME = isolated;
  process.once('exit', () => {
    try {
      rmSync(isolated, { recursive: true, force: true });
    } catch {
      // 退出阶段忽略临时目录已被提前移除的情况。
    }
  });
}
