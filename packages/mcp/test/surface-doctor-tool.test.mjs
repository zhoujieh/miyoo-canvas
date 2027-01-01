import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createCanvasTools } from '../src/server.mjs';
import { TOOL_ORDER } from '../src/tool-registry.mjs';

test('[MCP] miyoo_doctor 已注册并支持只读体检、工具补装硬锁与非侵入参数校验', async () => {
  assert.ok(TOOL_ORDER.includes('miyoo_doctor'));
  const root = await mkdtemp(path.join(tmpdir(), 'miyoo-doctor-mcp-'));
  const profileDir = path.join(root, '.profile');
  try {
    await mkdir(path.join(root, 'canvas'), { recursive: true });
    await mkdir(path.join(root, 'miniapp'), { recursive: true });
    await writeFile(path.join(root, 'miniapp', 'project.config.json'), JSON.stringify({ appid: 'wx123456' }));
    await writeFile(path.join(root, 'miniapp', 'app.json'), JSON.stringify({ pages: ['pages/index/index'] }));

    const call = createCanvasTools({
      project: root,
      profile: profileDir,
      server: 'http://127.0.0.1:49999',
      miyooHomeDir: profileDir,
    });

    const diag = await call('miyoo_doctor', { action: 'diagnose' });
    assert.equal(diag.ok, true);
    assert.equal(diag.action, 'diagnose');
    assert.ok(diag.detectedSurfaces.includes('miniapp'));
    assert.equal(diag.redLines.neverModifyBusinessCodeForCanvas, true);
    assert.equal(diag.redLines.neverModifyBusinessCodeSilently, true);
    assert.equal(diag.redLines.neverFabricateCredentialsOrBypassAuth, true);
    assert.equal(diag.projectConsentProtocol.forbidBusinessCodeEditsForCanvas, true);
    assert.doesNotMatch(diag.projectConsentProtocol.rule, /微调业务/);
    assert.ok(diag.surfaces.web && diag.surfaces.miniapp && diag.surfaces.ios && diag.surfaces.android && diag.surfaces.harmony);

    // 未带 confirm + planHash 必须被拦截（不会真正安装任何软件）
    const blocked = await call('miyoo_doctor', { action: 'install_tool', toolId: 'ios_idb' });
    assert.equal(blocked.executed, false);
    assert.ok(['consent_required', 'manual_required'].includes(blocked.status));

    // auto_prepare 拒绝非法 surface 组合
    await assert.rejects(() => call('miyoo_doctor', { action: 'auto_prepare', surface: 'harmony' }), /ios.*android/);

    // 参数 schema 拦截非白名单 toolId
    await assert.rejects(() => call('miyoo_doctor', { action: 'install_tool', toolId: 'curl-evil' }));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
