import { execFileSync } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { repoConventionViolations } from './check-repo-conventions.mjs';
import { IGNORED_SYSTEM_FILES as IGNORED_FILES } from './fs-utils.mjs';

const defaultRoot = fileURLToPath(new URL('../', import.meta.url));
const FORBIDDEN_RELEASE_SEGMENTS = new Set([
  'node_modules',
  'examples',
  'test',
  'e2e',
  'audit',
  'src',
  'scripts',
  'docs',
]);
const FORBIDDEN_RELEASE_FILES = new Set([
  'package.json',
  'package-lock.json',
  'AGENTS.md',
  'CLAUDE.md',
  'GEMINI.md',
  'PROVENANCE.md',
]);

export const DEFAULT_RELEASE_BRANCH = 'release';

function assertNonEmptyFile(filePath, label) {
  if (!existsSync(filePath)) {
    throw new Error(`缺少发布必需文件：${label} (${filePath})`);
  }
  const info = statSync(filePath);
  if (!info.isFile() || info.size === 0) {
    throw new Error(`发布必需文件为空或不是普通文件：${label} (${filePath})`);
  }
}

function collectReleaseDistFiles(dir, relPrefix = '') {
  if (!existsSync(dir)) return [];
  const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  const files = [];
  for (const entry of entries) {
    if (IGNORED_FILES.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
    if (entry.isSymbolicLink()) {
      throw new Error(`发布产物目录不允许包含符号链接：${rel}`);
    }
    if (entry.isDirectory()) {
      files.push(...collectReleaseDistFiles(full, rel));
    } else if (entry.isFile()) {
      if (entry.name.endsWith('.map')) continue;
      const info = statSync(full);
      if (info.size === 0) {
        throw new Error(`发布产物文件为空：${rel}`);
      }
      files.push({ src: full, rel, bytes: info.size });
    }
  }
  return files;
}

function mapRuntimeRequiredToReleaseRel(rel) {
  if (rel.startsWith('server/')) return `packages/server/dist/${rel.slice('server/'.length)}`;
  if (rel.startsWith('canvas-dist/')) return `packages/canvas/dist/${rel.slice('canvas-dist/'.length)}`;
  return `packages/mcp/dist/${rel}`;
}

/**
 * Rewrite root `orca-plugin.json` for the slim release layout so its worker
 * entrypoint and panel entrypoint point to `worker/main.mjs` and `panels/panel.html`.
 */
export function transformReleaseManifest(rawManifest) {
  const manifest = JSON.parse(JSON.stringify(rawManifest));
  manifest.main = 'worker/main.mjs';
  if (Array.isArray(manifest.contributes?.panels)) {
    manifest.contributes.panels = manifest.contributes.panels.map((panel, index) => {
      if (!panel || typeof panel !== 'object') return panel;
      if (panel.id === 'miyoo-status' || index === 0) {
        return { ...panel, entry: 'panels/panel.html' };
      }
      return panel;
    });
  }
  return manifest;
}

/**
 * Inspect an assembled release directory and verify manifest references,
 * runtime artifacts, and absence of non-runtime source/dev/node_modules files.
 */
export function verifyReleaseTree(releaseDir) {
  const manifestPath = path.join(releaseDir, 'orca-plugin.json');
  assertNonEmptyFile(manifestPath, 'orca-plugin.json');
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));

  if (manifest.main !== 'worker/main.mjs') {
    throw new Error(`精简发布包 orca-plugin.json main 必须为 worker/main.mjs，实际为 ${manifest.main}`);
  }
  assertNonEmptyFile(path.join(releaseDir, manifest.main), manifest.main);

  if (typeof manifest.icon !== 'string' || !manifest.icon) {
    throw new Error('精简发布包 orca-plugin.json 缺少 icon');
  }
  assertNonEmptyFile(path.join(releaseDir, manifest.icon), manifest.icon);

  const panels = manifest.contributes?.panels ?? [];
  if (!panels.length) {
    throw new Error('精简发布包 orca-plugin.json 缺少 contributes.panels');
  }
  for (const panel of panels) {
    if (!panel?.entry) throw new Error(`精简发布包面板缺少 entry: ${panel?.id}`);
    assertNonEmptyFile(path.join(releaseDir, panel.entry), panel.entry);
  }

  for (const requiredDoc of ['README.md', 'CHANGELOG.md', 'LICENSE']) {
    assertNonEmptyFile(path.join(releaseDir, requiredDoc), requiredDoc);
  }

  for (const requiredAsset of [
    'assets/starter-project/canvas/canvas.json',
    'assets/starter-project/canvas/layout.json',
  ]) {
    assertNonEmptyFile(path.join(releaseDir, requiredAsset), requiredAsset);
  }

  for (const workerFile of ['worker/main.mjs', 'worker/update-runner.mjs']) {
    const full = path.join(releaseDir, workerFile);
    assertNonEmptyFile(full, workerFile);
    const code = readFileSync(full, 'utf8');
    if (/from\s+['"]@miyoo\//.test(code) || /from\s+['"]\.\.?\//.test(code)) {
      throw new Error(`精简发布包 ${workerFile} 仍包含外部或相对源码依赖，无法脱离 node_modules 运行`);
    }
  }

  const runtimeManifestPath = path.join(releaseDir, 'packages/mcp/dist/runtime-manifest.json');
  assertNonEmptyFile(runtimeManifestPath, 'packages/mcp/dist/runtime-manifest.json');
  const runtimeManifest = JSON.parse(readFileSync(runtimeManifestPath, 'utf8'));
  if (runtimeManifest.version !== manifest.version) {
    throw new Error(
      `精简发布包 runtime-manifest.json (${runtimeManifest.version}) 与 orca-plugin.json (${manifest.version}) 版本不一致`,
    );
  }
  for (const reqRel of runtimeManifest.requiredFiles ?? []) {
    const releaseRel = mapRuntimeRequiredToReleaseRel(reqRel);
    assertNonEmptyFile(path.join(releaseDir, releaseRel), releaseRel);
  }

  const files = [];
  let totalBytes = 0;
  function walk(dir, prefix = '') {
    const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (entry.name === '.git' && !prefix) continue;
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      const full = path.join(dir, entry.name);
      const lst = lstatSync(full);
      if (lst.isSymbolicLink()) {
        throw new Error(`精简发布包不允许包含符号链接：${rel}`);
      }
      if (FORBIDDEN_RELEASE_SEGMENTS.has(entry.name)) {
        throw new Error(`精简发布包禁止包含非运行目录/文件：${rel}`);
      }
      if (!prefix && FORBIDDEN_RELEASE_FILES.has(entry.name)) {
        throw new Error(`精简发布包禁止包含开发清单文件：${rel}`);
      }
      if (lst.isDirectory()) {
        walk(full, rel);
      } else if (lst.isFile()) {
        files.push({ path: rel, bytes: lst.size });
        totalBytes += lst.size;
      }
    }
  }
  walk(releaseDir);

  return {
    version: manifest.version,
    pluginId: manifest.id,
    fileCount: files.length,
    totalBytes,
    files,
  };
}

function assertSafeOutDir(rootDir, outDir) {
  const resolvedRoot = path.resolve(rootDir);
  const resolvedOut = path.resolve(outDir);
  const fsRoot = path.parse(resolvedOut).root;
  if (resolvedOut === resolvedRoot || resolvedOut === fsRoot || resolvedOut === path.resolve(homedir())) {
    throw new Error(`拒绝写入危险的输出目录：${resolvedOut}`);
  }
}

function syncDirContents(srcDir, dstDir) {
  mkdirSync(dstDir, { recursive: true });
  for (const existing of readdirSync(dstDir, { withFileTypes: true })) {
    if (existing.name === '.git') continue;
    rmSync(path.join(dstDir, existing.name), { recursive: true, force: true });
  }
  function copyTree(from, to) {
    mkdirSync(to, { recursive: true });
    for (const entry of readdirSync(from, { withFileTypes: true })) {
      const srcPath = path.join(from, entry.name);
      const dstPath = path.join(to, entry.name);
      if (entry.isDirectory()) copyTree(srcPath, dstPath);
      else if (entry.isFile()) copyFileSync(srcPath, dstPath);
    }
  }
  copyTree(srcDir, dstDir);
}

/**
 * Assemble the slim plugin release file tree into `outDir` after running
 * repository convention and dist-parity checks.
 */
export function buildReleaseTree({ rootDir = defaultRoot, outDir, checkDist = true } = {}) {
  if (!outDir) {
    throw new Error('必须指定 outDir 输出目录');
  }
  const resolvedRoot = path.resolve(rootDir);
  const resolvedOut = path.resolve(outDir);
  assertSafeOutDir(resolvedRoot, resolvedOut);

  if (checkDist) {
    const violations = repoConventionViolations(resolvedRoot, { checkDist: true });
    if (violations.length) {
      throw new Error(`精简发布前规范与构建校验未通过：\n${violations.join('\n')}`);
    }
  }

  const rootManifestPath = path.join(resolvedRoot, 'orca-plugin.json');
  assertNonEmptyFile(rootManifestPath, 'orca-plugin.json');
  const rootManifest = JSON.parse(readFileSync(rootManifestPath, 'utf8'));
  const releaseManifest = transformReleaseManifest(rootManifest);

  const staticCopies = [
    ['README.md', 'README.md'],
    ['CHANGELOG.md', 'CHANGELOG.md'],
    ['LICENSE', 'LICENSE'],
    [releaseManifest.icon, releaseManifest.icon],
    ['assets/starter-project/canvas/canvas.json', 'assets/starter-project/canvas/canvas.json'],
    ['assets/starter-project/canvas/layout.json', 'assets/starter-project/canvas/layout.json'],
    ['packages/plugin/dist/main.mjs', 'worker/main.mjs'],
    ['packages/plugin/dist/update-runner.mjs', 'worker/update-runner.mjs'],
    ['packages/plugin/panels/panel.html', 'panels/panel.html'],
    ['packages/plugin/panels/panel.css', 'panels/panel.css'],
    ['packages/plugin/panels/panel.mjs', 'panels/panel.mjs'],
    ['packages/plugin/panels/panel-render.mjs', 'panels/panel-render.mjs'],
  ];

  const distFiles = [
    ...collectReleaseDistFiles(path.join(resolvedRoot, 'packages/server/dist'), 'packages/server/dist'),
    ...collectReleaseDistFiles(path.join(resolvedRoot, 'packages/mcp/dist'), 'packages/mcp/dist'),
    ...collectReleaseDistFiles(path.join(resolvedRoot, 'packages/canvas/dist'), 'packages/canvas/dist'),
  ];

  const stageDir = mkdtempSync(path.join(tmpdir(), 'miyoo-release-stage-'));
  try {
    writeFileSync(
      path.join(stageDir, 'orca-plugin.json'),
      `${JSON.stringify(releaseManifest, null, 2)}\n`,
      'utf8',
    );
    for (const [srcRel, dstRel] of staticCopies) {
      const srcPath = path.join(resolvedRoot, srcRel);
      assertNonEmptyFile(srcPath, srcRel);
      const dstPath = path.join(stageDir, dstRel);
      mkdirSync(path.dirname(dstPath), { recursive: true });
      copyFileSync(srcPath, dstPath);
    }
    for (const item of distFiles) {
      const dstPath = path.join(stageDir, item.rel);
      mkdirSync(path.dirname(dstPath), { recursive: true });
      copyFileSync(item.src, dstPath);
    }

    const summary = verifyReleaseTree(stageDir);
    syncDirContents(stageDir, resolvedOut);
    return {
      ok: true,
      outDir: resolvedOut,
      ...summary,
    };
  } finally {
    rmSync(stageDir, { recursive: true, force: true });
  }
}

function runGit(rootDir, args, { env = process.env, input = undefined } = {}) {
  return execFileSync('git', args, {
    cwd: rootDir,
    env,
    input,
    encoding: 'utf8',
  }).trim();
}

function resolveBranchTree(rootDir, branch) {
  try {
    return runGit(rootDir, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}^{tree}`]);
  } catch {
    return null;
  }
}

function resolveBranchHead(rootDir, branch) {
  try {
    return runGit(rootDir, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`]);
  } catch {
    return null;
  }
}

/**
 * Create or update a local slim release branch using an isolated temporary
 * Git index and staging directory without touching working tree, HEAD, or pushing.
 */
export function buildReleaseBranch({
  rootDir = defaultRoot,
  branch = DEFAULT_RELEASE_BRANCH,
  commitMessage = null,
  checkDist = true,
} = {}) {
  if (!branch || typeof branch !== 'string' || !/^[A-Za-z0-9._/-]+$/.test(branch) || branch.includes('..')) {
    throw new Error(`非法发布分支名称：${branch}`);
  }
  const resolvedRoot = path.resolve(rootDir);
  const stageDir = mkdtempSync(path.join(tmpdir(), 'miyoo-release-branch-'));
  const tmpIndex = path.join(stageDir, '.tmp-git-index');
  const workDir = path.join(stageDir, 'tree');

  try {
    const built = buildReleaseTree({ rootDir: resolvedRoot, outDir: workDir, checkDist });
    const gitDir = runGit(resolvedRoot, ['rev-parse', '--absolute-git-dir']);
    const indexEnv = {
      ...process.env,
      GIT_DIR: gitDir,
      GIT_WORK_TREE: workDir,
      GIT_INDEX_FILE: tmpIndex,
    };
    runGit(resolvedRoot, ['add', '-A'], { env: indexEnv });
    const treeSha = runGit(resolvedRoot, ['write-tree'], { env: indexEnv });

    const existingTree = resolveBranchTree(resolvedRoot, branch);
    const parentSha = resolveBranchHead(resolvedRoot, branch);
    if (existingTree && existingTree === treeSha && parentSha) {
      return {
        ok: true,
        branch,
        commitSha: parentSha,
        treeSha,
        unchanged: true,
        version: built.version,
        pluginId: built.pluginId,
        fileCount: built.fileCount,
        totalBytes: built.totalBytes,
        files: built.files,
      };
    }

    const message = commitMessage || `chore(release): build slim plugin release v${built.version}`;
    const commitArgs = ['commit-tree', treeSha, ...(parentSha ? ['-p', parentSha] : []), '-m', message];
    const commitSha = runGit(resolvedRoot, commitArgs, { env: { ...process.env, GIT_DIR: gitDir } });
    runGit(resolvedRoot, ['update-ref', `refs/heads/${branch}`, commitSha], {
      env: { ...process.env, GIT_DIR: gitDir },
    });

    return {
      ok: true,
      branch,
      commitSha,
      treeSha,
      unchanged: false,
      version: built.version,
      pluginId: built.pluginId,
      fileCount: built.fileCount,
      totalBytes: built.totalBytes,
      files: built.files,
    };
  } finally {
    rmSync(stageDir, { recursive: true, force: true });
  }
}

function parseCliArgs(argv) {
  const parsed = {
    rootDir: defaultRoot,
    outDir: null,
    branch: null,
    message: null,
    build: false,
    json: false,
    help: false,
    checkDist: true,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') parsed.help = true;
    else if (arg === '--json') parsed.json = true;
    else if (arg === '--build') parsed.build = true;
    else if (arg === '--skip-check-dist') parsed.checkDist = false;
    else if (arg === '--out') parsed.outDir = argv[++i] ?? null;
    else if (arg.startsWith('--out=')) parsed.outDir = arg.slice('--out='.length);
    else if (arg === '--branch') {
      const next = argv[i + 1];
      if (next && !next.startsWith('-')) {
        parsed.branch = next;
        i += 1;
      } else {
        parsed.branch = DEFAULT_RELEASE_BRANCH;
      }
    } else if (arg.startsWith('--branch=')) {
      parsed.branch = arg.slice('--branch='.length) || DEFAULT_RELEASE_BRANCH;
    } else if (arg === '--root') parsed.rootDir = path.resolve(argv[++i] ?? '.');
    else if (arg.startsWith('--root=')) parsed.rootDir = path.resolve(arg.slice('--root='.length));
    else if (arg === '--message' || arg === '-m') parsed.message = argv[++i] ?? null;
    else throw new Error(`不支持的参数：${arg}`);
  }
  if (!parsed.help && !parsed.outDir && !parsed.branch) {
    throw new Error('请指定 --out <目录> 或 --branch [分支名]（查看帮助：--help）');
  }
  return parsed;
}

function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  try {
    const opts = parseCliArgs(process.argv.slice(2));
    if (opts.help) {
      console.log('用法：npm run release:branch -- [--out <目录>] [--branch [分支名]] [--build] [--json]');
    } else {
      if (opts.build) {
        execFileSync('npm', ['run', 'build'], { cwd: opts.rootDir, stdio: opts.json ? 'ignore' : 'inherit' });
      }
      const outResult = opts.outDir
        ? buildReleaseTree({ rootDir: opts.rootDir, outDir: opts.outDir, checkDist: opts.checkDist })
        : null;
      const branchResult = opts.branch
        ? buildReleaseBranch({
          rootDir: opts.rootDir,
          branch: opts.branch,
          commitMessage: opts.message,
          checkDist: opts.checkDist,
        })
        : null;
      const payload = {
        ok: true,
        version: (branchResult ?? outResult).version,
        pluginId: (branchResult ?? outResult).pluginId,
        fileCount: (branchResult ?? outResult).fileCount,
        totalBytes: (branchResult ?? outResult).totalBytes,
        ...(outResult ? { outDir: outResult.outDir } : {}),
        ...(branchResult ? {
          branch: branchResult.branch,
          commitSha: branchResult.commitSha,
          treeSha: branchResult.treeSha,
          unchanged: branchResult.unchanged,
        } : {}),
        files: (branchResult ?? outResult).files,
      };
      if (opts.json) {
        console.log(JSON.stringify(payload, null, 2));
      } else {
        console.log(`已生成精简发布包 v${payload.version}：${payload.fileCount} 个文件，共 ${formatBytes(payload.totalBytes)}`);
        if (outResult) console.log(`- 输出目录：${outResult.outDir}`);
        if (branchResult) {
          console.log(
            `- 本地分支：${branchResult.branch} (${branchResult.commitSha.slice(0, 7)}${branchResult.unchanged ? '，内容未变化' : ''}) — 未推送、未打 Tag`,
          );
        }
      }
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
