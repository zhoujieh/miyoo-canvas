import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { buildDirectFailureMessage } from '../src/domains/agents-host/orca-direct.mjs';
import { persistInitialRunningTurn, listThreadTurns } from '../src/domains/storage/thread-store.mjs';

test('[业务] #130Y：buildDirectFailureMessage 输出大白话原因与动作，persistInitialRunningTurn 不裸露 [page-index]', async () => {
  assert.equal(buildDirectFailureMessage('refused'), '当前会话拒绝了本次请求，已退回待发送，请换个会话重试');
  assert.equal(buildDirectFailureMessage('fenced'), '当前会话已重置，已退回待发送，请重新选择会话重试');
  assert.equal(buildDirectFailureMessage('unproven'), '暂未确认会话是否收到消息，已退回待发送，请换个会话重试');
  assert.equal(buildDirectFailureMessage('failed'), '发送超时未响应，已退回待发送，请换个会话重试');
  assert.equal(buildDirectFailureMessage('failed', '连接断开'), '发送未完成（连接断开），已退回待发送，请换个会话重试');

  const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'miyoo-thread-130y-'));
  try {
    const profileDir = path.join(tmpRoot, 'profile');
    const projectDir = path.join(tmpRoot, 'proj');
    await mkdir(profileDir, { recursive: true });
    await mkdir(projectDir, { recursive: true });

    await persistInitialRunningTurn({
      projectDir,
      profileDir,
      projectId: 'p1',
      batch: {
        turnId: 'turn_single_scene',
        batchId: 'batch_1',
        frozenItems: [{ id: 'prompt:abc12345', sceneId: 'page-index', sceneTitle: '首页', text: '把按钮圆角调大' }],
      },
      routing: { sessionId: 'sess-1', agentId: 'a-1', connectionMode: 'orca-direct' },
      now: '2026-12-24T12:00:00.000Z',
    });

    const turns = await listThreadTurns({ projectDir, profileDir, limit: 10 });
    const stored = turns.find(t => t.turnId === 'turn_single_scene');
    assert.equal(stored?.messages?.[0]?.text, '把按钮圆角调大', '单画板用户气泡不应硬拼 [page-index]');
  } finally {
    await rm(tmpRoot, { recursive: true, force: true });
  }
});
