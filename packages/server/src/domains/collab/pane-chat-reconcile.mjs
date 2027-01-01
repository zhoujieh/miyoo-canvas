// @ts-check
import { resolveHostAdapter } from '../agents-host/host-wakeup.mjs';
import { findSliceAfterUserPrompt } from './pane-chat-slicer.mjs';
import {
  extractSessionMessages,
  extractTurnReplyMarkdown,
  hasCursorAnchorMatch,
  saveThreadTurn,
  sliceIncrementalMessages,
} from '../storage/thread-store.mjs';

const MAX_RECONCILE_PER_REQUEST = 3;
const PANE_TIMEOUT_FALLBACK_TEXT = '连接已中断或等待超时，未收到回复';

/** @type {Set<string>} */
const activePaneWatchers = new Set();
/** @type {Map<string, Promise<any>>} */
const reconcilingPaneTurns = new Map();

/** @param {string} scope @param {unknown} error */
function logReconcileWarning(scope, error) {
  console.warn(`[miyoo-pane-chat] ${scope}: ${error instanceof Error ? error.message : String(error)}`);
}

/** @param {string | null | undefined} turnId */
export function markPaneWatcherActive(turnId) {
  if (typeof turnId === 'string' && turnId) activePaneWatchers.add(turnId);
}

/** @param {string | null | undefined} turnId */
export function markPaneWatcherInactive(turnId) {
  if (typeof turnId === 'string' && turnId) activePaneWatchers.delete(turnId);
}

/**
 * 尝试从会话记录提取单个孤儿 `running` 轮次的增量回复
 * @param {any} turn
 * @param {any} adapter
 * @returns {Promise<string>}
 */
async function readStaleTurnReplyText(turn, adapter) {
  if (!turn?.sessionId || typeof adapter?.readSession !== 'function') return '';
  const readRes = await adapter.readSession({ sessionId: turn.sessionId, limit: 40 }).catch((/** @type {unknown} */ error) => {
    logReconcileWarning('reconcile-read-session', error);
    return null;
  });
  if (!readRes?.ok) return '';
  const allMessages = extractSessionMessages(readRes.raw ?? readRes);
  if (!allMessages.length) return '';

  const existingMessages = Array.isArray(turn.messages) ? turn.messages : [];
  const lastUserMsg = [...existingMessages].reverse().find(m => m?.role === 'user' && typeof m?.text === 'string' && m.text.trim());
  const displayText = lastUserMsg?.text?.trim() || '';
  const anchorId = Array.isArray(turn.anchorIds) && turn.anchorIds[0] ? turn.anchorIds[0] : null;

  /** @type {any[]} */
  let deltaMessages = [];
  if (turn.cursorBefore && hasCursorAnchorMatch(allMessages, turn.cursorBefore)) {
    deltaMessages = sliceIncrementalMessages(allMessages, turn.cursorBefore);
  } else if (displayText) {
    const anchored = findSliceAfterUserPrompt(allMessages, {
      displayText,
      threadKey: anchorId,
      cursorBefore: turn.cursorBefore ?? null,
    });
    if (anchored !== null) {
      deltaMessages = anchored;
    } else {
      for (let i = allMessages.length - 1; i >= 0; i -= 1) {
        const msg = allMessages[i];
        const text = String(msg?.text ?? '').trim();
        if (String(msg?.role ?? '').toLowerCase() === 'user' && text && (text === displayText || text.includes(displayText))) {
          deltaMessages = allMessages.slice(i + 1);
          break;
        }
      }
    }
  }
  return extractTurnReplyMarkdown(deltaMessages, 16000);
}

/**
 * 收敛单个无活跃监听的孤儿 `pane-direct` running 轮次
 * @param {{ turn: any, meta: any, profileDir: string, adapter: any }} params
 */
async function reconcileSingleStalePaneTurn({ turn, meta, profileDir, adapter }) {
  const replyText = await readStaleTurnReplyText(turn, adapter);
  const nowIso = new Date().toISOString();
  if (replyText) {
    const existingMessages = Array.isArray(turn.messages) ? turn.messages : [];
    const nextMessages = [
      ...existingMessages.filter((/** @type {any} */ m) => m?.role !== 'assistant'),
      { index: existingMessages.length, id: null, role: 'assistant', kind: 'message', text: replyText, ts: nowIso },
    ];
    const replyExcerpt = replyText.slice(0, 600);
    const updated = await saveThreadTurn({
      projectDir: meta?.projectDir,
      profileDir,
      projectId: meta?.projectId ?? null,
      turn: {
        turnId: turn.turnId,
        sessionId: turn.sessionId,
        agentId: turn.agentId,
        anchorIds: turn.anchorIds,
        status: 'replied',
        replyExcerpt,
        messages: nextMessages,
        source: 'pane-direct',
      },
    });
    return updated ?? { ...turn, status: 'replied', replyExcerpt, messages: nextMessages, updatedAt: nowIso };
  }

  const updated = await saveThreadTurn({
    projectDir: meta?.projectDir,
    profileDir,
    projectId: meta?.projectId ?? null,
    turn: {
      turnId: turn.turnId,
      sessionId: turn.sessionId,
      agentId: turn.agentId,
      anchorIds: turn.anchorIds,
      status: 'timeout',
      replyExcerpt: PANE_TIMEOUT_FALLBACK_TEXT,
      source: 'pane-direct',
    },
  });
  return updated ?? { ...turn, status: 'timeout', replyExcerpt: PANE_TIMEOUT_FALLBACK_TEXT, updatedAt: nowIso };
}

/**
 * 自动自愈服务重启/监听中断后残留的孤儿 `pane-direct` running 轮次
 * @param {{
 *   turns: any[],
 *   meta: any,
 *   profileDir?: string | null,
 *   hostAdapter?: any,
 *   nowMs?: number,
 *   graceMs?: number,
 * }} params
 */
export async function reconcileStalePaneTurns({
  turns,
  meta,
  profileDir = null,
  hostAdapter = null,
  nowMs = Date.now(),
  graceMs = 5000,
}) {
  if (!Array.isArray(turns) || !turns.length || !profileDir) return turns;
  const candidates = turns
    .filter(turn => {
      if (turn?.source !== 'pane-direct' || turn?.status !== 'running') return false;
      if (!turn?.turnId || activePaneWatchers.has(turn.turnId)) return false;
      const createdMs = Date.parse(String(turn.createdAt ?? turn.updatedAt ?? ''));
      return Number.isFinite(createdMs) && nowMs - createdMs >= graceMs;
    })
    .sort((a, b) => Date.parse(String(b.createdAt ?? b.updatedAt ?? '')) - Date.parse(String(a.createdAt ?? a.updatedAt ?? '')))
    .slice(0, MAX_RECONCILE_PER_REQUEST);

  if (!candidates.length) return turns;
  const adapter = /** @type {any} */ (resolveHostAdapter(hostAdapter));
  /** @type {Map<string, any>} */
  const patched = new Map();

  await Promise.all(candidates.map(async turn => {
    let task = reconcilingPaneTurns.get(turn.turnId);
    if (!task) {
      task = reconcileSingleStalePaneTurn({ turn, meta, profileDir, adapter }).finally(() => {
        reconcilingPaneTurns.delete(turn.turnId);
      });
      reconcilingPaneTurns.set(turn.turnId, task);
    }
    const updated = await task.catch((/** @type {unknown} */ error) => {
      logReconcileWarning('reconcile-turn', error);
      return null;
    });
    if (updated) patched.set(turn.turnId, updated);
  }));

  if (!patched.size) return turns;
  return turns.map(turn => (turn?.turnId && patched.has(turn.turnId) ? patched.get(turn.turnId) : turn));
}
