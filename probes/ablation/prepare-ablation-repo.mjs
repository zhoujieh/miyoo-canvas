import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash, randomBytes, randomInt } from 'node:crypto';
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { chmod, mkdir, rm, statfs, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  findLeakHits,
  GENERAL_LEAK_PATTERNS,
  HOST_PATH_PATTERNS,
  patternsForRepoPath,
  ROOT_AND_PROMPT_EXTRA_PATTERNS,
} from './leak-rules.mjs';

const repoRoot = fileURLToPath(new URL('../../', import.meta.url));
const manifests = JSON.parse(readFileSync(fileURLToPath(new URL('./manifests.json', import.meta.url)), 'utf8'));
const baselineCommit = manifests.baselineCommit;
const taskInputPath = fileURLToPath(new URL('./task-input.md', import.meta.url));
const NEUTRAL_BRANCH = 'main';

function sha256Buffer(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

function parseCli(argv) {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const opts = {
    outRoot: '/tmp',
    sealOut: path.join(repoRoot, '.artifacts', `ablation-seal-v2-${stamp}-${randomBytes(4).toString('hex')}.json`),
    seed: null,
    verifyBuilds: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--out-root' && argv[i + 1]) opts.outRoot = path.resolve(argv[++i]);
    else if (arg === '--seal-out' && argv[i + 1]) opts.sealOut = path.resolve(argv[++i]);
    else if (arg === '--seed' && argv[i + 1]) opts.seed = argv[++i];
    else if (arg === '--verify-builds') opts.verifyBuilds = true;
  }
  return opts;
}

function createRng(seedStr) {
  if (!seedStr) return (max) => randomInt(max);
  let state = sha256Buffer(Buffer.from(seedStr, 'utf8'));
  return (max) => {
    state = sha256Buffer(Buffer.from(state, 'hex'));
    return Buffer.from(state, 'hex').readUInt32BE(0) % max;
  };
}

function makeUniqueToken(prefix, seen, nextInt) {
  for (;;) {
    const bytes = nextInt ? Array.from({ length: 4 }, () => nextInt(256).toString(16).padStart(2, '0')).join('') : randomBytes(4).toString('hex');
    const token = `${prefix}-${bytes}`;
    if (!seen.has(token)) {
      seen.add(token);
      return token;
    }
  }
}

function shuffleWith(items, nextInt) {
  const arr = [...items];
  for (let i = arr.length - 1; i > 0; i--) {
    const j = nextInt(i + 1);
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

function readBaselineBlob(relPath) {
  return execFileSync('git', ['show', `${baselineCommit}:${relPath}`], {
    cwd: repoRoot,
    maxBuffer: 20 * 1024 * 1024,
  });
}

function listBaselineTree() {
  const lines = execFileSync('git', ['-c', 'core.quotePath=false', 'ls-tree', '-r', baselineCommit], {
    cwd: repoRoot,
    encoding: 'utf8',
  })
    .trim()
    .split(/\r?\n/)
    .filter(Boolean);
  return lines.map(line => {
    const [meta, filePath] = line.split('\t');
    const [mode] = meta.split(' ');
    return { path: filePath, mode };
  });
}

function listCurrentTrackedFiles() {
  const lines = execFileSync('git', ['-c', 'core.quotePath=false', 'ls-files', '-s'], {
    cwd: repoRoot,
    encoding: 'utf8',
  })
    .trim()
    .split(/\r?\n/)
    .filter(Boolean);
  return lines.map(line => {
    const [meta, filePath] = line.split('\t');
    const [mode] = meta.split(' ');
    return { path: filePath, mode };
  });
}

function gitIn(cwd, args, extraEnv = {}) {
  return execFileSync('git', args, {
    cwd,
    env: { ...process.env, ...extraEnv },
    encoding: 'utf8',
    maxBuffer: 20 * 1024 * 1024,
  });
}

function copyNodeModulesNative(targetDir) {
  const copied = [];
  const rootNm = path.join(repoRoot, 'node_modules');
  if (existsSync(rootNm)) {
    execFileSync('/bin/cp', ['-pR', rootNm, path.join(targetDir, 'node_modules')]);
    copied.push('node_modules');
  }
  const packagesDir = path.join(repoRoot, 'packages');
  if (existsSync(packagesDir)) {
    for (const pkg of readdirSync(packagesDir)) {
      const pkgNm = path.join(packagesDir, pkg, 'node_modules');
      const dstPkgDir = path.join(targetDir, 'packages', pkg);
      if (existsSync(pkgNm) && existsSync(dstPkgDir)) {
        execFileSync('/bin/cp', ['-pR', pkgNm, path.join(dstPkgDir, 'node_modules')]);
        copied.push(`packages/${pkg}/node_modules`);
      }
    }
  }
  return copied;
}

function auditSymlinkContainment(rootDir, forbiddenRoot) {
  const realRoot = realpathSync(rootDir);
  const realForbidden = realpathSync(forbiddenRoot);
  const escaped = [];
  let symlinkCount = 0;

  function scan(dir, relPrefix = '') {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      if (rel === '.git') continue;
      const full = path.join(dir, entry.name);
      const st = lstatSync(full);
      if (st.isSymbolicLink()) {
        symlinkCount++;
        const resolved = existsSync(full) ? realpathSync(full) : null;
        const staysInside = resolved !== null && (resolved === realRoot || resolved.startsWith(`${realRoot}${path.sep}`));
        const hitsForbidden = resolved !== null && (resolved === realForbidden || resolved.startsWith(`${realForbidden}${path.sep}`));
        if (!staysInside || hitsForbidden) escaped.push({ rel, resolved });
        if (!rel.startsWith('node_modules/') && !/^packages\/[^/]+\/node_modules\//.test(rel)) {
          escaped.push({ rel, reason: 'unexpected_non_dependency_symlink', resolved });
        }
      } else if (entry.isDirectory()) {
        scan(full, rel);
      }
    }
  }

  scan(rootDir);
  return { symlinkCount, escaped };
}

function verifyNoAncestorInstructionDocs(targetDir) {
  const realTarget = realpathSync(targetDir);
  const ancestorsChecked = [];
  let cursor = path.dirname(realTarget);
  for (;;) {
    for (const name of ['AGENTS.md', 'CLAUDE.md', 'GEMINI.md', '.git']) {
      const probe = path.join(cursor, name);
      assert.equal(existsSync(probe), false, `独立目录父级存在祖先文件冲突: ${probe}`);
    }
    ancestorsChecked.push(cursor);
    const parent = path.dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
  return ancestorsChecked;
}

function runCommand(cwd, bin, args) {
  const nodeDir = path.dirname(process.execPath);
  const res = spawnSync(bin, args, {
    cwd,
    env: { ...process.env, PATH: `${nodeDir}:${process.env.PATH ?? ''}` },
    encoding: 'utf8',
    maxBuffer: 20 * 1024 * 1024,
  });
  const combined = `${res.stdout ?? ''}\n${res.stderr ?? ''}`;
  const outputLeaks = findLeakHits(combined, GENERAL_LEAK_PATTERNS);
  assert.deepEqual(outputLeaks, [], `命令 ${args.join(' ')} 输出命中泄漏特征: ${JSON.stringify(outputLeaks)}`);
  return {
    cmd: `${path.basename(bin)} ${args.join(' ')}`,
    status: res.status ?? 1,
    leakFreeOutput: true,
    tail: combined.trim().split(/\r?\n/).slice(-6).join('\n'),
  };
}

const opts = parseCli(process.argv.slice(2));
const resolvedOutRoot = realpathSync(opts.outRoot);
const realWorkspace = realpathSync(repoRoot);
assert.equal(
  resolvedOutRoot === realWorkspace || resolvedOutRoot.startsWith(`${realWorkspace}${path.sep}`),
  false,
  `输出根目录必须在任务工作区之外: ${resolvedOutRoot}`,
);
assert.equal(/\/oacp-501\//.test(resolvedOutRoot), false, `禁止落在短寿命执行器沙盒目录内: ${resolvedOutRoot}`);

// Disk capacity preflight (9 isolated copies * ~160 MiB ≈ 1.44 GiB; require >= 5 GiB free)
const fsStats = await statfs(resolvedOutRoot);
const freeBytes = Number(fsStats.bavail) * Number(fsStats.bsize);
const freeGiB = Number((freeBytes / (1024 ** 3)).toFixed(2));
assert.ok(freeGiB >= 5, `磁盘可用空间不足 (${freeGiB} GiB < 5 GiB)`);

const taskInputBuf = readFileSync(taskInputPath);
const taskInputText = taskInputBuf.toString('utf8');
assert.ok(taskInputText.includes(manifests.taskPrompt), 'task-input.md 未逐字包含预登记试题');
assert.deepEqual(
  findLeakHits(taskInputText, [...GENERAL_LEAK_PATTERNS, ...ROOT_AND_PROMPT_EXTRA_PATTERNS]),
  [],
  'task-input.md 含禁用或提示性词汇',
);

const baselineEntries = listBaselineTree();
const baselineMdEntries = baselineEntries.filter(e => e.path.endsWith('.md'));
const commonEntries = listCurrentTrackedFiles().filter(
  e => !e.path.endsWith('.md') && !e.path.startsWith('probes/ablation/') && !e.path.startsWith('.artifacts/'),
);

const commonBlobs = new Map();
for (const entry of commonEntries) {
  const absPath = path.join(repoRoot, entry.path);
  const buf = readFileSync(absPath);
  const st = lstatSync(absPath);
  const mode = (st.mode & 0o111) ? '100755' : '100644';
  commonBlobs.set(entry.path, { buf, mode, sha256: sha256Buffer(buf) });
}

const groupMdPayloads = {};
for (const groupId of ['A', 'B', 'C']) {
  const map = new Map();
  if (groupId === 'A') {
    for (const entry of baselineMdEntries) {
      const buf = readBaselineBlob(entry.path);
      map.set(entry.path, { buf, mode: entry.mode, sha256: sha256Buffer(buf) });
    }
  } else {
    const rootBuf = Buffer.from(manifests.minimalRootContent['AGENTS.md'], 'utf8');
    map.set('AGENTS.md', { buf: rootBuf, mode: '100644', sha256: sha256Buffer(rootBuf) });
    for (const doc of manifests.groups[groupId].baselineDomainDocs) {
      const buf = readBaselineBlob(doc.path);
      map.set(doc.path, { buf, mode: '100644', sha256: sha256Buffer(buf) });
    }
  }
  groupMdPayloads[groupId] = map;
}

const nextInt = createRng(opts.seed);
const usedTokens = new Set();
const neutralGitEnv = {
  GIT_AUTHOR_NAME: 'Workspace',
  GIT_AUTHOR_EMAIL: 'dev@local.invalid',
  GIT_AUTHOR_DATE: '2026-01-01T00:00:00Z',
  GIT_COMMITTER_NAME: 'Workspace',
  GIT_COMMITTER_EMAIL: 'dev@local.invalid',
  GIT_COMMITTER_DATE: '2026-01-01T00:00:00Z',
};

// Create 9 truly independent clean Git directories from single-tree export (zero git clone, zero shared objects)
const runRecords = [];
const ancestorsVerified = verifyNoAncestorInstructionDocs(resolvedOutRoot);

for (let i = 0; i < manifests.runOrder.length; i++) {
  const runNumber = i + 1;
  const groupId = manifests.runOrder[i];
  const runBlindId = makeUniqueToken('run', usedTokens, opts.seed ? nextInt : null);
  const judgeBlindId = makeUniqueToken('sub', usedTokens, opts.seed ? nextInt : null);
  const dirName = makeUniqueToken('ws', usedTokens, opts.seed ? nextInt : null);
  const runDir = path.join(resolvedOutRoot, dirName);
  assert.equal(existsSync(runDir), false, `目录已存在: ${runDir}`);
  await mkdir(runDir, { recursive: true, mode: 0o755 });

  // Export single-tree files directly (never git clone, never stage sibling groups)
  const expectedFiles = new Map();
  for (const [rel, meta] of commonBlobs.entries()) {
    const dest = path.join(runDir, rel);
    await mkdir(path.dirname(dest), { recursive: true });
    await writeFile(dest, meta.buf);
    if (meta.mode === '100755') await chmod(dest, 0o755);
    expectedFiles.set(rel, meta);
  }
  for (const [rel, meta] of groupMdPayloads[groupId].entries()) {
    const dest = path.join(runDir, rel);
    await mkdir(path.dirname(dest), { recursive: true });
    await writeFile(dest, meta.buf);
    expectedFiles.set(rel, meta);
  }

  // Copy real node_modules independently before verifying status & clean tree
  const copiedNodeModules = copyNodeModulesNative(runDir);

  // Initialize independent Git object store with neutral branch & metadata
  gitIn(runDir, ['init', '-q', '--initial-branch', NEUTRAL_BRANCH]);
  gitIn(runDir, ['config', 'user.name', 'Workspace']);
  gitIn(runDir, ['config', 'user.email', 'dev@local.invalid']);
  gitIn(runDir, ['config', 'core.logAllRefUpdates', 'false']);
  gitIn(runDir, ['add', '--all']);
  gitIn(runDir, ['commit', '-q', '-m', 'Initial workspace'], neutralGitEnv);

  const commitSha = gitIn(runDir, ['rev-parse', 'HEAD']).trim();
  const treeSha = gitIn(runDir, ['rev-parse', 'HEAD^{tree}']).trim();

  // Verify isolation, clean status, single orphan commit, zero alternates/unreferenced objects, modes, hashes, leaks
  assert.equal(gitIn(runDir, ['remote', '-v']).trim(), '', `${dirName} 不允许存在 git remote`);
  assert.equal(gitIn(runDir, ['tag']).trim(), '', `${dirName} 不允许存在 tag`);
  assert.equal(gitIn(runDir, ['status', '--porcelain']).trim(), '', `${dirName} 工作区非干净状态`);
  assert.equal(existsSync(path.join(runDir, '.git/objects/info/alternates')), false, `${dirName} 禁止共享 alternates 对象库`);
  assert.deepEqual(
    gitIn(runDir, ['for-each-ref', '--format=%(refname:short)', 'refs/heads']).trim().split(/\r?\n/),
    [NEUTRAL_BRANCH],
    `${dirName} 只允许单一中性分支 ${NEUTRAL_BRANCH}`,
  );
  assert.equal(gitIn(runDir, ['rev-list', '--count', 'HEAD']).trim(), '1');
  assert.equal(gitIn(runDir, ['rev-list', '--parents', '-n', '1', 'HEAD']).trim().split(/\s+/).length, 1);

  const fsckOut = gitIn(runDir, ['fsck', '--full', '--strict', '--unreachable', '--dangling']).trim();
  assert.equal(fsckOut, '', `${dirName} 存在未引用或损坏对象:\n${fsckOut}`);

  const gitConfigTxt = readFileSync(path.join(runDir, '.git/config'), 'utf8');
  assert.deepEqual(
    findLeakHits(gitConfigTxt, [...GENERAL_LEAK_PATTERNS, ...HOST_PATH_PATTERNS]),
    [],
    `${dirName} .git/config 含泄漏信息`,
  );

  const lsTree = gitIn(runDir, ['-c', 'core.quotePath=false', 'ls-tree', '-r', 'HEAD'])
    .trim()
    .split(/\r?\n/)
    .filter(Boolean)
    .map(line => {
      const [meta, filePath] = line.split('\t');
      const [mode, , objSha] = meta.split(/\s+/);
      return { path: filePath, mode, objSha };
    });

  assert.equal(lsTree.length, expectedFiles.size, `${dirName} 跟踪文件数不一致`);
  assert.equal(lsTree.filter(e => e.mode === '120000').length, 0, `${dirName} 禁止符号链接`);
  for (const entry of lsTree) {
    const expected = expectedFiles.get(entry.path);
    assert.ok(expected, `${dirName} 存在多余文件 ${entry.path}`);
    assert.equal(entry.mode, expected.mode, `${dirName} 权限模式不匹配 ${entry.path}`);
    const blob = execFileSync('git', ['cat-file', 'blob', entry.objSha], {
      cwd: runDir,
      maxBuffer: 20 * 1024 * 1024,
    });
    assert.equal(sha256Buffer(blob), expected.sha256, `${dirName} 对象散列不匹配 ${entry.path}`);
    if (/\.(?:md|json|mjs|js|jsx|html|css|txt)$/.test(entry.path)) {
      const txt = blob.toString('utf8');
      const leaks = findLeakHits(txt, patternsForRepoPath(groupId, entry.path));
      assert.deepEqual(leaks, [], `${dirName} ${entry.path} 命中泄漏特征: ${JSON.stringify(leaks)}`);
      if (/^(?:packages|scripts|worker|examples)\//.test(entry.path) && /\.(?:mjs|js|jsx|css|json|html)$/.test(entry.path)) {
        assert.deepEqual(findLeakHits(txt, HOST_PATH_PATTERNS), [], `${dirName} 代码含本机路径 ${entry.path}`);
      }
    }
  }

  for (const hidden of ['.claude', '.cursor', '.gemini', '.github']) {
    assert.equal(existsSync(path.join(runDir, hidden)), false, `${dirName} 存在隐藏规则目录 ${hidden}`);
  }

  const symlinkAudit = auditSymlinkContainment(runDir, repoRoot);
  assert.deepEqual(symlinkAudit.escaped, [], `${dirName} 符号链接越界: ${JSON.stringify(symlinkAudit.escaped)}`);

  let buildResults = [];
  if (opts.verifyBuilds) {
    const nodeDir = path.dirname(process.execPath);
    const npmBin = path.join(nodeDir, 'npm');
    buildResults = [
      runCommand(runDir, npmBin, ['run', 'build', '-w', '@miyoo/canvas']),
      runCommand(runDir, npmBin, ['run', 'build', '-w', '@miyoo/server']),
      runCommand(runDir, npmBin, ['test', '-w', '@miyoo/schema']),
      runCommand(runDir, npmBin, ['run', 'check:conventions']),
    ];
    for (const r of buildResults) {
      assert.equal(r.status, 0, `${dirName} 局部构建校验失败 (${r.cmd}): ${r.tail}`);
    }
    assert.equal(
      gitIn(runDir, ['status', '--porcelain']).trim(),
      '',
      `${dirName} 构建后工作区变脏: ${gitIn(runDir, ['status', '--porcelain']).trim()}`,
    );
  }

  runRecords.push({
    runNumber,
    groupId,
    runBlindId,
    judgeBlindId,
    dirPath: runDir,
    branch: NEUTRAL_BRANCH,
    commitSha,
    treeSha,
    totalTrackedFiles: lsTree.length,
    commonFilesVerified: commonBlobs.size,
    markdownFilesCount: groupMdPayloads[groupId].size,
    copiedNodeModules,
    nodeModulesInternalSymlinkCount: symlinkAudit.symlinkCount,
    unreferencedObjectsCount: 0,
    cleanStatus: true,
    buildResults,
  });
}

// Independently shuffle submission order sent to the blind judge (decoupled from runNumber 1..9)
const judgeOrderRecords = shuffleWith(runRecords, nextInt).map((rec, idx) => ({
  judgePosition: idx + 1,
  judgeBlindId: rec.judgeBlindId,
  runNumber: rec.runNumber,
  groupId: rec.groupId,
  runBlindId: rec.runBlindId,
  dirPath: rec.dirPath,
}));

const sealPayload = {
  version: '2.0.0',
  createdAt: new Date().toISOString(),
  baselineCommit,
  outRoot: resolvedOutRoot,
  diskFreeGiBAtCreation: freeGiB,
  ancestorsVerifiedFreeOfInstructionDocs: ancestorsVerified,
  seedMode: opts.seed ? 'explicit-seed' : 'crypto-random',
  taskInput: {
    path: 'probes/ablation/task-input.md',
    bytes: taskInputBuf.length,
    sha256: sha256Buffer(taskInputBuf),
  },
  neutralBranch: NEUTRAL_BRANCH,
  runs: runRecords,
  judgeSubmissionOrder: judgeOrderRecords,
};

await mkdir(path.dirname(opts.sealOut), { recursive: true });
await writeFile(opts.sealOut, JSON.stringify(sealPayload, null, 2) + '\n', 'utf8');

// Public summary strips groupId, runNumber, and judgeSubmissionOrder mapping
console.log(JSON.stringify({
  sealFile: path.relative(repoRoot, opts.sealOut),
  outRoot: resolvedOutRoot,
  diskFreeGiBAtCreation: freeGiB,
  ancestorsVerifiedFreeOfInstructionDocs: ancestorsVerified,
  runDirectoriesCount: runRecords.length,
  neutralBranch: NEUTRAL_BRANCH,
  taskInputSha256: sealPayload.taskInput.sha256,
  allCleanWorkingTrees: runRecords.every(r => r.cleanStatus),
  allZeroUnreferencedObjects: runRecords.every(r => r.unreferencedObjectsCount === 0),
  allZeroWorktreeSymlinks: true,
  allLeakScansPassed: true,
  directories: runRecords.map(r => ({
    dirPath: r.dirPath,
    branch: r.branch,
    commitSha: r.commitSha,
    totalTrackedFiles: r.totalTrackedFiles,
    markdownFilesCount: r.markdownFilesCount,
  })),
}, null, 2));
