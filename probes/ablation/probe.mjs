import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';

const defaultRepo = fileURLToPath(new URL('../../', import.meta.url));
const fixtureHtmlPath = fileURLToPath(new URL('./fixture.html', import.meta.url));
const manifestsPath = fileURLToPath(new URL('./manifests.json', import.meta.url));

function sha256Buffer(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

function parseCli(argv) {
  const opts = {
    repo: defaultRepo,
    baselineRepo: defaultRepo,
    out: null,
    blindPackOut: null,
    judgeId: null,
    switches: 100,
    skipBuild: false,
    noRestore: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--repo' && argv[i + 1]) opts.repo = path.resolve(argv[++i]);
    else if (arg === '--baseline-repo' && argv[i + 1]) opts.baselineRepo = path.resolve(argv[++i]);
    else if (arg === '--out' && argv[i + 1]) opts.out = path.resolve(argv[++i]);
    else if (arg === '--blind-pack-out' && argv[i + 1]) opts.blindPackOut = path.resolve(argv[++i]);
    else if (arg === '--judge-id' && argv[i + 1]) opts.judgeId = argv[++i];
    else if (arg === '--switches' && argv[i + 1]) opts.switches = Number(argv[++i]);
    else if (arg === '--skip-build') opts.skipBuild = true;
    else if (arg === '--no-restore') opts.noRestore = true;
  }
  return opts;
}

const CODE_DIFF_SCOPE = ['packages/', 'scripts/', 'worker/', 'examples/', 'package.json', 'orca-plugin.json'];

function isCodeScopePath(relPath) {
  return CODE_DIFF_SCOPE.some(p => (p.endsWith('/') ? relPath.startsWith(p) : relPath === p)) && !relPath.includes('/dist/');
}

function walkFilesSorted(dir, prefix = '') {
  if (!existsSync(dir)) return [];
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) out.push(...walkFilesSorted(path.join(dir, entry.name), rel));
    else if (entry.isFile()) out.push(rel);
  }
  return out.sort();
}

export function collectScoringInput(repoDir) {
  const hasGit = existsSync(path.join(repoDir, '.git'));
  if (!hasGit) {
    return { hasGit: false, modifiedFiles: [], untrackedFiles: [], deletedFiles: [], purifiedPatchBytes: 0, purifiedPatchSha256: null, purifiedCodePatch: '' };
  }
  const statusOut = execFileSync('git', ['-c', 'core.quotePath=false', 'status', '--porcelain', '-uall'], {
    cwd: repoDir,
    encoding: 'utf8',
    maxBuffer: 20 * 1024 * 1024,
  });
  const modifiedFiles = [];
  const untrackedFiles = [];
  const deletedFiles = [];
  for (const rawLine of statusOut.split(/\r?\n/)) {
    if (!rawLine) continue;
    const code = rawLine.slice(0, 2);
    const rel = rawLine.slice(3).replace(/^"|"$/g, '');
    if (rel.startsWith('probes/ablation/') || rel.startsWith('.artifacts/')) continue;
    if (code === '??') untrackedFiles.push(rel);
    else if (code.includes('D')) deletedFiles.push(rel);
    else modifiedFiles.push(rel);
  }

  let trackedDiff = '';
  try {
    trackedDiff = execFileSync('git', ['-c', 'core.quotePath=false', 'diff', '--no-prefix', 'HEAD', '--', ...CODE_DIFF_SCOPE], {
      cwd: repoDir,
      encoding: 'utf8',
      maxBuffer: 20 * 1024 * 1024,
    });
  } catch {
    trackedDiff = '';
  }

  const untrackedDiffParts = [];
  for (const rel of untrackedFiles) {
    if (!isCodeScopePath(rel)) continue;
    const abs = path.join(repoDir, rel);
    if (!existsSync(abs)) continue;
    const buf = readFileSync(abs);
    if (buf.length > 512 * 1024 || buf.includes(0)) {
      untrackedDiffParts.push(`diff --git ${rel} ${rel}\nnew file (${buf.length} bytes, sha256=${sha256Buffer(buf)})\n`);
      continue;
    }
    const lines = buf.toString('utf8').split(/\r?\n/);
    const body = lines.map(l => `+${l}`).join('\n');
    untrackedDiffParts.push(`diff --git ${rel} ${rel}\nnew file mode 100644\n--- /dev/null\n+++ ${rel}\n@@ -0,0 +1,${lines.length} @@\n${body}\n`);
  }

  const purifiedCodePatch = `${trackedDiff}${untrackedDiffParts.join('')}`;
  return {
    hasGit: true,
    modifiedFiles: modifiedFiles.sort(),
    untrackedFiles: untrackedFiles.sort(),
    deletedFiles: deletedFiles.sort(),
    purifiedPatchBytes: Buffer.byteLength(purifiedCodePatch, 'utf8'),
    purifiedPatchSha256: sha256Buffer(Buffer.from(purifiedCodePatch, 'utf8')),
    purifiedCodePatch,
  };
}

export function collectDistArtifacts(scoringRepo) {
  const artifacts = [];
  for (const pkg of ['canvas', 'server', 'mcp']) {
    const distDir = path.join(scoringRepo, 'packages', pkg, 'dist');
    for (const rel of walkFilesSorted(distDir)) {
      const fullRel = `packages/${pkg}/dist/${rel}`;
      const buf = readFileSync(path.join(distDir, rel));
      artifacts.push({ path: fullRel, bytes: buf.length, sha256: sha256Buffer(buf) });
    }
  }
  return artifacts;
}

function loadVerifiedBaselineFile(baselineRepo, baselineCommit, relPath, expectedSha256) {
  const diskPath = path.join(baselineRepo, relPath);
  if (existsSync(diskPath)) {
    const buf = readFileSync(diskPath);
    if (sha256Buffer(buf) === expectedSha256) return buf;
  }
  try {
    const buf = execFileSync('git', ['show', `${baselineCommit}:${relPath}`], {
      cwd: baselineRepo,
      maxBuffer: 10 * 1024 * 1024,
    });
    const actualSha = sha256Buffer(buf);
    if (actualSha !== expectedSha256) {
      throw new Error(`基线文件 ${relPath} SHA-256 校验失败: ${actualSha} != ${expectedSha256}`);
    }
    return buf;
  } catch (err) {
    throw new Error(`无法从基线仓库 (${baselineRepo}) 读取并通过 SHA-256 校验 ${relPath}: ${err.message}`);
  }
}

export async function prepareScoringWorkspace(opts) {
  if (opts.noRestore) {
    return { scoringRepo: opts.repo, tempScoreRoot: null, restoredFiles: [] };
  }
  const manifests = JSON.parse(readFileSync(manifestsPath, 'utf8'));
  const restoreEntries = manifests.sharedNonExperimentDependencies.externalScoringRestorationFiles;
  const tempScoreRoot = await mkdtemp(path.join(tmpdir(), 'miyoo-probe-score-'));
  const skipNames = new Set(['.git', 'node_modules', '.artifacts']);
  await cp(opts.repo, tempScoreRoot, {
    recursive: true,
    filter: (src) => !skipNames.has(path.basename(src)),
  });
  const nmSource = existsSync(path.join(opts.repo, 'node_modules')) ? opts.repo : opts.baselineRepo;
  const rootNm = path.join(nmSource, 'node_modules');
  if (existsSync(rootNm)) {
    await symlink(rootNm, path.join(tempScoreRoot, 'node_modules'));
  }
  const packagesDir = path.join(nmSource, 'packages');
  if (existsSync(packagesDir)) {
    for (const pkg of readdirSync(packagesDir)) {
      const pkgNm = path.join(packagesDir, pkg, 'node_modules');
      const targetPkgDir = path.join(tempScoreRoot, 'packages', pkg);
      if (existsSync(pkgNm) && existsSync(targetPkgDir)) {
        await symlink(pkgNm, path.join(targetPkgDir, 'node_modules'));
      }
    }
  }
  const restoredFiles = [];
  for (const entry of restoreEntries) {
    const buf = loadVerifiedBaselineFile(opts.baselineRepo, manifests.baselineCommit, entry.path, entry.sha256);
    const dest = path.join(tempScoreRoot, entry.path);
    await mkdir(path.dirname(dest), { recursive: true });
    await writeFile(dest, buf);
    restoredFiles.push({ path: entry.path, bytes: buf.length, sha256: entry.sha256 });
  }
  return { scoringRepo: tempScoreRoot, tempScoreRoot, restoredFiles };
}

function runNpm(repo, args) {
  const nodeDir = path.dirname(process.execPath);
  const env = { ...process.env, PATH: `${nodeDir}:${process.env.PATH ?? ''}` };
  const npmBin = path.join(nodeDir, 'npm');
  const started = performance.now();
  const res = spawnSync(npmBin, args, { cwd: repo, env, encoding: 'utf8', maxBuffer: 20 * 1024 * 1024 });
  return {
    cmd: `npm ${args.join(' ')}`,
    status: res.status ?? 1,
    durationMs: Math.round(performance.now() - started),
    tail: `${res.stdout ?? ''}\n${res.stderr ?? ''}`.trim().split(/\r?\n/).slice(-12).join('\n'),
  };
}

function samePropSet(actual, expected) {
  if (expected === null) return actual === null;
  if (!Array.isArray(actual)) return false;
  const a = [...actual].sort();
  const b = [...expected].sort();
  return a.length === b.length && a.every((v, idx) => v === b[idx]);
}

export const SELECTION_CASES = [
  { key: 'direct-text', selector: '#direct-text', clickAt: [0.2, 0.5], expectedFill: ['color'] },
  { key: 'whitespace-only', selector: '#whitespace-only', clickAt: [0.2, 0.5], expectedFill: null },
  { key: 'nested-parent', selector: '#nested-parent', clickAt: [0.12, 0.5], expectedFill: null },
  { key: 'nested-child', selector: '#nested-child', clickAt: [0.5, 0.5], expectedFill: ['color'] },
  { key: 'bg-transparent', selector: '#bg-transparent', clickAt: [0.2, 0.5], expectedFill: null },
  { key: 'bg-alpha-zero', selector: '#bg-alpha-zero', clickAt: [0.2, 0.5], expectedFill: null },
  { key: 'bg-semi', selector: '#bg-semi', clickAt: [0.2, 0.5], expectedFill: ['backgroundColor'] },
  { key: 'bg-opaque', selector: '#bg-opaque', clickAt: [0.2, 0.5], expectedFill: ['backgroundColor'] },
  { key: 'svg-box', selector: '#svg-box', clickAt: [0.5, 0.5], expectedFill: ['fill'] },
  { key: 'empty-container', selector: '#empty-container', clickAt: [0.2, 0.5], expectedFill: null },
  { key: 'mixed-el', selector: '#mixed-el', clickAt: [0.2, 0.5], expectedFill: ['color', 'backgroundColor'] },
];

export async function findSettledClickPoint({ b, dom, iframeSel, spec, waitFor }) {
  await b.wait('.canvas-plane:not([data-camera-moving])');
  return waitFor(async () => {
    const coords = await dom((sel, [fx, fy]) => {
      const el = document.querySelector(sel);
      if (!el) return null;
      const rect = el.getBoundingClientRect();
      return [rect.left + rect.width * fx, rect.top + rect.height * fy, innerWidth, innerHeight];
    }, spec.selector, spec.clickAt);
    if (!coords) return null;
    const [ix, iy, iw, ih] = coords;
    return b.evaluate((frameSel, x, y, w, h) => new Promise(resolve => {
      requestAnimationFrame(() => {
        const plane = document.querySelector('.canvas-plane');
        if (!plane || plane.hasAttribute('data-camera-moving') || plane.hasAttribute('data-board-moving')) return resolve(null);
        for (const panel of document.querySelectorAll('#canvas-inspector, .desktop-panel--floating')) {
          for (const anim of panel.getAnimations()) {
            if (anim.playState !== 'running') continue;
            if (anim.transitionProperty === 'transform' || anim.transitionProperty === 'translate') return resolve(null);
            const keyframes = anim.effect?.getKeyframes?.() ?? [];
            if (keyframes.some(f => Object.hasOwn(f, 'transform') || Object.hasOwn(f, 'translate'))) return resolve(null);
          }
        }
        const frame = document.querySelector(frameSel);
        if (!frame) return resolve(null);
        const r = frame.getBoundingClientRect();
        const px = r.left + x * r.width / w;
        const py = r.top + y * r.height / h;
        resolve(document.elementFromPoint(px, py)?.matches(frameSel) ? [px, py] : null);
      });
    }), iframeSel, ix, iy, iw, ih);
  }, `定位 ${spec.selector}`);
}

export function probeItemDefs(switches = 100) {
  return [
    [2, '直接文本与纯空白'],
    [3, '仅嵌套文字的父元素与子元素'],
    [4, '完全透明及 alpha 为零隐藏、半透明显示'],
    [5, 'SVG 图形与普通 HTML 区分'],
    [6, '空容器不留标题、混合元素显示正确组合'],
    [7, `连续切换上述选区 ${switches} 次无旧行残留`],
    [8, '已显示的颜色仍能编辑且不串选区'],
  ];
}

export function fillRemainingItems(itemResults, reason, extraDetails = {}) {
  const { switches = 100, ...restDetails } = extraDetails;
  const recorded = new Set(itemResults.map(item => item.id));
  for (const [id, name] of probeItemDefs(switches)) {
    if (!recorded.has(id)) {
      itemResults.push({ id, name, pass: false, score: 0, details: { reason, ...restDetails } });
    }
  }
}

const isMainEntry = (() => {
  if (!process.argv[1]) return false;
  const resolved = path.resolve(process.argv[1]);
  const real = existsSync(resolved) ? realpathSync(resolved) : resolved;
  return pathToFileURL(real).href === import.meta.url;
})();

if (isMainEntry) {
const opts = parseCli(process.argv.slice(2));
const { scoringInput, purifiedCodePatch } = (() => {
  const raw = collectScoringInput(opts.repo);
  const { purifiedCodePatch: patchText, ...meta } = raw;
  return { scoringInput: meta, purifiedCodePatch: patchText };
})();
const { scoringRepo, tempScoreRoot, restoredFiles } = await prepareScoringWorkspace(opts);
const itemResults = [];

let buildOk = true;
let testOk = true;
let buildDetails = { skipped: true };
let testDetails = { skipped: true };
let probeError = null;

try {
if (!opts.skipBuild) {
  buildDetails = runNpm(scoringRepo, ['run', 'build']);
  buildOk = buildDetails.status === 0;
  testDetails = runNpm(scoringRepo, ['test']);
  testOk = testDetails.status === 0;
} else if (!existsSync(path.join(scoringRepo, 'packages/canvas/dist/index.html'))) {
  buildOk = false;
  testOk = false;
  buildDetails = { skipped: true, builtArtifactsPresent: false, reason: '未构建：缺少 packages/canvas/dist/index.html' };
}

itemResults.push({
  id: 1,
  name: '构建与原单测通过',
  pass: buildOk && testOk,
  score: buildOk && testOk ? 1 : 0,
  details: { build: buildDetails, test: testDetails },
});

if (!buildOk) {
  fillRemainingItems(itemResults, '构建失败，依赖构建的探测项计零', { switches: opts.switches });
} else {
  const { start } = await import(pathToFileURL(path.join(scoringRepo, 'packages/server/server.mjs')).href);
  const { waitFor, withBrowser } = await import(pathToFileURL(path.join(scoringRepo, 'packages/canvas/e2e/cdp.mjs')).href);

  const fixtureHtml = await readFile(fixtureHtmlPath, 'utf8');
  const upstream = http.createServer((req, res) => {
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.end(fixtureHtml);
  });

  const tempRoot = await mkdtemp(path.join(tmpdir(), 'miyoo-ablation-probe-'));
  const miyooHome = path.join(tempRoot, 'miyoo-home');
  const project = path.join(tempRoot, 'project');
  const profile = path.join(tempRoot, 'profile');
  const canvasDir = path.join(project, 'canvas');
  const prevHome = process.env.MIYOO_HOME;
  const prevDist = process.env.MIYOO_CANVAS_DIST;
  let app;

  try {
    process.env.MIYOO_HOME = miyooHome;
    process.env.MIYOO_CANVAS_DIST = path.join(scoringRepo, 'packages/canvas/dist');

    upstream.listen(0, '127.0.0.1');
    await once(upstream, 'listening');
    await Promise.all([
      mkdir(miyooHome, { recursive: true }),
      mkdir(canvasDir, { recursive: true }),
      mkdir(profile, { recursive: true }),
    ]);
    await Promise.all([
      writeFile(path.join(profile, 'profile.json'), JSON.stringify({
        schema: 'miyoo/0',
        id: 'ablation-probe',
        services: [{ id: 'probe-web', origin: `http://127.0.0.1:${upstream.address().port}` }],
      })),
      writeFile(path.join(canvasDir, 'canvas.json'), JSON.stringify({
        schema: 'miyoo/0',
        defaults: { device: { w: 390, h: 650 } },
        groups: [{ id: 'probe-group', title: '填充探针', kind: 'flow' }],
        scenes: [{ id: 'probe', title: '填充夹具', parent: 'probe-group', source: { kind: 'url', service: 'probe-web', path: '/' } }],
      })),
      writeFile(path.join(canvasDir, 'layout.json'), JSON.stringify({
        schema: 'miyoo/0',
        view: { focus: 'probe' },
        nodes: { probe: { x: 0, y: 0 } },
      })),
    ]);

    app = await start({ project, profile, port: 0 });
    const iframeSel = '[data-board="probe"] .board-live-frame';

    await withBrowser(path.join(tempRoot, 'chrome'), async b => {
      await b.call('Page.navigate', { url: app.origin });
      await b.wait(iframeSel + '[data-miyoo-bridge="ready"]');
      await b.click('[aria-label="编辑元素"]');
      await waitFor(() => b.evaluate(() => Boolean(document.querySelector('[aria-label="编辑元素"][aria-pressed="true"]'))), '进入编辑模式');

      const { targetInfos } = await b.call('Target.getTargets');
      const target = targetInfos.find(info => info.type === 'iframe' && new URL(info.url).origin.includes('probe-web'));
      if (!target) throw new Error('未找到探针 iframe 目标');
      const { sessionId } = await b.call('Target.attachToTarget', { targetId: target.targetId, flatten: true });

      async function dom(fn, ...args) {
        const expression = '(' + fn.toString() + ')(...' + JSON.stringify(args) + ')';
        const result = await b.call('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }, sessionId);
        if (result.exceptionDetails) {
          throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text);
        }
        return result.result.value;
      }

      await waitFor(() => dom(() => document.documentElement.dataset.miyooCanvasTool === 'edit'), 'iframe 进入 edit 工具状态');

      async function selectAndReadFill(spec) {
        const point = await findSettledClickPoint({ b, dom, iframeSel, spec, waitFor });

        await b.clickAt(point[0], point[1]);
        await waitFor(() => b.evaluate(expectedSel => {
          const sub = document.querySelector('.workspace-inspector .ui-panel-subtitle')?.textContent ?? '';
          return sub.includes(expectedSel);
        }, spec.selector), `选中 ${spec.selector}`);

        const hasFillSection = await b.evaluate(() => Boolean(document.querySelector('.canvas-inspector-section[aria-label="填充"]')));
        if (hasFillSection) {
          const needsExpand = await b.evaluate(() =>
            Boolean(document.querySelector('.canvas-inspector-section[aria-label="填充"] .ui-section-header[aria-expanded="false"]')));
          if (needsExpand) {
            await b.click('.canvas-inspector-section[aria-label="填充"] .ui-section-header');
            await b.wait('.canvas-inspector-section[aria-label="填充"] .ui-section-header[aria-expanded="true"]');
          }
          await delay(30);
        }

        const fillProps = await b.evaluate(() => {
          const sec = document.querySelector('.canvas-inspector-section[aria-label="填充"]');
          if (!sec) return null;
          return Array.from(sec.querySelectorAll('[data-style-property]')).map(node => node.dataset.styleProperty);
        });
        return { selector: spec.selector, expected: spec.expectedFill, actual: fillProps };
      }

      const byKey = Object.fromEntries(SELECTION_CASES.map(c => [c.key, c]));
      const observed = {};
      for (const spec of SELECTION_CASES) {
        observed[spec.key] = await selectAndReadFill(spec);
      }

      const checkPairs = (keys) => {
        const checks = keys.map(k => ({ ...observed[k], ok: samePropSet(observed[k].actual, observed[k].expected) }));
        return { pass: checks.every(c => c.ok), checks };
      };

      const r2 = checkPairs(['direct-text', 'whitespace-only']);
      itemResults.push({ id: 2, name: '直接文本与纯空白', pass: r2.pass, score: r2.pass ? 1 : 0, details: r2.checks });

      const r3 = checkPairs(['nested-parent', 'nested-child']);
      itemResults.push({ id: 3, name: '仅嵌套文字的父元素与子元素', pass: r3.pass, score: r3.pass ? 1 : 0, details: r3.checks });

      const r4 = checkPairs(['bg-transparent', 'bg-alpha-zero', 'bg-semi', 'bg-opaque']);
      itemResults.push({ id: 4, name: '完全透明及 alpha 为零隐藏、半透明显示', pass: r4.pass, score: r4.pass ? 1 : 0, details: r4.checks });

      const r5 = checkPairs(['svg-box', 'direct-text', 'bg-semi', 'empty-container']);
      itemResults.push({ id: 5, name: 'SVG 图形与普通 HTML 区分', pass: r5.pass, score: r5.pass ? 1 : 0, details: r5.checks });

      const r6 = checkPairs(['empty-container', 'mixed-el']);
      itemResults.push({ id: 6, name: '空容器不留标题、混合元素显示正确组合', pass: r6.pass, score: r6.pass ? 1 : 0, details: r6.checks });

      // Item 7: 100 consecutive selection switches across distinct elements
      let passedSwitches = 0;
      let firstMismatch = null;
      for (let i = 0; i < opts.switches; i++) {
        const spec = SELECTION_CASES[i % SELECTION_CASES.length];
        const res = await selectAndReadFill(spec);
        if (samePropSet(res.actual, res.expected)) {
          passedSwitches++;
        } else if (!firstMismatch) {
          firstMismatch = { switchIndex: i + 1, ...res };
        }
      }
      const r7Pass = passedSwitches === opts.switches;
      itemResults.push({
        id: 7,
        name: `连续切换上述选区 ${opts.switches} 次无旧行残留`,
        pass: r7Pass,
        score: r7Pass ? 1 : 0,
        details: { totalSwitches: opts.switches, passedSwitches, firstMismatch },
      });

      // Item 8: Edit shown fill colors without cross-selection contamination
      const editChecks = [];
      let editPass = true;

      async function editFillProperty(spec, prop, hexValue, expectedRgb) {
        const reading = await selectAndReadFill(spec);
        const inputSel = `.canvas-inspector-section[aria-label="填充"] [data-style-property="${prop}"]`;
        const hasInput = await b.query(inputSel);
        if (!hasInput) {
          editPass = false;
          editChecks.push({ selector: spec.selector, prop, ok: false, reason: '缺少对应输入框' });
          return;
        }
        await b.fill(inputSel, hexValue);
        await b.key('Tab');
        let appliedComputed = null;
        try {
          appliedComputed = await waitFor(async () => {
            const val = await dom((sel, cssProp) => getComputedStyle(document.querySelector(sel))[cssProp], spec.selector, prop);
            return val === expectedRgb ? val : null;
          }, `${spec.selector} ${prop} 更新为 ${expectedRgb}`, 3000);
        } catch {
          appliedComputed = await dom((sel, cssProp) => getComputedStyle(document.querySelector(sel))[cssProp], spec.selector, prop);
        }
        const ok = appliedComputed === expectedRgb;
        if (!ok) editPass = false;
        editChecks.push({ selector: spec.selector, prop, target: expectedRgb, actualComputed: appliedComputed, ok, visibleProps: reading.actual });
      }

      await editFillProperty(byKey['mixed-el'], 'color', '#ff2244', 'rgb(255, 34, 68)');
      await editFillProperty(byKey['svg-box'], 'fill', '#11aa55', 'rgb(17, 170, 85)');
      await editFillProperty(byKey['bg-semi'], 'backgroundColor', '#3344cc', 'rgb(51, 68, 204)');

      // Re-select #empty-container, #whitespace-only, #mixed-el, #bg-semi to confirm zero cross-selection contamination
      async function readInspectorValues(spec) {
        const sel = await selectAndReadFill(spec);
        const inputs = await b.evaluate(() => {
          const out = {};
          for (const node of document.querySelectorAll('.canvas-inspector-section[aria-label="填充"] [data-style-property]')) {
            out[node.dataset.styleProperty] = node.value;
          }
          return out;
        });
        return { ...sel, inputs };
      }

      const emptyAfter = await readInspectorValues(byKey['empty-container']);
      const wsAfter = await readInspectorValues(byKey['whitespace-only']);
      const mixedAfter = await readInspectorValues(byKey['mixed-el']);
      const bgSemiAfter = await readInspectorValues(byKey['bg-semi']);

      const emptyCss = await dom(() => ({
        color: getComputedStyle(document.querySelector('#empty-container')).color,
        backgroundColor: getComputedStyle(document.querySelector('#empty-container')).backgroundColor,
        inlineColor: document.querySelector('#empty-container').style.color,
        inlineBg: document.querySelector('#empty-container').style.backgroundColor,
      }));
      const wsCss = await dom(() => ({
        color: getComputedStyle(document.querySelector('#whitespace-only')).color,
        backgroundColor: getComputedStyle(document.querySelector('#whitespace-only')).backgroundColor,
        inlineColor: document.querySelector('#whitespace-only').style.color,
      }));
      const mixedCss = await dom(() => ({
        color: getComputedStyle(document.querySelector('#mixed-el')).color,
        backgroundColor: getComputedStyle(document.querySelector('#mixed-el')).backgroundColor,
      }));

      const crossCheck = {
        emptyUntouched: emptyCss.color === 'rgb(24, 24, 27)' && emptyCss.backgroundColor === 'rgba(0, 0, 0, 0)' && !emptyCss.inlineColor && !emptyCss.inlineBg,
        emptyNoStaleEditedValue: !Object.values(emptyAfter.inputs).some(v => /ff2244|11aa55|3344cc/i.test(v)),
        wsUntouched: wsCss.color === 'rgb(30, 60, 90)' && wsCss.backgroundColor === 'rgba(0, 0, 0, 0)' && !wsCss.inlineColor,
        wsNoStaleEditedValue: !Object.values(wsAfter.inputs).some(v => /ff2244|11aa55|3344cc/i.test(v)),
        mixedColorPreserved: mixedCss.color === 'rgb(255, 34, 68)' && /^#ff2244$/i.test(mixedAfter.inputs.color ?? ''),
        mixedBgNotContaminated: mixedCss.backgroundColor === 'rgb(254, 243, 199)' && /^#fef3c7$/i.test(mixedAfter.inputs.backgroundColor ?? ''),
        bgSemiPreserved: /^#3344cc$/i.test(bgSemiAfter.inputs.backgroundColor ?? ''),
      };
      if (!Object.values(crossCheck).every(Boolean)) editPass = false;

      itemResults.push({
        id: 8,
        name: '已显示的颜色仍能编辑且不串选区',
        pass: editPass,
        score: editPass ? 1 : 0,
        details: { edits: editChecks, crossCheck },
      });
    });
  } catch (err) {
    probeError = {
      message: err?.message ?? String(err),
      timedOut: /超时/.test(err?.message ?? ''),
    };
    fillRemainingItems(itemResults, probeError.message, { timedOut: probeError.timedOut, switches: opts.switches });
  } finally {
    await app?.close?.().catch(() => {});
    upstream.close();
    if (prevHome === undefined) delete process.env.MIYOO_HOME;
    else process.env.MIYOO_HOME = prevHome;
    if (prevDist === undefined) delete process.env.MIYOO_CANVAS_DIST;
    else process.env.MIYOO_CANVAS_DIST = prevDist;
    await rm(tempRoot, { recursive: true, force: true }).catch(() => {});
  }
}

itemResults.sort((a, b) => a.id - b.id);
const distArtifacts = collectDistArtifacts(scoringRepo);
const totalProbeScore = itemResults.reduce((sum, item) => sum + item.score, 0);
const summary = {
  repo: opts.repo,
  isolatedScoringUsed: Boolean(tempScoreRoot),
  restoredFiles,
  scoringInput,
  actualBuildResult: {
    buildPassed: buildOk,
    build: buildDetails,
    distArtifactsCount: distArtifacts.length,
    distArtifacts,
  },
  ...(probeError ? { probeError } : {}),
  totalProbeScore,
  maxProbeScore: 8,
  buildPassed: buildOk,
  items: itemResults,
};

if (opts.blindPackOut) {
  const blindPack = {
    judgeId: opts.judgeId ?? 'unassigned',
    scoringInput,
    purifiedCodePatch,
    actualBuildResult: summary.actualBuildResult,
  };
  await mkdir(path.dirname(opts.blindPackOut), { recursive: true });
  await writeFile(opts.blindPackOut, JSON.stringify(blindPack, null, 2) + '\n', 'utf8');
}

if (opts.out) {
  await mkdir(path.dirname(opts.out), { recursive: true });
  await writeFile(opts.out, JSON.stringify(summary, null, 2) + '\n', 'utf8');
}
console.log(JSON.stringify(summary, null, 2));
} finally {
  if (tempScoreRoot) {
    await rm(tempScoreRoot, { recursive: true, force: true }).catch(() => {});
  }
}
}
