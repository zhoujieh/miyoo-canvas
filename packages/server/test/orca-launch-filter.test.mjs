import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createOrcaHostAdapter } from '../src/host-wakeup.mjs';
import { isAgentUnavailableForLaunch } from '../src/orca-launch.mjs';

test('[业务] orca-launch：isAgentUnavailableForLaunch 与 getLaunchCapability 自动过滤未登录/未安装 Agent', async () => {
  assert.equal(isAgentUnavailableForLaunch({ ok: false, message: 'codex: The provider account is signed out.' }), true);
  assert.equal(isAgentUnavailableForLaunch({ ok: false, message: 'agent is not installed' }), true);
  assert.equal(isAgentUnavailableForLaunch({ ok: false, unsupported: true, message: 'unsupported' }), true);
  assert.equal(isAgentUnavailableForLaunch({ ok: false, message: 'temporary timeout' }), false);
  assert.equal(isAgentUnavailableForLaunch({ ok: true, models: [{ id: 'm1' }] }), false);

  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'miyoo-orca-signedout-')));
  const repoDir = path.join(root, 'repo');
  await mkdir(repoDir, { recursive: true });
  const execFileImpl = async (_bin, args) => {
    if (args[0] === 'worktree' && args[1] === 'list') {
      return { stdout: JSON.stringify({ ok: true, result: { worktrees: [{ id: 'wt-1', path: repoDir, selector: `id:repo-1::${repoDir}` }] } }) };
    }
    if (args[0] === 'agent' && args[1] === 'installed') {
      return {
        stdout: JSON.stringify({
          ok: true,
          result: {
            agents: [
              { id: 'claude', name: 'Claude', default: false },
              { id: 'codex', name: 'Codex', default: true },
              { id: 'gemini', name: 'Gemini', default: false },
            ],
          },
        }),
      };
    }
    if (args[0] === 'agent' && args[1] === 'models') {
      const agentId = args[args.indexOf('--agent') + 1];
      if (agentId === 'codex') {
        const err = new Error('Command failed: orca agent models --agent codex --json');
        err.stdout = JSON.stringify({ ok: false, error: { code: 'provider_signed_out', message: 'codex: The provider account is signed out.' } });
        throw err;
      }
      if (agentId === 'gemini') {
        const err = new Error('Command failed: orca agent models --agent gemini --json');
        err.stdout = JSON.stringify({ ok: false, error: { code: 'not_found', message: 'gemini not installed (ENOENT)' } });
        throw err;
      }
      return { stdout: JSON.stringify({ ok: true, result: { agent: agentId, models: [{ id: `${agentId}-m1`, label: 'Claude M1', isDefault: true, efforts: [] }] } }) };
    }
    throw new Error(`unexpected cli call: ${args.join(' ')}`);
  };

  try {
    const adapter = createOrcaHostAdapter({ execFileImpl });
    const cap = await adapter.getLaunchCapability({ projectDir: repoDir });
    assert.equal(cap.available, true);
    assert.deepEqual(cap.agents.map(a => a.id), ['claude'], '未登录的 codex 与未安装的 gemini 应自动隐藏');
    assert.equal(cap.defaultAgentId, 'claude');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
