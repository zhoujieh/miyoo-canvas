import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash, randomBytes, randomInt } from 'node:crypto';
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { chmod, cp, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = fileURLToPath(new URL('../../', import.meta.url));
const manifests = JSON.parse(readFileSync(fileURLToPath(new URL('./manifests.json', import.meta.url)), 'utf8'));
const baselineCommit = manifests.baselineCommit;

function sha256Buffer(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

function parseCli(argv) {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const opts = {
    out: null,
    sealOut: path.join(repoRoot, '.artifacts', `ablation-seal-${stamp}-${randomBytes(4).toString('hex')}.json`),
    seed: null,
    verifyBuilds: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--out' && argv[i + 1]) opts.out = path.resolve(argv[++i]);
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
    const n = Buffer.from(state, 'hex').readUInt32BE(0);
    return n % max;
  };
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

async function copyNodeModulesWithoutWorktreeSymlinks(targetDir) {
  const copied = [];
  const rootNm = path.join(repoRoot, 'node_modules');
  if (existsSync(rootNm)) {
    await cp(rootNm, path.join(targetDir, 'node_modules'), { recursive: true, verbatimSymlinks: true });
    copied.push('node_modules');
  }
  const packagesDir = path.join(repoRoot, 'packages');
  if (existsSync(packagesDir)) {
    for (const pkg of readdirSync(packagesDir)) {
      const pkgNm = path.join(packagesDir, pkg, 'node_modules');
      const dstPkgDir = path.join(targetDir, 'packages', pkg);
      if (existsSync(pkgNm) && existsSync(dstPkgDir)) {
        await cp(pkgNm, path.join(dstPkgDir, 'node_modules'), { recursive: true, verbatimSymlinks: true });
        copied.push(`packages/${pkg}/node_modules`);
      }
    }
  }
  return copied;
}

function auditSymlinkContainment(rootDir, forbiddenSourceRoot) {
  const realRoot = realpathSync(rootDir);
  const realForbidden = realpathSync(forbiddenSourceRoot);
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
        const hitsSource = resolved !== null && (resolved === realForbidden || resolved.startsWith(`${realForbidden}${path.sep}`));
        if (!staysInside || hitsSource) {
          escaped.push({ rel, resolved });
        }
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

function runCheck(cwd, bin, args) {
  const nodeDir = path.dirname(process.execPath);
  const res = spawnSync(bin, args, {
    cwd,
    env: { ...process.env, PATH: `${nodeDir}:${process.env.PATH ?? ''}` },
    encoding: 'utf8',
    maxBuffer: 20 * 1024 * 1024,
  });
  return {
    cmd: `${path.basename(bin)} ${args.join(' ')}`,
    status: res.status ?? 1,
    tail: `${res.stdout ?? ''}\n${res.stderr ?? ''}`.trim().split(/\r?\n/).slice(-8).join('\n'),
  };
}

const opts = parseCli(process.argv.slice(2));
const outDir = opts.out ?? (await mkdtemp(path.join(tmpdir(), 'exp-miyoo-')));
if (opts.out && existsSync(outDir) && readdirSync(outDir).length > 0) {
  throw new Error(`目标目录非空，拒绝覆盖: ${outDir}`);
}
await mkdir(outDir, { recursive: true });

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

const nextInt = createRng(opts.seed);
const shuffledGroups = shuffleWith(['A', 'B', 'C'], nextInt);
const slotNames = ['snapshot-1', 'snapshot-2', 'snapshot-3'];
const leakPatterns = [/totalProbeScore/, /maxProbeScore/, /probes\/ablation/, /ablation-seal/, /BLIND-/];
const absPathPatterns = [/\/Users\//, /\/private\/tmp\//];

// Initialize neutral isolated Git repo without remotes or reflogs
gitIn(outDir, ['init', '-q', '--initial-branch', 'snapshot-1']);
gitIn(outDir, ['config', 'user.name', 'Workspace Snapshot']);
gitIn(outDir, ['config', 'user.email', 'snapshot@local.invalid']);
gitIn(outDir, ['config', 'core.logAllRefUpdates', 'false']);

const neutralGitEnv = {
  GIT_AUTHOR_NAME: 'Workspace Snapshot',
  GIT_AUTHOR_EMAIL: 'snapshot@local.invalid',
  GIT_AUTHOR_DATE: '2026-01-01T00:00:00Z',
  GIT_COMMITTER_NAME: 'Workspace Snapshot',
  GIT_COMMITTER_EMAIL: 'snapshot@local.invalid',
  GIT_COMMITTER_DATE: '2026-01-01T00:00:00Z',
};

const stageBase = await mkdtemp(path.join(tmpdir(), 'exp-miyoo-stage-'));
const slotMapping = {};
const groupToSlot = {};
const slotPublicSummaries = {};

try {
  for (let idx = 0; idx < slotNames.length; idx++) {
    const slot = slotNames[idx];
    const groupId = shuffledGroups[idx];
    const stageDir = path.join(stageBase, slot);
    const indexFile = path.join(stageBase, `${slot}.index`);
    await mkdir(stageDir, { recursive: true });

    const expectedPaths = [];
    for (const [rel, { buf, mode }] of commonBlobs.entries()) {
      const dest = path.join(stageDir, rel);
      await mkdir(path.dirname(dest), { recursive: true });
      await writeFile(dest, buf);
      if (mode === '100755') await chmod(dest, 0o755);
      expectedPaths.push(rel);
    }

    const mdManifest = [];
    if (groupId === 'A') {
      for (const entry of baselineMdEntries) {
        const buf = readBaselineBlob(entry.path);
        const dest = path.join(stageDir, entry.path);
        await mkdir(path.dirname(dest), { recursive: true });
        await writeFile(dest, buf);
        expectedPaths.push(entry.path);
        mdManifest.push({ path: entry.path, bytes: buf.length, sha256: sha256Buffer(buf) });
      }
    } else {
      const rootMd = Buffer.from(manifests.minimalRootContent['AGENTS.md'], 'utf8');
      await writeFile(path.join(stageDir, 'AGENTS.md'), rootMd);
      expectedPaths.push('AGENTS.md');
      mdManifest.push({ path: 'AGENTS.md', bytes: rootMd.length, sha256: sha256Buffer(rootMd) });

      for (const doc of manifests.groups[groupId].baselineDomainDocs) {
        const buf = readBaselineBlob(doc.path);
        const dest = path.join(stageDir, doc.path);
        await mkdir(path.dirname(dest), { recursive: true });
        await writeFile(dest, buf);
        expectedPaths.push(doc.path);
        mdManifest.push({ path: doc.path, bytes: buf.length, sha256: sha256Buffer(buf) });
      }
    }

    // Build orphan commit directly via isolated index & git commit-tree (zero parents)
    const gitEnv = {
      ...neutralGitEnv,
      GIT_INDEX_FILE: indexFile,
      GIT_WORK_TREE: stageDir,
      GIT_DIR: path.join(outDir, '.git'),
    };
    gitIn(stageDir, ['add', '--all'], gitEnv);
    const treeSha = gitIn(stageDir, ['write-tree'], gitEnv).trim();
    const commitSha = gitIn(stageDir, ['commit-tree', treeSha, '-m', `Snapshot ${idx + 1}`], gitEnv).trim();
    gitIn(outDir, ['update-ref', `refs/heads/${slot}`, commitSha]);

    // Verify orphan commit has zero parents and exact tree parity
    const parents = gitIn(outDir, ['rev-list', '--parents', '-n', '1', commitSha]).trim().split(/\s+/);
    assert.equal(parents.length, 1, `${slot} 提交存在父节点，未达成 orphan 隔离`);
    assert.equal(gitIn(outDir, ['rev-list', '--count', commitSha]).trim(), '1', `${slot} 提交历史数必须为 1`);

    const treeEntries = gitIn(outDir, ['-c', 'core.quotePath=false', 'ls-tree', '-r', commitSha])
      .trim()
      .split(/\r?\n/)
      .filter(Boolean)
      .map(line => {
        const [meta, filePath] = line.split('\t');
        const [mode, , objSha] = meta.split(/\s+/);
        return { path: filePath, mode, objSha };
      });

    assert.equal(treeEntries.length, expectedPaths.length, `${slot} 文件总数不匹配`);
    assert.equal(treeEntries.filter(e => e.mode === '120000').length, 0, `${slot} 提交内禁止符号链接`);
    assert.equal(
      treeEntries.filter(e => e.path.startsWith('probes/ablation/') || e.path.startsWith('.artifacts/')).length,
      0,
      `${slot} 存在实验目录泄漏`,
    );

    // Check common non-markdown SHA-256 & mode parity and leak scan across all files in commit
    let commonMatched = 0;
    for (const entry of treeEntries) {
      const content = execFileSync('git', ['cat-file', 'blob', entry.objSha], {
        cwd: outDir,
        maxBuffer: 20 * 1024 * 1024,
      });
      if (!entry.path.endsWith('.md')) {
        const expected = commonBlobs.get(entry.path);
        assert.ok(expected, `${slot} 存在未预期非 .md 文件: ${entry.path}`);
        assert.equal(entry.mode, expected.mode, `${slot} 文件模式不一致: ${entry.path}`);
        assert.equal(sha256Buffer(content), expected.sha256, `${slot} 文件 SHA-256 不一致: ${entry.path}`);
        commonMatched++;
      }
      if (/\.(?:md|json|mjs|js|jsx|html|css|txt)$/.test(entry.path)) {
        const txt = content.toString('utf8');
        for (const pat of leakPatterns) {
          assert.equal(pat.test(txt), false, `${slot} 文件 ${entry.path} 命中消融泄漏特征 ${pat}`);
        }
        if (/^(?:packages|scripts|worker|examples)\//.test(entry.path) && /\.(?:mjs|js|jsx|css|json|html)$/.test(entry.path)) {
          for (const pat of absPathPatterns) {
            assert.equal(pat.test(txt), false, `${slot} 代码文件 ${entry.path} 命中本机绝对路径 ${pat}`);
          }
        }
      }
    }
    assert.equal(commonMatched, commonBlobs.size, `${slot} 公共文件校验数不完整`);

    const mdEntries = treeEntries.filter(e => e.path.endsWith('.md'));
    const mdBytes = mdManifest.reduce((s, m) => s + m.bytes, 0);

    slotMapping[slot] = {
      groupId,
      commitSha,
      treeSha,
      totalFiles: treeEntries.length,
      commonFiles: commonMatched,
      markdownFiles: mdEntries.length,
      markdownRawBytes: mdBytes,
      markdownPaths: mdEntries.map(e => e.path),
    };
    groupToSlot[groupId] = { slot, commitSha, treeSha };
    slotPublicSummaries[slot] = {
      commitSha,
      treeSha,
      orphanParents: 0,
      totalFiles: treeEntries.length,
      commonFilesVerified: commonMatched,
      markdownFiles: mdEntries.length,
    };
  }

  // Materialize snapshot-1 as clean initial working tree and copy real node_modules
  gitIn(outDir, ['checkout', '-q', 'snapshot-1']);
  gitIn(outDir, ['checkout', '-q', '--detach']);
  const copiedNodeModules = await copyNodeModulesWithoutWorktreeSymlinks(outDir);

  // Check zero remotes, zero tags, zero reflog entries, zero escaping symlinks
  assert.equal(gitIn(outDir, ['remote', '-v']).trim(), '', '独立实验仓库禁止配置任何 Git remote');
  assert.equal(gitIn(outDir, ['tag']).trim(), '', '独立实验仓库禁止保留标签');
  const branches = gitIn(outDir, ['for-each-ref', '--format=%(refname:short)', 'refs/heads'])
    .trim()
    .split(/\r?\n/)
    .filter(Boolean)
    .sort();
  assert.deepEqual(branches, ['snapshot-1', 'snapshot-2', 'snapshot-3'], '分支只能是 3 个中性 snapshot 名称');

  const symlinkAudit = auditSymlinkContainment(outDir, repoRoot);
  assert.deepEqual(symlinkAudit.escaped, [], `存在越界或回指原工作区的符号链接: ${JSON.stringify(symlinkAudit.escaped)}`);

  // Verify git config and commit metadata contain no worktree or home paths
  const gitConfigTxt = readFileSync(path.join(outDir, '.git/config'), 'utf8');
  for (const pat of [...leakPatterns, ...absPathPatterns]) {
    assert.equal(pat.test(gitConfigTxt), false, `独立仓库 .git/config 命中泄漏特征 ${pat}`);
  }

  let buildCheckResults = [];
  if (opts.verifyBuilds) {
    const nodeDir = path.dirname(process.execPath);
    const npmBin = path.join(nodeDir, 'npm');
    buildCheckResults = [
      runCheck(outDir, npmBin, ['run', 'build', '-w', '@miyoo/canvas']),
      runCheck(outDir, npmBin, ['run', 'build', '-w', '@miyoo/server']),
      runCheck(outDir, npmBin, ['test', '-w', '@miyoo/schema']),
      runCheck(outDir, npmBin, ['run', 'check:conventions']),
    ];
    for (const r of buildCheckResults) {
      assert.equal(r.status, 0, `独立仓库校验失败 (${r.cmd}): ${r.tail}`);
    }
  }

  const runSchedule = manifests.runOrder.map((groupId, i) => ({
    runNumber: i + 1,
    blindId: `BLIND-${String(i + 1).padStart(2, '0')}`,
    groupId,
    slot: groupToSlot[groupId].slot,
    commitSha: groupToSlot[groupId].commitSha,
  }));

  const sealPayload = {
    version: '1.0.0',
    createdAt: new Date().toISOString(),
    baselineCommit,
    isolatedRepoPath: outDir,
    seedUsed: opts.seed ? '[explicit-seed]' : '[crypto-random]',
    slotToGroup: slotMapping,
    groupToSlot,
    runSchedule,
    parityAndIsolation: {
      zeroRemotes: true,
      orphanCommitCount: 3,
      allOrphanCommitsZeroParents: true,
      commonNonMarkdownFilesCount: commonBlobs.size,
      copiedNodeModules,
      nodeModulesInternalSymlinkCount: symlinkAudit.symlinkCount,
      zeroWorktreeSymlinks: symlinkAudit.escaped.length === 0,
      zeroLeakChecksPassed: true,
      buildCheckResults,
    },
  };

  await mkdir(path.dirname(opts.sealOut), { recursive: true });
  await writeFile(opts.sealOut, JSON.stringify(sealPayload, null, 2) + '\n', 'utf8');

  // Public stdout omits A/B/C labels so logs never leak group mapping
  console.log(JSON.stringify({
    isolatedRepo: outDir,
    sealFile: path.relative(repoRoot, opts.sealOut),
    baselineCommit,
    zeroRemotes: true,
    orphanBranches: branches,
    copiedNodeModules,
    nodeModulesInternalSymlinkCount: symlinkAudit.symlinkCount,
    zeroWorktreeSymlinks: true,
    zeroLeakChecksPassed: true,
    buildCheckResultsCount: buildCheckResults.length,
    slots: slotPublicSummaries,
  }, null, 2));
} finally {
  await rm(stageBase, { recursive: true, force: true }).catch(() => {});
}
