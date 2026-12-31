// @ts-check
import { useCallback, useEffect, useMemo } from 'react';
import {
  buildSelectBotPayload,
  filterOnlineBots,
  loadSelectedBotPreference,
  normalizeBotDescriptors,
  normalizeFetchBotsResult,
  resolveSelectedBotId,
  resolveServerBotId,
  saveSelectedBotPreference,
} from './agent-launch-model.mjs';

/**
 * 管理 AgentPickerPanel 内部 Bots 列表拉取、在线过滤、偏好恢复与选中回写。
 * @param {any} params
 */
export function useAgentPickerBots({
  bots,
  catalog,
  launchState,
  adapter,
  storage,
  botScopeKey,
  targetGroupId,
  selectedAgentId,
  selectedBotId,
  fetchedBotState,
  pickedBotId,
  dispatchUi,
  onSelectBot,
  onClose,
}) {
  const externalBots = Array.isArray(bots)
    ? bots
    : (Array.isArray(catalog?.bots) ? catalog.bots : (Array.isArray(launchState?.bots) ? launchState.bots : null));
  const fetchBotsFn = adapter?.fetchBots ?? launchState?.fetchBots ?? null;
  const selectBotFn = adapter?.selectBot ?? launchState?.selectBot ?? null;

  useEffect(() => {
    if (externalBots !== null || typeof fetchBotsFn !== 'function') return undefined;
    let cancelled = false;
    Promise.resolve().then(() => fetchBotsFn())
      .then((/** @type {any} */ result) => {
        if (!cancelled) dispatchUi({ type: 'SET_FETCHED_BOTS', payload: normalizeFetchBotsResult(result) });
      })
      .catch((/** @type {any} */ err) => {
        if (!cancelled) dispatchUi({ type: 'SET_FETCHED_BOTS', payload: { bots: [], selectedBot: null, sceneBots: null } });
        return err;
      });
    return () => { cancelled = true; };
  }, [externalBots, fetchBotsFn, dispatchUi]);

  useEffect(() => {
    dispatchUi({ type: 'SET_PICKED_BOT', botId: loadSelectedBotPreference(storage, botScopeKey) });
  }, [storage, botScopeKey, dispatchUi]);

  const onlineBots = useMemo(
    () => filterOnlineBots(normalizeBotDescriptors(externalBots ?? fetchedBotState.bots)),
    [externalBots, fetchedBotState.bots],
  );
  const hasBots = onlineBots.length > 0;

  const serverBotId = useMemo(() => resolveServerBotId({
    sceneBots: catalog?.sceneBots ?? launchState?.sceneBots ?? fetchedBotState.sceneBots,
    selectedBot: catalog?.selectedBot ?? launchState?.selectedBot ?? fetchedBotState.selectedBot,
    groupId: targetGroupId,
  }), [
    catalog?.sceneBots, catalog?.selectedBot,
    launchState?.sceneBots, launchState?.selectedBot,
    fetchedBotState.sceneBots, fetchedBotState.selectedBot,
    targetGroupId,
  ]);

  const activeBotId = useMemo(() => {
    if (!hasBots || (selectedAgentId && !selectedBotId)) return null;
    return resolveSelectedBotId(onlineBots, selectedBotId, pickedBotId, serverBotId);
  }, [hasBots, onlineBots, selectedAgentId, selectedBotId, pickedBotId, serverBotId]);

  const handlePickBot = useCallback((/** @type {any} */ bot) => {
    saveSelectedBotPreference(storage, botScopeKey, bot.id);
    dispatchUi({ type: 'SET_PICKED_BOT', botId: bot.id });
    if (typeof selectBotFn === 'function') {
      Promise.resolve()
        .then(() => selectBotFn(buildSelectBotPayload(bot, targetGroupId)))
        .catch((/** @type {any} */ err) => console.debug?.('[agent-picker] 切换 Bot 失败', err));
    }
    onSelectBot?.(bot.raw ?? bot);
    onClose?.('confirmed');
  }, [storage, botScopeKey, selectBotFn, targetGroupId, dispatchUi, onSelectBot, onClose]);

  return { onlineBots, hasBots, activeBotId, handlePickBot };
}
