// @ts-check
import React, { useEffect, useMemo, useState } from 'react';
import { Button, Card, HStack, IconButton, Text } from '../ui/workspace-controls';
import { Glyph } from '../ui/icons';
import {
  filterOnlineBots,
  loadSelectedBotPreference,
  normalizeBotDescriptors,
  resolveBotScopeKey,
  resolveDefaultBot,
  sanitizeBotAvatarUrl,
} from './agent-launch-model.mjs';
import { companionStreamStore } from './companion-stream-store.mjs';

const TERMINAL_BATCH_STATUSES = new Set([
  'replied', 'done', 'delivery_failed', 'failed', 'error', 'cancelled', 'timeout',
]);

/**
 * 统一判断是否为页面令牌无效/缺失错误码。
 */
export function isPageTokenErrorCode(/** @type {any} */ code) {
  return code === 'PAGE_TOKEN_INVALID' || code === 'PAGE_TOKEN_REQUIRED';
}

const FAILED_OR_UNCONFIRMED_DELIVERY_STATES = new Set(['notified_unconfirmed', 'failed_not_sent']);
const FAILED_OR_UNCONFIRMED_STATUSES = new Set(['unconfirmed', 'delivery_failed', 'failed_not_sent']);

/**
 * 归一化发送回调返回值与捕获异常为 `{ ok, message, code }`。
 */
export function resolveSubmitOutcome(/** @type {any} */ result, /** @type {any} */ capturedError = null, fallbackMessage = '发送失败，请稍后重试') {
  if (typeof result === 'function') throw new TypeError('resolveSubmitOutcome 须传入已 await 的结果而非函数回调');
  const isObj = typeof result === 'object' && result !== null;
  const isUnconfirmed = isObj && (
    result.unconfirmed === true
    || result.deliveryState === 'notified_unconfirmed'
    || result.status === 'unconfirmed'
    || result.batch?.status === 'unconfirmed'
  );
  const isFailedDelivery = isObj && (
    result.ok === false
    || isUnconfirmed
    || FAILED_OR_UNCONFIRMED_DELIVERY_STATES.has(result.deliveryState)
    || FAILED_OR_UNCONFIRMED_STATUSES.has(result.status)
    || FAILED_OR_UNCONFIRMED_STATUSES.has(result.batch?.status)
  );
  const ok = isObj ? !isFailedDelivery : result !== false;
  if (ok) return { ok: true, message: '', code: null };
  const defaultMsg = isUnconfirmed ? '发送状态未确认，暂未收到总管回执，请检查后重试' : fallbackMessage;
  return {
    ok: false,
    message: (isObj && (result.message || result.batch?.errorMessage)) || capturedError?.message || defaultMsg,
    code: (isObj && (result.code || result.reason)) || capturedError?.code || null,
  };
}

/**
 * 从 `pendingLaunchConfig`（AgentPickerPopover `create` 视图实时选型）构建带 brand/name 的展示对象。
 */
export function buildPendingLaunchDisplayAgent(/** @type {any} */ pendingLaunchConfig, /** @type {any} */ launchState) {
  if (!pendingLaunchConfig?.agent) return null;
  const found = (launchState?.agents ?? []).find((/** @type {any} */ a) => a?.id === pendingLaunchConfig.agent);
  return {
    agentId: null,
    brand: found?.brand ?? pendingLaunchConfig.agent,
    displayName: found?.displayName || found?.name || pendingLaunchConfig.agent,
    name: found?.name || found?.displayName || pendingLaunchConfig.agent,
  };
}

/**
 * 从 BotDescriptor 构造输入框触发按钮与派发链路共用的目标对象（`agentId` 与服务端 `bot.id` 对齐）。
 */
export function buildSelectedBotDisplayAgent(/** @type {any} */ bot, /** @type {any} */ { pathname } = {}) {
  if (!bot || typeof bot !== 'object') return null;
  const id = typeof (bot.botId ?? bot.id) === 'string' ? String(bot.botId ?? bot.id).trim() : '';
  if (!id) return null;
  const name = typeof bot.name === 'string' && bot.name.trim()
    ? bot.name.trim()
    : (typeof bot.displayName === 'string' && bot.displayName.trim() ? bot.displayName.trim() : id);
  return {
    kind: 'bot',
    agentId: id,
    botId: id,
    host: typeof bot.host === 'string' ? bot.host.trim() : '',
    targetAddress: typeof bot.targetAddress === 'string' && bot.targetAddress.trim() ? bot.targetAddress.trim() : null,
    name,
    displayName: name,
    avatarUrl: sanitizeBotAvatarUrl(bot.avatarUrl ?? null, pathname),
    description: typeof bot.description === 'string' ? bot.description.trim() : '',
    status: typeof bot.status === 'string' && bot.status.trim() ? bot.status.trim() : 'available',
    connectionMode: 'bot',
  };
}

/**
 * 解析当前场景的默认在线 Bot 展示对象与在线 Bot 数量（受控关闭时跳过默认回退）。
 */
export function useDefaultBotTarget(/** @type {any} */ { launchState = null, storage = null, sceneId = null, enabled = true } = {}) {
  const botGroupId = sceneId && !String(sceneId).startsWith(':') ? sceneId : null;
  const botScopeKey = useMemo(() => resolveBotScopeKey(null, botGroupId), [botGroupId]);
  const onlineBotCount = useMemo(
    () => filterOnlineBots(normalizeBotDescriptors(launchState?.bots)).length,
    [launchState?.bots],
  );
  const defaultBot = useMemo(() => {
    if (!enabled) return null;
    const resolved = resolveDefaultBot({
      bots: launchState?.bots,
      storedBotId: loadSelectedBotPreference(storage, botScopeKey),
      sceneBots: launchState?.sceneBots,
      selectedBot: launchState?.selectedBot,
      groupId: botGroupId,
    });
    return resolved ? buildSelectedBotDisplayAgent(resolved) : null;
  }, [enabled, launchState?.bots, launchState?.sceneBots, launchState?.selectedBot, storage, botScopeKey, botGroupId]);
  return { defaultBot, onlineBotCount };
}

/**
 * 若存在有效的待拉起配置 `pendingLaunchConfig`，先拉起新会话并返回新 `agentId`（失败返回错误对象）。
 */
export async function launchPendingConfigIfNeeded(/** @type {any} */ {
  pendingLaunchConfig,
  onConfirmLaunch,
  groupId = null,
  groupTitle = null,
} = {}) {
  if (!pendingLaunchConfig?.agent || typeof onConfirmLaunch !== 'function') {
    return { needed: false, ok: true, agentId: null };
  }
  const res = await onConfirmLaunch({
    agent: pendingLaunchConfig.agent,
    model: pendingLaunchConfig.model ?? null,
    effort: pendingLaunchConfig.effort ?? null,
    groupId: groupId && !String(groupId).startsWith(':') ? groupId : null,
    groupTitle: groupTitle ?? null,
  });
  if (!res?.ok) {
    return { needed: true, ok: false, message: res?.message || '拉起新会话失败，请重试', code: res?.code ?? null };
  }
  return {
    needed: true,
    ok: true,
    agentId: res.agentId ?? res.agent?.agentId ?? res.session?.agentId ?? null,
  };
}

/**
 * 执行一次随行 AI 追问提交并统一处理错误状态、草稿字段剥离与发送后收起逻辑。
 */
export async function runCompanionFollowUpSubmit(/** @type {any} */ {
  followText,
  targetAgentId = null,
  onSendFollowUp,
  selectedSkills,
  selectedMcps,
  state,
  isPinAnchor,
  isParkedPinDraft,
  pendingAskCount,
  lastFailedSubmitRef,
  setSubmitError,
  latestFreeDraftTextRef,
  dispatch,
  emptyList = [],
}) {
  setSubmitError(null);
  let capturedError = null;
  let result = false;
  try {
    result = await onSendFollowUp(followText, {
      skills: selectedSkills,
      preferredMcps: selectedMcps,
      pendingStyleItemIds: state.pendingStyleItemIds ?? emptyList,
      ...(targetAgentId ? { targetAgentId } : {}),
      onError: (/** @type {any} */ err) => { capturedError = err; },
    });
  } catch (err) {
    capturedError = err;
    result = false;
  }
  const outcome = resolveSubmitOutcome(result, capturedError);
  if (!outcome.ok) {
    lastFailedSubmitRef.current = { kind: 'followup', value: followText };
    setSubmitError({ message: outcome.message, code: outcome.code });
    return false;
  }
  lastFailedSubmitRef.current = null;
  setSubmitError(null);
  latestFreeDraftTextRef.current = '';
  if (pendingAskCount === 0) {
    dispatch({ type: 'SUBMIT_SUCCESS' });
    return true;
  }
  const hasDraftAnchorFields = Boolean(isPinAnchor && (isParkedPinDraft || state.anchor?.commentItemId || state.anchor?.isUnsentDraft));
  if (hasDraftAnchorFields || state.styleSummary || state.styleDiffs?.length || state.pendingStyleItemIds?.length) {
    const {
      freeCanvas: _fc,
      parkedBoardDraft: _pbd,
      parkedEntry: _pe,
      draftId: _did,
      draftText: _dt,
      commentItemId: _cid,
      isUnsentDraft: _ud,
      ...restAnchor
    } = state.anchor ?? {};
    dispatch({
      type: 'OPEN_SESSION_CARD',
      ...(hasDraftAnchorFields
        ? { anchor: restAnchor, pinId: state.focusPinId, turnId: state.focusTurnId, locked: state.pinLocked, side: state.lockedSide }
        : null),
      styleSummary: null,
      styleDiffs: [],
      pendingStyleItemIds: [],
    });
  }
  return true;
}

/**
 * 随行 AI 胶囊与完整会话卡共用的无边框就地持久错误条。
 * - 发送失败/续签失败时留在操作处，绝不自动消失；
 * - 支持「重试」、令牌失效时的「刷新页面」以及手动关闭。
 */
export function CompanionInlineError(/** @type {any} */ {
  message = '',
  code = null,
  disabled = false,
  stopPointerDown = false,
  onRetry = null,
  onDismiss = null,
}) {
  if (!message) return null;
  const handlePointerDown = stopPointerDown ? (/** @type {any} */ event) => event.stopPropagation() : undefined;
  const handleActionClick = (/** @type {any} */ fn) => (/** @type {any} */ event) => {
    if (stopPointerDown) event.stopPropagation();
    fn();
  };
  return (
    <div className="companion-inline-error" role="alert" data-testid="companion-inline-error">
      <span className="companion-inline-error-body">
        <Glyph name="Info" size={14} className="companion-inline-error-icon" />
        <span className="companion-inline-error-text">{message}</span>
      </span>
      <span className="companion-inline-error-actions">
        {onRetry && (
          <Button
            size="sm"
            variant="ghost"
            className="companion-inline-error-btn"
            label="重试"
            data-testid="companion-inline-error-retry"
            isDisabled={disabled}
            onPointerDown={handlePointerDown}
            onClick={handleActionClick(onRetry)}
          />
        )}
        {isPageTokenErrorCode(code) && (
          <Button
            size="sm"
            variant="ghost"
            className="companion-inline-error-btn"
            label="刷新页面"
            data-testid="companion-inline-error-refresh"
            onPointerDown={handlePointerDown}
            onClick={handleActionClick(() => {
              if (typeof window !== 'undefined' && window.location?.reload) window.location.reload();
            })}
          />
        )}
        {onDismiss && (
          <IconButton
            size="sm"
            variant="ghost"
            className="companion-inline-error-dismiss"
            label="关闭错误提示"
            data-testid="companion-inline-error-dismiss"
            icon={<Glyph name="X" size={13} />}
            onPointerDown={handlePointerDown}
            onClick={handleActionClick(onDismiss)}
          />
        )}
      </span>
    </div>
  );
}

/**
 * SSE `thread-stream` 终态事件偶发丢失时，借 `changes` 批次落终态自动回拉快照对齐并清理残留转圈。
 */
export function useTerminalBatchStreamSync(/** @type {any} */ {
  batches,
  sceneId,
  agentId = null,
  isPublicReview = false,
  canCollaborateAgent = true,
  store = companionStreamStore,
}) {
  const terminalBatchTurnKey = useMemo(() => {
    const list = Array.isArray(batches) ? batches : [];
    return list
      .filter(b => b?.turnId && TERMINAL_BATCH_STATUSES.has(b.status))
      .map(b => `${b.turnId}:${b.status}`)
      .sort()
      .join('|');
  }, [batches]);

  useEffect(() => {
    if (isPublicReview || !canCollaborateAgent || !sceneId || !terminalBatchTurnKey) return;
    const streaming = store.getSnapshot().streamingByTurn ?? {};
    const streamingTurnIds = Object.keys(streaming);
    if (!streamingTurnIds.length) return;
    const terminalIds = new Set(terminalBatchTurnKey.split('|').map(entry => entry.split(':')[0]).filter(Boolean));
    const matched = streamingTurnIds.filter(id => terminalIds.has(id));
    if (!matched.length) return;
    for (const turnId of matched) {
      void store.loadSceneThreads({
        sceneId,
        agentId,
        turnId,
        isPublicReview,
      }).finally(() => {
        store.clearStreamTurn(turnId);
      });
    }
  }, [terminalBatchTurnKey, sceneId, agentId, canCollaborateAgent, isPublicReview, store]);
}

const VERIFY_CONFIRM_COPY = '请确认此改动是否验收通过？';

const IN_FLIGHT_ACTION_STATUSES = new Set(['notified', 'acked', 'queued', 'processing']);
const FAILED_ACTION_STATUSES = new Set(['error', 'failed', 'delivery_failed', 'returned', 'rejected']);

function isInFlightChangeItem(/** @type {any} */ item) {
  return Boolean(
    item && (
      IN_FLIGHT_ACTION_STATUSES.has(item.status)
      || IN_FLIGHT_ACTION_STATUSES.has(item.unifiedState)
      || item.activeBatchId
    ),
  );
}

/**
 * 兜底清除非待验态或孤立改动项（进行中条目与 prompt 优先走强制终止清除，评论走删除、样式走删草稿/已交付、其余走验收消除）。
 */
export async function dismissCompanionItem(/** @type {any} */ item, /** @type {any} */ {
  review = null, changeSheet = null, stateRef = null, activeFocusPin = null,
  shouldDismissAfterVerify = null, onDismissPin = null, onFallbackVerify = null,
  showTransientStatus = null, getLastError = null,
} = {}) {
  if (!item?.id) return false;
  const inFlight = isInFlightChangeItem(item);
  const runForceDismiss = async () => {
    if (typeof changeSheet?.forceDismissItems !== 'function') {
      showTransientStatus?.('当前无法终止并清除该条目，请刷新页面后重试', 0);
      return false;
    }
    const ok = await changeSheet.forceDismissItems([item.id]);
    if (ok === false) {
      const errMsg = getLastError?.() || changeSheet?.getLastError?.() || '';
      showTransientStatus?.(errMsg || '终止并清除失败，请刷新页面后重试', 0);
      return false;
    }
    if (ok && shouldDismissAfterVerify?.({ state: stateRef?.current, focusPin: activeFocusPin, verifiedItemId: item.id })) {
      onDismissPin?.();
    }
    return Boolean(ok);
  };

  if (inFlight) {
    return runForceDismiss();
  }
  if (item.kind === 'comment' && item.annotationId && review?.requestDelete) {
    review.requestDelete({ id: item.annotationId });
    return true;
  }
  if (item.kind === 'style' && changeSheet?.deleteStyleItem) {
    const allowDelivered = Boolean((item.deliveredRevision ?? 0) > 0 || item.status !== 'pending');
    const ok = await changeSheet.deleteStyleItem(item.id, { allowDelivered });
    if (ok === false) {
      const errMsg = getLastError?.() || changeSheet?.getLastError?.() || '';
      showTransientStatus?.(errMsg || '清除失败，请刷新页面后重试', 0);
      return false;
    }
    if (ok && shouldDismissAfterVerify?.({ state: stateRef?.current, focusPin: activeFocusPin, verifiedItemId: item.id })) {
      onDismissPin?.();
    }
    return Boolean(ok);
  }
  if (item.kind === 'prompt' && typeof changeSheet?.forceDismissItems === 'function') {
    return runForceDismiss();
  }
  return onFallbackVerify ? onFallbackVerify(item) : false;
}

export function resolveChangeItemActionCopy(/** @type {any} */ item, /** @type {any} */ { canVerify = false } = {}) {
  if (canVerify) return VERIFY_CONFIRM_COPY;
  const status = item?.status ?? 'pending';
  if (status === 'pending' || status === 'draft') return '待发送修改';
  if (IN_FLIGHT_ACTION_STATUSES.has(status)) return '处理中，暂不可验收';
  if (FAILED_ACTION_STATUSES.has(status)) return '处理未完成，可清除';
  return '此改动项已孤立，可清除';
}

/**
 * 会话卡内单条改动项的「回到现场 / 验收通过 / 清除 / 终止并清除」操作行。
 * 仅在确处待验收态（done/replied 且具备 onVerifyItem）时显示验收提示，其余状态提供准确文案与可清除兜底出口。
 */
export function ChangeItemActionRow(/** @type {any} */ { item, onRestoreAnchor, onVerifyItem, onDismissItem = null }) {
  const [pending, setPending] = useState(false);
  const status = item?.status ?? 'pending';
  const isDone = status === 'done' || status === 'replied';
  const canVerify = Boolean(isDone && onVerifyItem);
  const canDismiss = Boolean(!canVerify && onDismissItem);
  const isInFlight = IN_FLIGHT_ACTION_STATUSES.has(status) || IN_FLIGHT_ACTION_STATUSES.has(item?.unifiedState);
  const dismissLabel = isInFlight ? '终止并清除' : '清除';
  const labelText = resolveChangeItemActionCopy(item, { canVerify });
  return (
    <Card
      className="csc-change-row"
      padding={1}
      data-change-item-id={item?.id}
      data-status={status}
      data-tone={canVerify ? 'warning' : 'neutral'}
    >
      <HStack align="center" justify="between" gap={1} width="100%">
        <Text size="sm" weight="medium" className="csc-change-label" maxLines={1}>
          {labelText}
        </Text>
        <HStack align="center" gap={0.5} className="csc-change-actions">
          {onRestoreAnchor && (item?.anchor || item?.selector) && (
            <IconButton
              size="sm"
              variant="ghost"
              className="csc-change-restore-btn"
              label="回到现场"
              tooltip="回到现场"
              data-testid="companion-restore-anchor"
              icon={<Glyph name="Crosshair" size={13} />}
              onClick={() => onRestoreAnchor(item)}
            />
          )}
          {canVerify && (
            <Button
              size="sm"
              variant="secondary"
              className="csc-change-verify-btn"
              label="验收通过"
              isLoading={pending}
              data-testid="companion-verify-item"
              onClick={async (/** @type {any} */ event) => {
                event.stopPropagation();
                if (pending) return;
                setPending(true);
                try {
                  await onVerifyItem(item);
                } finally {
                  setPending(false);
                }
              }}
            />
          )}
          {canDismiss && (
            <Button
              size="sm"
              variant="ghost"
              label={dismissLabel}
              isLoading={pending}
              data-testid="companion-dismiss-item"
              onClick={async (/** @type {any} */ event) => {
                event.stopPropagation();
                if (pending) return;
                setPending(true);
                try {
                  await onDismissItem(item);
                } finally {
                  setPending(false);
                }
              }}
            />
          )}
        </HStack>
      </HStack>
    </Card>
  );
}
