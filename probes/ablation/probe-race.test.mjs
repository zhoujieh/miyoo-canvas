import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync, cpSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { fillRemainingItems, findSettledClickPoint, probeItemDefs, SELECTION_CASES } from './probe.mjs';

const repoRoot = fileURLToPath(new URL('../../', import.meta.url));
const probeScriptPath = fileURLToPath(new URL('./probe.mjs', import.meta.url));
const fixtureHtmlPath = fileURLToPath(new URL('./fixture.html', import.meta.url));

function runProbeCli(args) {
  return spawnSync(process.execPath, [probeScriptPath, ...args], {
    cwd: repoRoot,
    encoding: 'utf8',
    maxBuffer: 20 * 1024 * 1024,
  });
}

function linkNodeModules(targetDir) {
  const rootNm = path.join(repoRoot, 'node_modules');
  if (existsSync(rootNm)) symlinkSync(rootNm, path.join(targetDir, 'node_modules'));
  const pkgsDir = path.join(repoRoot, 'packages');
  for (const pkg of ['canvas', 'server', 'schema', 'mcp']) {
    const srcNm = path.join(pkgsDir, pkg, 'node_modules');
    const dstPkg = path.join(targetDir, 'packages', pkg);
    if (existsSync(srcNm) && existsSync(dstPkg)) {
      symlinkSync(srcNm, path.join(dstPkg, 'node_modules'));
    }
  }
}

test('选区配置保持 11 类样本且全宽元素避开浮动检查器右侧遮挡区域', () => {
  assert.equal(SELECTION_CASES.length, 11);
  assert.equal(probeItemDefs(100).length, 7);
  for (const key of ['empty-container', 'bg-semi', 'bg-opaque', 'bg-transparent', 'bg-alpha-zero', 'mixed-el']) {
    const spec = SELECTION_CASES.find(c => c.key === key);
    assert.ok(spec, `缺少样本 ${key}`);
    assert.deepEqual(spec.clickAt, [0.2, 0.5], `${key} 应使用不被 #svg-box 浮动检查器遮挡的 [0.2, 0.5]`);
  }
});

test('红/绿回归：旧 [0.5, 0.5] 在浮动检查器动画落地后被遮挡，修复后等待动画稳定并点击未遮挡区域通过', async () => {
  const tempRoot = mkdtempSync(path.join(tmpdir(), 'miyoo-probe-race-'));
  const prevHome = process.env.MIYOO_HOME;
  const prevDist = process.env.MIYOO_CANVAS_DIST;
  process.env.MIYOO_HOME = path.join(tempRoot, 'miyoo-home');
  process.env.MIYOO_CANVAS_DIST = path.join(repoRoot, 'packages/canvas/dist');

  const { start } = await import(pathToFileURL(path.join(repoRoot, 'packages/server/server.mjs')).href);
  const { waitFor, withBrowser } = await import(pathToFileURL(path.join(repoRoot, 'packages/canvas/e2e/cdp.mjs')).href);

  const fixtureHtml = readFileSync(fixtureHtmlPath, 'utf8');
  const upstream = http.createServer((req, res) => {
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.end(fixtureHtml);
  });
  let app;

  try {
    upstream.listen(0, '127.0.0.1');
    await once(upstream, 'listening');

    const project = path.join(tempRoot, 'project');
    const profile = path.join(tempRoot, 'profile');
    mkdirSync(path.join(project, 'canvas'), { recursive: true });
    mkdirSync(profile, { recursive: true });
    writeFileSync(path.join(profile, 'profile.json'), JSON.stringify({
      schema: 'miyoo/0',
      id: 'race-probe',
      services: [{ id: 'probe-web', origin: `http://127.0.0.1:${upstream.address().port}` }],
    }));
    writeFileSync(path.join(project, 'canvas/canvas.json'), JSON.stringify({
      schema: 'miyoo/0',
      defaults: { device: { w: 390, h: 650 } },
      groups: [{ id: 'probe-group', title: '竞态回归', kind: 'flow' }],
      scenes: [{ id: 'probe', title: '竞态夹具', parent: 'probe-group', source: { kind: 'url', service: 'probe-web', path: '/' } }],
    }));
    writeFileSync(path.join(project, 'canvas/layout.json'), JSON.stringify({
      schema: 'miyoo/0',
      view: { focus: 'probe' },
      nodes: { probe: { x: 0, y: 0 } },
    }));

    app = await start({ project, profile, port: 0 });
    const iframeSel = '[data-board="probe"] .board-live-frame';

    await withBrowser(path.join(tempRoot, 'chrome'), async b => {
      await b.call('Page.navigate', { url: app.origin });
      await b.wait(iframeSel + '[data-miyoo-bridge="ready"]');
      await b.click('[aria-label="编辑元素"]');
      await waitFor(() => b.evaluate(() => Boolean(document.querySelector('[aria-label="编辑元素"][aria-pressed="true"]'))), '进入编辑模式');

      const { targetInfos } = await b.call('Target.getTargets');
      const target = targetInfos.find(info => info.type === 'iframe' && new URL(info.url).origin.includes('probe-web'));
      assert.ok(target, '应找到夹具 iframe');
      const { sessionId } = await b.call('Target.attachToTarget', { targetId: target.targetId, flatten: true });

      async function dom(fn, ...args) {
        const result = await b.call('Runtime.evaluate', {
          expression: `(${fn.toString()})(...${JSON.stringify(args)})`,
          returnByValue: true,
          awaitPromise: true,
        }, sessionId);
        if (result.exceptionDetails) {
          throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text);
        }
        return result.result.value;
      }

      await waitFor(() => dom(() => document.documentElement.dataset.miyooCanvasTool === 'edit'), '进入 edit 工具');

      const byKey = Object.fromEntries(SELECTION_CASES.map(c => [c.key, c]));

      // 1) Select #direct-text first so #canvas-inspector is mounted and animates on next selection
      const directPt = await findSettledClickPoint({ b, dom, iframeSel, spec: byKey['direct-text'], waitFor });
      await b.clickAt(directPt[0], directPt[1]);
      await waitFor(() => b.evaluate(() => (document.querySelector('.workspace-inspector .ui-panel-subtitle')?.textContent ?? '').includes('#direct-text')), '选中 #direct-text');

      // 2) Switch to #svg-box and verify old camera-only check passes WHILE floating inspector is still animating
      const svgPt = await findSettledClickPoint({ b, dom, iframeSel, spec: byKey['svg-box'], waitFor });
      await b.clickAt(svgPt[0], svgPt[1]);
      await waitFor(() => b.evaluate(() => (document.querySelector('.workspace-inspector .ui-panel-subtitle')?.textContent ?? '').includes('#svg-box')), '选中 #svg-box');

      const duringMotion = await b.evaluate(() => {
        const planeReady = Boolean(document.querySelector('.canvas-plane:not([data-camera-moving])'));
        const panel = document.querySelector('#canvas-inspector');
        const runningTransforms = panel ? panel.getAnimations().filter(a => a.playState === 'running').length : 0;
        return { planeReady, runningTransforms };
      });
      assert.equal(duringMotion.planeReady, true, '.canvas-plane 未处于相机移动态');
      assert.ok(duringMotion.runningTransforms > 0, '切到 #svg-box 时浮动检查器应有运行中的位移动画');

      // 3) RED check: wait for inspector motion to settle, then verify old [0.5, 0.5] is occluded by #canvas-inspector
      await waitFor(() => b.evaluate(() => {
        const panel = document.querySelector('#canvas-inspector');
        return !panel || panel.getAnimations().every(a => a.playState !== 'running');
      }), '浮动检查器位移动画结束');

      for (const occludedSel of ['#empty-container', '#bg-semi']) {
        const coords = await dom(sel => {
          const r = document.querySelector(sel).getBoundingClientRect();
          return [r.left + r.width * 0.5, r.top + r.height * 0.5, innerWidth, innerHeight];
        }, occludedSel);
        const hitInfo = await b.evaluate((frameSel, x, y, w, h) => {
          const r = document.querySelector(frameSel).getBoundingClientRect();
          const px = r.left + x * r.width / w;
          const py = r.top + y * r.height / h;
          const hit = document.elementFromPoint(px, py);
          return {
            hitsIframe: Boolean(hit?.matches(frameSel)),
            hitInspector: Boolean(hit?.closest('#canvas-inspector')),
          };
        }, iframeSel, coords[0], coords[1], coords[2], coords[3]);
        assert.equal(hitInfo.hitsIframe, false, `RED 验证：旧 [0.5, 0.5] 位置对 ${occludedSel} 应被遮挡`);
        assert.equal(hitInfo.hitInspector, true, `RED 验证：旧 [0.5, 0.5] 应命中 #canvas-inspector`);
      }

      // 4) GREEN check: new SELECTION_CASES + findSettledClickPoint succeeds cleanly for #empty-container and #bg-semi
      for (const nextKey of ['empty-container', 'svg-box', 'bg-semi']) {
        const spec = byKey[nextKey];
        const pt = await findSettledClickPoint({ b, dom, iframeSel, spec, waitFor });
        const animLeft = await b.evaluate(() => {
          const panel = document.querySelector('#canvas-inspector');
          return panel ? panel.getAnimations().filter(a => a.playState === 'running').length : 0;
        });
        assert.equal(animLeft, 0, `findSettledClickPoint(${spec.selector}) 返回前动画必须已结束`);
        await b.clickAt(pt[0], pt[1]);
        await waitFor(
          () => b.evaluate(sel => (document.querySelector('.workspace-inspector .ui-panel-subtitle')?.textContent ?? '').includes(sel), spec.selector),
          `GREEN 选中 ${spec.selector}`,
        );
      }
    });
  } finally {
    await app?.close?.().catch(() => {});
    upstream.close();
    if (prevHome === undefined) delete process.env.MIYOO_HOME;
    else process.env.MIYOO_HOME = prevHome;
    if (prevDist === undefined) delete process.env.MIYOO_CANVAS_DIST;
    else process.env.MIYOO_CANVAS_DIST = prevDist;
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('失败记录：未构建（缺少 dist 与构建命令失败）均将 8 项记为 0 分并输出 JSON', () => {
  const tempRoot = mkdtempSync(path.join(tmpdir(), 'miyoo-probe-unbuilt-'));
  try {
    // 1) --skip-build on unbuilt workspace
    const unbuiltDir = path.join(tempRoot, 'unbuilt');
    mkdirSync(path.join(unbuiltDir, 'packages/canvas/src'), { recursive: true });
    writeFileSync(path.join(unbuiltDir, 'package.json'), JSON.stringify({ name: 'tmp-unbuilt', private: true, type: 'module' }));
    const out1 = path.join(tempRoot, 'unbuilt.json');
    const r1 = runProbeCli(['--repo', unbuiltDir, '--no-restore', '--skip-build', '--out', out1]);
    assert.equal(r1.status, 0);
    const j1 = JSON.parse(readFileSync(out1, 'utf8'));
    assert.equal(j1.buildPassed, false);
    assert.equal(j1.totalProbeScore, 0);
    assert.equal(j1.items.length, 8);
    assert.ok(j1.items.every(i => i.pass === false && i.score === 0));

    // 2) npm run build fails
    const failBuildDir = path.join(tempRoot, 'fail-build');
    mkdirSync(failBuildDir, { recursive: true });
    writeFileSync(path.join(failBuildDir, 'package.json'), JSON.stringify({
      name: 'tmp-fail-build',
      private: true,
      type: 'module',
      scripts: { build: 'exit 1', test: 'exit 0' },
    }));
    const out2 = path.join(tempRoot, 'fail-build.json');
    const r2 = runProbeCli(['--repo', failBuildDir, '--no-restore', '--out', out2]);
    assert.equal(r2.status, 0);
    const j2 = JSON.parse(readFileSync(out2, 'utf8'));
    assert.equal(j2.buildPassed, false);
    assert.equal(j2.totalProbeScore, 0);
    assert.equal(j2.items.length, 8);
    assert.ok(j2.items.every(i => i.pass === false && i.score === 0));
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('失败记录：浏览器等待超时、单项构建测试失败及部分选区项失败都能正确落盘', () => {
  const tempRoot = mkdtempSync(path.join(tmpdir(), 'miyoo-probe-failures-'));
  try {
    // 1) Timeout inside withBrowser writes probeError + items 1..8 cleanly to --out
    const timeoutRepo = path.join(tempRoot, 'timeout-repo');
    mkdirSync(timeoutRepo, { recursive: true });
    writeFileSync(path.join(timeoutRepo, 'package.json'), JSON.stringify({ name: 'tmp-timeout', private: true, type: 'module' }));
    const skipNm = (src) => path.basename(src) !== 'node_modules';
    cpSync(path.join(repoRoot, 'packages/server'), path.join(timeoutRepo, 'packages/server'), { recursive: true, filter: skipNm });
    cpSync(path.join(repoRoot, 'packages/schema'), path.join(timeoutRepo, 'packages/schema'), { recursive: true, filter: skipNm });
    cpSync(path.join(repoRoot, 'packages/mcp'), path.join(timeoutRepo, 'packages/mcp'), { recursive: true, filter: skipNm });
    cpSync(path.join(repoRoot, 'packages/canvas'), path.join(timeoutRepo, 'packages/canvas'), { recursive: true, filter: skipNm });
    writeFileSync(path.join(timeoutRepo, 'packages/canvas/dist/index.html'), '<!doctype html><html><body><div>no-edit-button</div></body></html>');
    linkNodeModules(timeoutRepo);
    const timeoutOut = path.join(tempRoot, 'timeout.json');
    const rt = runProbeCli(['--repo', timeoutRepo, '--no-restore', '--skip-build', '--switches', '2', '--out', timeoutOut]);
    assert.equal(rt.status, 0, `timeoutRepo 失败 stderr: ${rt.stderr}`);
    const jt = JSON.parse(readFileSync(timeoutOut, 'utf8'));
    assert.equal(jt.buildPassed, true);
    assert.equal(jt.probeError?.timedOut, true);
    assert.match(jt.probeError?.message ?? '', /等待超时/);
    assert.equal(jt.items.length, 8);
    assert.equal(jt.totalProbeScore, 1);
    assert.equal(jt.items.find(i => i.id === 1)?.score, 1);
    for (let id = 2; id <= 8; id++) {
      const item = jt.items.find(i => i.id === id);
      assert.equal(item?.pass, false);
      assert.equal(item?.score, 0);
      assert.equal(item?.details?.timedOut, true);
    }

    // 2) Single/partial item failures: baseline has Items 1 and 8 pass while Items 2..7 fail cleanly
    const partialOut = path.join(tempRoot, 'partial.json');
    const rp = runProbeCli(['--repo', repoRoot, '--no-restore', '--skip-build', '--switches', '3', '--out', partialOut]);
    assert.equal(rp.status, 0);
    const jp = JSON.parse(readFileSync(partialOut, 'utf8'));
    assert.equal(jp.probeError ?? null, null);
    assert.equal(jp.totalProbeScore, 2);
    assert.equal(jp.items.find(i => i.id === 1)?.score, 1);
    assert.equal(jp.items.find(i => i.id === 8)?.score, 1);
    for (let id = 2; id <= 7; id++) {
      assert.equal(jp.items.find(i => i.id === id)?.pass, false);
      assert.equal(jp.items.find(i => i.id === id)?.score, 0);
    }

    // 3) fillRemainingItems preserves already-recorded passing items and only marks missing items
    const partialResults = [{ id: 1, name: 'build', pass: true, score: 1 }, { id: 2, name: 'x', pass: true, score: 1 }];
    fillRemainingItems(partialResults, '模拟单项超时', { timedOut: true, switches: 100 });
    assert.equal(partialResults.length, 8);
    assert.equal(partialResults.find(i => i.id === 1)?.score, 1);
    assert.equal(partialResults.find(i => i.id === 2)?.score, 1);
    assert.equal(partialResults.find(i => i.id === 8)?.score, 0);
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});
