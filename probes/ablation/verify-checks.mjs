import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { cp, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = fileURLToPath(new URL('../../', import.meta.url));
const nodeBin = process.execPath;

function runCli(scriptRel, args = [], extraEnv = {}, cwd = repoRoot) {
  const res = spawnSync(nodeBin, [path.join(repoRoot, scriptRel), ...args], {
    cwd,
    env: { ...process.env, ...extraEnv },
    encoding: 'utf8',
  });
  return {
    cmd: `node ${scriptRel}${args.length ? ' ' + args.join(' ') : ''}`,
    status: res.status,
    stdout: res.stdout.trim(),
    stderr: res.stderr.trim(),
  };
}

async function createFiles(base, files) {
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(base, rel);
    await mkdir(path.dirname(full), { recursive: true });
    await writeFile(full, typeof content === 'string' ? content : JSON.stringify(content, null, 2), 'utf8');
  }
}

const results = [];
const tempRoot = await mkdtemp(path.join(tmpdir(), 'miyoo-verify-checks-'));

try {
  // 1) ui-boundary.mjs CLI: violation -> exit 1, fixed -> exit 0
  const uiBad = path.join(tempRoot, 'ui-bad');
  await createFiles(uiBad, {
    'inspector/bad.jsx': "import { ReactFlow } from '@xyflow/react';\n",
    'inspector/bad.css': '.x { border-radius: 6px; color: #111; }\n',
  });
  const uiBadRes = runCli('packages/canvas/audit/ui-boundary.mjs', [uiBad]);
  assert.equal(uiBadRes.status, 1);
  const uiFixed = path.join(tempRoot, 'ui-fixed');
  await createFiles(uiFixed, {
    'flow/flow-adapter.jsx': "import { ReactFlow } from '@xyflow/react';\n",
    'inspector/ok.css': '.x { color: var(--colors-text); }\n',
  });
  const uiFixedRes = runCli('packages/canvas/audit/ui-boundary.mjs', [uiFixed]);
  assert.equal(uiFixedRes.status, 0);
  results.push({ check: 'ui-boundary.mjs', fail: uiBadRes, pass: uiFixedRes });

  // 2) icon-source.mjs CLI: violation -> exit 1, fixed -> exit 0
  const iconBad = path.join(tempRoot, 'icon-bad');
  await createFiles(iconBad, {
    'inspector/bad-icon.jsx': "import { Check } from 'lucide-react';\nexport const X = () => <svg><path /></svg>;\n",
  });
  const iconBadRes = runCli('packages/canvas/audit/icon-source.mjs', [iconBad]);
  assert.equal(iconBadRes.status, 1);
  const iconFixed = path.join(tempRoot, 'icon-fixed');
  await createFiles(iconFixed, {
    'ui/icons.jsx': "import { Check } from 'lucide-react';\nexport { Check };\n",
    'inspector/ok-icon.jsx': "import { Glyph } from '../ui/icons.jsx';\nexport const X = () => <Glyph name='Check' />;\n",
  });
  const iconFixedRes = runCli('packages/canvas/audit/icon-source.mjs', [iconFixed]);
  assert.equal(iconFixedRes.status, 0);
  results.push({ check: 'icon-source.mjs', fail: iconBadRes, pass: iconFixedRes });

  // 3) check-repo-conventions.mjs CLI: violation -> exit 1, fixed -> exit 0
  const convBad = path.join(tempRoot, 'conv-bad');
  await createFiles(convBad, {
    '.gitignore': 'node_modules/\n',
    'package.json': { name: 'miyoo-ux-canvas', version: '0.0.0', type: 'module', engines: { node: '>=22.13.0' }, workspaces: ['packages/canvas'] },
    'packages/canvas/package.json': { name: 'bad-pkg', version: '9.9.9', type: 'commonjs' },
    'orca-plugin.json': {
      id: 'miyoo-ux-canvas',
      version: '0.1.0',
      execution: 'trusted-worker',
      contributes: { commands: [{ id: 'miyoo.probe.x' }], statusBarItems: [{ id: 'BadId' }], mcpServers: [{ name: 'bad' }] },
    },
    'packages/server/version.mjs': "export const RUNTIME_VERSION = '0.0.1';\n",
    'packages/server/server.mjs': "const r = '/api/BadRoute';\nconst d = mkdtemp(path.join(tmpdir(), 'other-'));\n",
    'packages/mcp/server.mjs': "tool('bad_name', 'x');\nconst prompts = [{ name: 'miyoo_init' }];\n",
    'packages/canvas/src/BadName.jsx': `export const h = '${'/' + 'Users' + '/bob'}';\n`,
    'packages/mcp/guide.md': '# a\n',
    'packages/mcp/dist/guide.md': '# b\n',
  });
  const convBadRes = runCli('scripts/check-repo-conventions.mjs', [convBad, '--check-dist']);
  assert.equal(convBadRes.status, 1);
  assert.match(convBadRes.stderr, /\.gitignore 缺少隔离\/隐私目录规则/);
  assert.match(convBadRes.stderr, /与根 package\.json \(0\.0\.0\) 不一致/);
  assert.match(convBadRes.stderr, /与 orca-plugin\.json version \(0\.1\.0\) 不一致/);
  assert.match(convBadRes.stderr, /系统临时目录前缀必须为 miyoo-/);
  assert.match(convBadRes.stderr, /HTTP API 路径不符合小写 kebab-case 规范/);
  assert.match(convBadRes.stderr, /MCP 工具名不符合 miyoo_<snake_case> 规范/);
  assert.match(convBadRes.stderr, /MCP Prompt 名不能带 miyoo_ 前缀且须小写/);
  const convFixed = path.join(tempRoot, 'conv-fixed');
  await createFiles(convFixed, {
    '.gitignore': 'node_modules/\n.artifacts/\n.miyoo-local/\n.demo/\n/docs/local/\n',
    'package.json': { name: 'miyoo-ux-canvas', version: '0.0.0', type: 'module', engines: { node: '>=22.13.0' }, workspaces: ['packages/canvas'] },
    'packages/canvas/package.json': { name: '@miyoo/canvas', version: '0.0.0', type: 'module' },
    'orca-plugin.json': {
      id: 'miyoo-ux-canvas',
      version: '0.1.0',
      execution: 'trusted-worker',
      contributes: { commands: [{ id: 'miyoo.canvas.status' }], statusBarItems: [{ id: 'miyoo-status' }], mcpServers: [{ name: 'miyoo-canvas' }] },
    },
    'packages/server/version.mjs': "export const RUNTIME_VERSION = '0.1.0';\n",
    'packages/server/server.mjs': "const r = '/api/canvas';\nconst d = mkdtemp(path.join(tmpdir(), 'miyoo-srv-'));\n",
    'packages/mcp/server.mjs': "tool('miyoo_guide', 'x');\nconst prompts = [{ name: 'init' }];\n",
    'packages/canvas/src/good-name.jsx': 'export const ok = true;\n',
    'packages/mcp/guide.md': '# a\n',
    'packages/mcp/dist/guide.md': '# a\n',
  });
  const convFixedRes = runCli('scripts/check-repo-conventions.mjs', [convFixed, '--check-dist']);
  assert.equal(convFixedRes.status, 0);
  results.push({ check: 'check-repo-conventions.mjs', fail: convBadRes, pass: convFixedRes });

  // 4) check-docs.mjs CLI: violation -> exit 1, fixed -> exit 0
  const docsBad = path.join(tempRoot, 'docs-bad');
  await createFiles(docsBad, {
    'AGENTS.md': '[断链](docs/missing.md)\n',
    'CLAUDE.md': '@AGENTS.md\n',
    'GEMINI.md': 'stale\n',
    'docs/README.md': '# docs\n',
    'docs/conventions/canvas/DESIGN.md': '---\ncolors:\n  canvas: "#F2F2F4"\n---\n@规格/missing.md\n',
    'packages/canvas/src/tokens.css': ':root {}\n',
  });
  const docsBadRes = runCli('scripts/check-docs.mjs', [docsBad]);
  assert.equal(docsBadRes.status, 1);
  const docsFixed = path.join(tempRoot, 'docs-fixed');
  await createFiles(docsFixed, {
    'AGENTS.md': '[目录](docs/README.md)\n',
    'CLAUDE.md': '@AGENTS.md\n',
    'GEMINI.md': '@AGENTS.md\n',
    'docs/README.md': '# docs\n',
    'docs/conventions/canvas/DESIGN.md': '---\ncolors:\n  canvas: "#F2F2F4"\n---\n@规格/ok.md\n',
    'docs/conventions/canvas/规格/ok.md': '# ok\n',
    'packages/canvas/src/tokens.css': ':root { --colors-canvas: #F2F2F4; }\n',
  });
  const docsFixedRes = runCli('scripts/check-docs.mjs', [docsFixed]);
  assert.equal(docsFixedRes.status, 0);
  results.push({ check: 'check-docs.mjs', fail: docsBadRes, pass: docsFixedRes });

  // 5) check-decoupled.mjs CLI: missing wordlist -> exit 1; temp git repo with leak -> exit 1; clean -> exit 0
  const decoupledMissing = runCli('scripts/check-decoupled.mjs', [], { MIYOO_DECOUPLE_WORDLIST: path.join(tempRoot, 'nonexistent.txt') });
  assert.equal(decoupledMissing.status, 1);
  const wl = path.join(tempRoot, 'wordlist.txt');
  await writeFile(wl, 'ForbiddenLegacyBrand\n', 'utf8');
  const gitSample = path.join(tempRoot, 'decouple-git');
  await createFiles(gitSample, { 'note.txt': 'ForbiddenLegacyBrand appears here\n' });
  execFileSync('git', ['init'], { cwd: gitSample, stdio: 'ignore' });
  execFileSync('git', ['add', '.'], { cwd: gitSample, stdio: 'ignore' });
  await mkdir(path.join(gitSample, 'scripts'), { recursive: true });
  const decoupledScript = path.join(gitSample, 'scripts/check-decoupled.mjs');
  await cp(path.join(repoRoot, 'scripts/check-decoupled.mjs'), decoupledScript);
  const decoupledBadRes = spawnSync(nodeBin, [decoupledScript], { cwd: gitSample, env: { ...process.env, MIYOO_DECOUPLE_WORDLIST: wl }, encoding: 'utf8' });
  assert.equal(decoupledBadRes.status, 1);
  await writeFile(path.join(gitSample, 'note.txt'), 'clean miyoo text\n', 'utf8');
  const decoupledGoodRes = spawnSync(nodeBin, [decoupledScript], { cwd: gitSample, env: { ...process.env, MIYOO_DECOUPLE_WORDLIST: wl }, encoding: 'utf8' });
  assert.equal(decoupledGoodRes.status, 0);
  results.push({
    check: 'check-decoupled.mjs',
    missingWordlistExit: decoupledMissing.status,
    fail: { status: decoupledBadRes.status, stderr: decoupledBadRes.stderr.trim() },
    pass: { status: decoupledGoodRes.status, stdout: decoupledGoodRes.stdout.trim() },
  });

  console.log(JSON.stringify(results, null, 2));
} finally {
  await rm(tempRoot, { recursive: true, force: true });
}
