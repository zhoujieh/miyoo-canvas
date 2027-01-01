import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createOrcaHostAdapter } from '../src/domains/agents-host/host-wakeup.mjs';

test('[业务] orca-launch：正向实证准入（仅 ok===true 且非空模型入列）并随 getLaunchCapability 直接返回 modelsByAgent', async () => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'miyoo-orca-positive-')));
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
              { id: 'unknown-zh', name: '未知中文报错', default: false },
              { id: 'empty-ok', name: '空模型', default: false },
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
        err.stdout = JSON.stringify({ ok: false, error: { code: 'mystery', message: 'arbitrary failure' } });
        throw err;
      }
      if (agentId === 'unknown-zh') {
        const err = new Error('Command failed: orca agent models --agent unknown-zh --json');
        err.stdout = JSON.stringify({ ok: false, error: { code: 'custom', message: '账号异常无法拉取' } });
        throw err;
      }
      if (agentId === 'empty-ok') {
        return { stdout: JSON.stringify({ ok: true, result: { agent: agentId, models: [] } }) };
      }
      return { stdout: JSON.stringify({ ok: true, result: { agent: agentId, models: [{ id: 'claude-m1', label: 'Claude M1', isDefault: true, efforts: [] }] } }) };
    }
    throw new Error(`unexpected cli call: ${args.join(' ')}`);
  };

  try {
    const adapter = createOrcaHostAdapter({ execFileImpl });
    const cap = await adapter.getLaunchCapability({ projectDir: repoDir });
    assert.equal(cap.available, true);
    assert.deepEqual(cap.agents.map(a => a.id), ['claude'], '任何 ok:false 或空模型 Agent 不论中英文报错一律过滤');
    assert.equal(cap.defaultAgentId, 'claude');
    assert.deepEqual(cap.modelsByAgent, {
      claude: [{ id: 'claude-m1', label: 'Claude M1', description: null, isDefault: true, efforts: [], defaultEffort: null }],
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
