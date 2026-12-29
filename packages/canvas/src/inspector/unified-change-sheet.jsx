// @ts-check
import React, { useCallback, useMemo, useRef, useState } from 'react';
import { Glyph } from '../ui/icons';
import { Button, Card, Text, TextInput, Tooltip, VStack } from '../ui/controls';
import { ChatSendButton } from '../ui/rich-controls';
import { PanelAlertDialog, PanelShell, ToolButton } from '../ui';
import { Collapse, MotionList, useAnimatedPanelHeight } from '../ui/motion';
import { AgentTargetIcon } from '../agents/agent-status-pill';
import { AgentPickerPopover } from '../agents/agent-picker-popover';
import { isSameLaunchConfig, resolveInitialPickerView } from '../agents/agent-launch-model.mjs';
import { agentDisplayColor } from '../agents/agent-palette.mjs';
import {
  CHANGE_STATUS,
  DELIVERY_PHASE,
  canReplyToItem,
  styleReplyKey,
  deriveSheetSummary,
  groupChangeItems,
} from './change-sheet-model.mjs';
import { selectChangeSheetBacklogItems } from './change-sheet-visibility.mjs';
import { stylePageKey } from './style-handoff-model.mjs';
import {
  agentAvatarInitial,
  formatAgentSessionLabels,
  resolveDispatchTargetAgent,
} from '../agents/agent-target.mjs';
import { ChangeItemRow } from './change-sheet-row';
import './unified-change-sheet.css';

/** @public */
export { ChangeSheetToolbarButton, ChangeSheetTriggerPill, selectRecentAgent } from './change-sheet-trigger';

function decodeDisplayRoute(/** @type {any} */ route) {
  if (!route) return '/';
  try {
    return decodeURIComponent(route);
  } catch {
    return route;
  }
}

function formatSheetAgentTooltip(/** @type {any} */ agent) {
  const name = agent.sessionTitle || agent.displayName || agent.brandLabel || agent.agentId;
  const rawScenes = Array.isArray(agent.boundSceneTitles) && agent.boundSceneTitles.length > 0
    ? agent.boundSceneTitles
    : (agent.sceneTitle ? [agent.sceneTitle] : []);
  const scenes = rawScenes
    .filter((/** @type {any} */ scene) => typeof scene === 'string' && scene.trim() && !name.includes(scene.trim()))
    .join('、');
  return scenes ? `${name} · ${scenes}` : name;
}

export function formatSheetAgentChipLabel(/** @type {any} */ agent, /** @type {any} */ allAgents = []) {
  const sessionTitle = (agent.sessionTitle || '').trim();
  const rawScenes = Array.isArray(agent.boundSceneTitles) && agent.boundSceneTitles.length > 0
    ? agent.boundSceneTitles
    : (agent.sceneTitle ? [agent.sceneTitle] : []);
  const primaryScene = rawScenes.find((/** @type {any} */ scene) => typeof scene === 'string' && scene.trim())?.trim() || '';
  const brandKey = (agent.brandLabel || agent.brand || agent.name || '').trim().toLowerCase();
  const hasDuplicateBrand = Boolean(brandKey) && Array.isArray(allAgents)
    && allAgents.filter(item => ((item?.brandLabel || item?.brand || item?.name || '').trim().toLowerCase()) === brandKey).length > 1;
  if (sessionTitle) return sessionTitle;
  if (hasDuplicateBrand && primaryScene) return primaryScene;
  const fallbackName = (agent.displayName || agent.brandLabel || agent.name || '').trim();
  if (fallbackName) return fallbackName;
  return primaryScene || agent.agentId || '会话';
}

/**
 * 独立按需修改单浮层（约 340px 宽）：
 * 默认仅展示未发送给 Agent 的评论/样式修改，以及直发失败/超时回退留存条目。
 */
export function UnifiedChangeSheet(/** @type {any} */ {
  state,
  styles,
  review,
  narrow,
  embedded = false,
  authorProfile,
  projectName: _projectName = '',
  targetMode = 'legacy_binding',
  agents = [],
  selectedTargetAgentId = null,
  onSelectTargetAgent = null,
  pickingTarget = false,
  missingTargetIds = null,
  otherPageIds = null,
  backlogOnly = false,
  launchState = null,
  currentGroupId = null,
  currentGroupTitle = null,
  storage = null,
  onLaunched = null,
  onClose,
  onLocateItem,
  onDeselectItem,
  onNotifyAgent,
  onRecallItems,
  onRetryBatch,
  onSupersedeBatch,
  onRefreshCurrentPage,
  onVerifyItem,
  onCompleteItem,
  onMarkHandled,
  onAddFollowUpReply,
  onDeleteStyleItem,
  onDeleteCommentItem,
  onCreateSession = null,
}) {
  const [confirmSupersede, setConfirmSupersede] = useState(/** @type {any} */ (null));
  const [confirmClear, setConfirmClear] = useState(false);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [pickerView, setPickerView] = useState('sessions');
  const [pendingLaunchConfig, setPendingLaunchConfig] = useState(/** @type {any} */ (null));
  const [pickerFocusNonce, setPickerFocusNonce] = useState(0);
  const sessionTriggerRef = useRef(/** @type {any} */ (null));

  const handlePickerViewChange = useCallback((/** @type {any} */ nextView) => {
    if (nextView === 'sessions') setPendingLaunchConfig(null);
    setPickerView(nextView);
  }, []);

  const handleLaunchSelectionChange = useCallback((/** @type {any} */ cfg) => {
    if (!cfg?.agent) return;
    setPendingLaunchConfig((/** @type {any} */ prev) => (isSameLaunchConfig(prev, cfg) ? prev : cfg));
  }, []);

  const summary = useMemo(() => deriveSheetSummary(state), [state]);
  const panelRef = useRef(/** @type {any} */ (null));
  const headerRef = useRef(/** @type {any} */ (null));
  const extraRef = useRef(/** @type {any} */ (null));
  const scrollInnerRef = useRef(/** @type {any} */ (null));
  const footerWrapRef = useRef(/** @type {any} */ (null));
  useAnimatedPanelHeight(panelRef, [headerRef, extraRef, scrollInnerRef, footerWrapRef], { enabled: !embedded });

  const visibleItems = useMemo(() => {
    if (backlogOnly) return selectChangeSheetBacklogItems(state);
    return (state?.items ?? []).filter((/** @type {any} */ item) => {
      if (item.removedFromSource) return false;
      return !(Boolean(item.legacyResolved) || item.status === CHANGE_STATUS.VERIFIED);
    });
  }, [state, backlogOnly]);

  const pages = useMemo(() => groupChangeItems(visibleItems), [visibleItems]);
  const detachedReplies = [...(state.styleReplies ?? [])].filter((/** @type {any} */ [key]) =>
    !state.items.some((/** @type {any} */ item) => styleReplyKey(item) === key && canReplyToItem(item)));
  const orphans = (review?.stored ?? []).filter((/** @type {any} */ note) => note.status === 'orphaned' &&
    !state.items.some((/** @type {any} */ item) => item.annotationId === note.id));
  const localStyles = visibleItems.filter((/** @type {any} */ item) => item.kind === 'style' && styles?.drafts.has(item.sceneId));
  const canClear = localStyles.length > 0 && localStyles.every((/** @type {any} */ item) =>
    item.status === 'pending' && !item.deliveredRevision && !item.activeBatchId);

  const { delivery, bindingSummary } = state;
  const labeledAgents = useMemo(() => formatAgentSessionLabels(agents), [agents]);
  const dispatchTargetAgent = useMemo(() => (targetMode === 'copy' ? null : resolveDispatchTargetAgent({
    agents: labeledAgents,
    items: visibleItems,
    bindingSummary,
    boardOwners: state?.boardOwners,
    selectedAgentId: selectedTargetAgentId,
  })), [targetMode, labeledAgents, visibleItems, bindingSummary, state?.boardOwners, selectedTargetAgentId]);
  const dispatchAgents = useMemo(() => {
    const active = labeledAgents.filter((/** @type {any} */ agent) => agent && agent.canWake);
    if (active.length > 0) return active;
    if (targetMode === 'legacy_binding' && bindingSummary?.bound && dispatchTargetAgent) {
      return [dispatchTargetAgent];
    }
    return [];
  }, [labeledAgents, targetMode, bindingSummary?.bound, dispatchTargetAgent]);
  const hasError = delivery?.phase === DELIVERY_PHASE.ERROR && delivery?.message;
  const unconfirmedBatch = summary.unconfirmedBatch;
  const isUnconfirmed = delivery?.phase === DELIVERY_PHASE.UNCONFIRMED || Boolean(unconfirmedBatch);
  const canLaunchInline = Boolean(launchState?.available);
  const hasVisibleBacklog = visibleItems.length > 0;

  async function handleLaunchAndDispatch(/** @type {any} */ launchConfig) {
    if (!launchState?.launchSession) return { ok: false, message: '当前环境不支持新建会话' };
    const result = await launchState.launchSession({
      ...launchConfig,
      itemIds: visibleItems.map((/** @type {any} */ item) => item.id),
      dispatchChanges: true,
    });
    if (result?.ok) {
      setPickerOpen(false);
      onLaunched?.(result);
    }
    return result;
  }

  function handleDispatchToAgent(/** @type {any} */ agent, /** @type {any} */ phase) {
    if (!agent || delivery.inFlight) return;
    if (pickingTarget) {
      onSelectTargetAgent?.(agent);
      return;
    }
    onSelectTargetAgent?.(agent);
    onNotifyAgent?.(phase, agent.agentId);
  }

  function renderAgentDispatchBar() {
    const activeDispatchAgent = dispatchTargetAgent || dispatchAgents[0] || null;

    if (!activeDispatchAgent) {
      return (
        <div
          className="change-sheet-dispatch-bar"
          data-testid="change-sheet-agent-strip"
          role="group"
          aria-label="新建会话并发送"
        >
          <button
            ref={sessionTriggerRef}
            type="button"
            className="change-sheet-session-trigger"
            data-testid="change-sheet-add-agent"
            aria-label="新建会话"
            aria-expanded={pickerOpen}
            disabled={Boolean(delivery.inFlight)}
            onClick={() => {
              if (!canLaunchInline && onCreateSession) {
                onCreateSession();
                return;
              }
              setPickerView('create');
              setPickerFocusNonce(n => n + 1);
              setPickerOpen(prev => !prev);
            }}
          >
            <Glyph name="Plus" size={14} />
            <span className="change-sheet-session-trigger-label">新建会话</span>
          </button>
          <AgentPickerPopover
            open={pickerOpen}
            anchorRef={sessionTriggerRef}
            placement="above"
            alignment="start"
            matchAnchorWidth
            testId="change-sheet-agent-picker"
            focusNonce={pickerFocusNonce}
            view="create"
            allowSessionSwitch={false}
            launchState={launchState}
            agents={[]}
            currentGroupId={currentGroupId}
            currentGroupTitle={currentGroupTitle}
            storage={storage}
            confirmLabel="新建并发送"
            canCreate={canLaunchInline}
            onConfirmLaunch={handleLaunchAndDispatch}
            onClose={() => setPickerOpen(false)}
          />
        </div>
      );
    }

    const triggerLabel = formatSheetAgentChipLabel(activeDispatchAgent, dispatchAgents);
    const triggerTip = formatSheetAgentTooltip(activeDispatchAgent);

    return (
      <div
        className="change-sheet-dispatch-bar"
        data-testid="change-sheet-agent-strip"
        role="group"
        aria-label="选择会话并发送修改单"
      >
        <Tooltip content={triggerTip} placement="above" alignment="start" hasHoverIndication={false}>
          <button
            ref={sessionTriggerRef}
            type="button"
            className="change-sheet-session-trigger"
            data-testid="change-sheet-session-trigger"
            data-target-agent-id={activeDispatchAgent.agentId}
            data-target-agent-brand={activeDispatchAgent.brand || 'fallback'}
            aria-label={`当前会话：${triggerTip}`}
            aria-expanded={pickerOpen}
            disabled={Boolean(delivery.inFlight)}
            style={/** @type {any} */ ({ '--agent-color': agentDisplayColor(activeDispatchAgent) })}
            onClick={() => {
              setPickerView(resolveInitialPickerView({ agents: dispatchAgents, launchAvailable: canLaunchInline, pendingLaunchConfig }));
              setPickerFocusNonce(n => n + 1);
              setPickerOpen(prev => !prev);
            }}
          >
            {activeDispatchAgent.brand ? (
              <AgentTargetIcon agent={activeDispatchAgent} size={14} />
            ) : (
              <span className="agent-avatar-initial" aria-hidden="true">{agentAvatarInitial(activeDispatchAgent)}</span>
            )}
            <span className="change-sheet-session-trigger-label">{triggerLabel}</span>
            <Glyph name="ChevronDown" size={12} className="change-sheet-session-trigger-chevron" />
          </button>
        </Tooltip>
        <Tooltip content="发送" placement="above" alignment="end" hasHoverIndication={false}>
          <ChatSendButton
            size="sm"
            className="change-sheet-send-btn companion-send-btn"
            data-testid="change-sheet-agent-send"
            data-agent-target={activeDispatchAgent.agentId}
            aria-label="发送"
            sendIcon={<Glyph name="ArrowUp" size={18} />}
            isDisabled={Boolean(delivery.inFlight)}
            onSend={() => {
              if (pendingLaunchConfig?.agent && canLaunchInline) {
                const cfg = pendingLaunchConfig;
                setPendingLaunchConfig(null);
                void handleLaunchAndDispatch({ agent: cfg.agent, model: cfg.model ?? null, effort: cfg.effort ?? null, groupId: currentGroupId, groupTitle: currentGroupTitle });
              } else {
                handleDispatchToAgent(activeDispatchAgent, 'initial');
              }
            }}
          />
        </Tooltip>
        <AgentPickerPopover
          open={pickerOpen}
          anchorRef={sessionTriggerRef}
          showSubmitButton={false}
          placement="above"
          alignment="start"
          matchAnchorWidth
          testId="change-sheet-agent-picker"
          focusNonce={pickerFocusNonce}
          view={pickerView}
          onViewChange={handlePickerViewChange}
          launchState={launchState}
          agents={dispatchAgents}
          selectedAgentId={activeDispatchAgent.agentId}
          selectedLaunchConfig={pendingLaunchConfig}
          currentGroupId={currentGroupId}
          currentGroupTitle={currentGroupTitle}
          storage={storage}
          confirmLabel="新建并发送"
          canCreate={canLaunchInline}
          onSelectionChange={handleLaunchSelectionChange}
          onSelectSession={(/** @type {any} */ agent) => {
            setPendingLaunchConfig(null);
            onSelectTargetAgent?.(agent);
            setPickerOpen(false);
          }}
          onConfirmLaunch={handleLaunchAndDispatch}
          onClose={() => setPickerOpen(false)}
        />
      </div>
    );
  }

  function renderFooterAction() {
    switch (summary.primaryAction) {
      case 'notify_agent':
        return renderAgentDispatchBar();
      case 'unconfirmed_batch':
        return <div className="change-sheet-footer-actions">
          {unconfirmedBatch && onRetryBatch && (
            <Button size="sm" variant="primary"
              label="重新确认"
              isLoading={delivery.inFlight} isDisabled={delivery.inFlight}
              onClick={() => onRetryBatch(unconfirmedBatch.batchId)} />
          )}
          {unconfirmedBatch && onSupersedeBatch && (
            <Button size="sm" variant="secondary"
              label="放弃重发"
              isLoading={delivery.inFlight} isDisabled={delivery.inFlight}
              onClick={() => setConfirmSupersede(unconfirmedBatch)} />
          )}
        </div>;
      case 'waiting_agent':
        return backlogOnly ? null : (
          <Button size="sm" variant="secondary" width="100%"
            label={delivery.message || `${delivery.agentLabel || 'Agent'} 修改中…`}
            isDisabled />
        );
      case 'refresh_verify':
        return backlogOnly ? null : (
          <Button size="sm" variant="primary" width="100%"
            label="刷新验收" icon={<Glyph name="RefreshCw" />}
            onClick={() => onRefreshCurrentPage?.()} />
        );
      case 'notify_rework':
        return renderAgentDispatchBar();
      default:
        return null;
    }
  }

  const footerActionNode = (hasVisibleBacklog || (!backlogOnly && summary.remaining > 0)) ? renderFooterAction() : null;
  const hasFooterContent = Boolean(
    isUnconfirmed
    || (!backlogOnly && !hasError && delivery?.message && summary.primaryAction !== 'waiting_agent')
    || footerActionNode,
  );

  const clearActionButton = canClear ? (
    <Tooltip content="清空内容" placement="below" alignment="center" hasHoverIndication={false}>
      <ToolButton label="清空内容" icon="Trash2" size={16} data-testid="change-sheet-clear-btn" onClick={() => setConfirmClear(true)} />
    </Tooltip>
  ) : null;
  const mergedHeader = (embedded && !clearActionButton) ? null : (
    <header ref={headerRef} data-design-panel-header="" data-picking={pickingTarget ? 'true' : undefined}
      className={embedded ? 'ui-panel-header change-sheet-header change-sheet-header--embedded' : 'ui-panel-header change-sheet-header'}>
      {!embedded && <div className="ui-panel-heading"><h2 className="ui-panel-title" data-testid="change-sheet-title">修改单</h2></div>}
      <div className="ui-panel-actions change-sheet-header-actions">
        {clearActionButton}
        {!embedded && onClose && <ToolButton label="关闭" icon="X" size={16} onClick={onClose} />}
      </div>
    </header>
  );

  return <>
    <PanelShell ref={panelRef} id="unified-change-sheet-popover"
      className={embedded ? 'change-sheet-popover change-sheet-popover--embedded' : 'change-sheet-popover'}
      bodyClassName="change-sheet-panel-body"
      data-embedded={embedded ? 'true' : undefined}
      data-viewport-edge={embedded || narrow ? undefined : 'right'}
      role="region" aria-label="修改单" data-testid="unified-change-sheet"
      header={mergedHeader}>
      <div ref={extraRef} className="change-sheet-extra">
        <Collapse open={Boolean(review?.inspectorMessage)}>
          {review?.inspectorMessage && (
            <div className="change-sheet-extra-inner">
              <Text role="status" type="caption" color="secondary">{review.inspectorMessage}</Text>
            </div>
          )}
        </Collapse>
      </div>

      <div className="change-sheet-scroll" onClick={event => {
        if (!state?.selectedItemId) return;
        const target = /** @type {HTMLElement | null} */ (event.target);
        if (target?.closest?.('.comment-entry-card, button, input, textarea, [role="menuitem"]')) return;
        onDeselectItem?.();
      }} onScroll={event => {
        const list = event.currentTarget;
        const scrolled = list.scrollTop > 0;
        list.toggleAttribute('data-list-scrolled', scrolled);
        panelRef.current?.toggleAttribute('data-panel-scrolled', scrolled);
      }}>
        <div ref={scrollInnerRef} className="change-sheet-scroll-inner">
          {detachedReplies.map((/** @type {any} */ [key, draft]) => <TextInput key={key} size="sm"
            label="原属性已失效，补评未保存" value={draft.text}
            onChange={(/** @type {any} */ text) => state.editStyleReply(draft, text)} />)}

          {targetMode === 'legacy_binding' && bindingSummary && bindingSummary.bound === false && hasVisibleBacklog && (
            <Card className="change-sheet-banner" role="status">
              <Text type="caption" className="change-sheet-status-warning">
                {bindingSummary.message || '尚未配置可用的 Agent 绑定，派单前请确认本地绑定设置'}
              </Text>
            </Card>
          )}

          {orphans.length > 0 && <VStack gap={0.5}>
            <Text size="sm" weight="semibold">孤立标注（{orphans.length}）</Text>
            {orphans.map((/** @type {any} */ note) => <Text key={note.id} size="sm">{note.sceneTitle || note.scene} · {note.text}</Text>)}
          </VStack>}

          <Collapse open={!pages.length && !orphans.length}>
            <Text size="sm" color="secondary" className="change-sheet-empty">
              当前项目暂无待改项。
            </Text>
          </Collapse>

          <div className="change-sheet-list">
            <MotionList items={pages} itemKey={(/** @type {any} */ page) => stylePageKey(page)} className="change-sheet-motion-item" renderItem={(/** @type {any} */ page) => {
              const decodedRoute = decodeDisplayRoute(page.route);
              return <VStack gap={0} className="change-sheet-scene-group">
                <div className="change-sheet-scene-header" data-testid="change-sheet-scene-header" data-scene-route={decodedRoute}>
                  <Tooltip content={page.sceneTitle}>
                    <Text type="caption" color="tertiary" maxLines={1} className="change-sheet-scene-title">
                      {page.sceneTitle}
                    </Text>
                  </Tooltip>
                </div>

                <MotionList items={page.elements} itemKey={(/** @type {any} */ element) => element.elementKey} className="change-sheet-motion-item" renderItem={(/** @type {any} */ element) => (
                  <div className="change-sheet-element-group">
                    <div className="change-sheet-items">
                      <MotionList
                        items={element.items}
                        itemKey={(/** @type {any} */ item) => (item.kind === 'style' ? styleReplyKey(item) : item.id)}
                        className="change-sheet-row-motion"
                        renderItem={(/** @type {any} */ item) => (
                          <ChangeItemRow
                            item={item}
                            elementLabel={element.elementText}
                            editStyleReply={state.editStyleReply}
                            styleReply={state.styleReplies?.get(styleReplyKey(item))}
                            review={review}
                            selected={state.selectedItemId === item.id}
                            authorProfile={authorProfile}
                            missingTarget={Boolean(missingTargetIds?.has?.(item.id))}
                            otherPage={Boolean(otherPageIds?.has?.(item.id))}
                            onLocate={onLocateItem}
                            onVerify={onVerifyItem}
                            onCompleteItem={onCompleteItem}
                            onMarkHandled={onMarkHandled}
                            onAddReply={onAddFollowUpReply}
                            onDeleteStyleItem={onDeleteStyleItem}
                            onDeleteCommentItem={onDeleteCommentItem}
                            onRecall={onRecallItems}
                          />
                        )}
                      />
                    </div>
                  </div>
                )} />
              </VStack>;
            }} />
          </div>
        </div>
      </div>

      <div ref={footerWrapRef} className="change-sheet-footer-wrap">
        <Collapse open={hasFooterContent}>
          <footer className="change-sheet-footer">
            {!hasError && isUnconfirmed && (
              <Text type="caption" role="status" className="change-sheet-status-warning">
                {unconfirmedBatch?.errorMessage || delivery?.message || '消息已发出但暂未收到确认回执，建议先重新确认；若放弃并重发，对方可能会收到两次通知。'}
              </Text>
            )}
            {!hasError && !isUnconfirmed && !backlogOnly && delivery?.message && summary.primaryAction !== 'waiting_agent' && (
              <Text type="caption" role="status" color="secondary">{delivery.message}</Text>
            )}
            {footerActionNode}
          </footer>
        </Collapse>
      </div>
    </PanelShell>

    {confirmClear && <PanelAlertDialog isOpen onOpenChange={setConfirmClear}
      title="清空未发送样式？" description="还原当前样式草稿，已交付记录和评论将保留。"
      actionLabel="确认清空" onAction={() => { setConfirmClear(false); void styles.clear(); }} />}

    {confirmSupersede && (
      <PanelAlertDialog isOpen
        onOpenChange={(/** @type {any} */ nextOpen) => { if (!nextOpen) setConfirmSupersede(null); }}
        title="确认放弃当前批次并重发？"
        description="上一批消息已发出但未收到确认回执。放弃后重发可能会让对方收到两次相同的修改通知。"
        actionLabel="确认放弃并重发"
        onAction={() => {
          const targetId = confirmSupersede.batchId;
          setConfirmSupersede(null);
          onSupersedeBatch?.(targetId);
        }} />
    )}
  </>;
}
