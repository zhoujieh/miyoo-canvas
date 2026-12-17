import React, { useMemo, useRef, useState } from 'react';
import { Glyph } from '../ui/icons';
import {
  Button,
  Card,
  Text,
  TextInput,
  Tooltip,
  VStack,
} from '../ui/controls';
import { PanelAlertDialog, PanelShell, ToolButton } from '../ui';
import { Collapse, MotionList, useAnimatedPanelHeight } from '../ui/motion';
import { AgentAvatarStack, AgentTargetIcon } from '../agents/agent-status-pill';
import { AgentSendPicker } from '../agents/agent-send-picker';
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
import { formatChangeSheetCopyText, resolveDispatchTargetAgent } from '../agents/agent-target.mjs';
import { ChangeItemRow } from './change-sheet-row';
import './unified-change-sheet.css';

export { ChangeSheetToolbarButton, ChangeSheetTriggerPill, selectRecentAgent } from './change-sheet-trigger';

function decodeDisplayRoute(route) {
  if (!route) return '/';
  try {
    return decodeURIComponent(route);
  } catch {
    return route;
  }
}

async function copyText(text) {
  try {
    await navigator.clipboard?.writeText(text);
  } catch {
    const textarea = document.createElement('textarea');
    textarea.value = text;
    textarea.setAttribute('readonly', '');
    textarea.style.position = 'fixed';
    textarea.style.opacity = '0';
    document.body.appendChild(textarea);
    textarea.select();
    document.execCommand?.('copy');
    textarea.remove();
  }
}

/**
 * 独立按需修改单浮层（约 340px 宽）：
 * 默认仅展示未发送给 Agent 的评论/样式修改，以及直发失败/超时回退留存条目。
 */
export function UnifiedChangeSheet({
  state,
  styles,
  review,
  narrow,
  authorProfile,
  projectName = '',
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
  const [confirmSupersede, setConfirmSupersede] = useState(null);
  const [copiedInstructions, setCopiedInstructions] = useState(false);
  const [confirmClear, setConfirmClear] = useState(false);
  const [createPopoverOpen, setCreatePopoverOpen] = useState(false);
  const [createPopoverView, setCreatePopoverView] = useState('create');
  const [createFocusNonce, setCreateFocusNonce] = useState(0);

  const summary = useMemo(() => deriveSheetSummary(state), [state]);
  const panelRef = useRef(null);
  const headerRef = useRef(null);
  const extraRef = useRef(null);
  const scrollInnerRef = useRef(null);
  const footerWrapRef = useRef(null);
  useAnimatedPanelHeight(panelRef, [headerRef, extraRef, scrollInnerRef, footerWrapRef]);

  const visibleItems = useMemo(() => {
    if (backlogOnly) return selectChangeSheetBacklogItems(state);
    return (state?.items ?? []).filter(item => {
      if (item.removedFromSource) return false;
      return !(Boolean(item.legacyResolved) || item.status === CHANGE_STATUS.VERIFIED);
    });
  }, [state, backlogOnly]);

  const pages = useMemo(() => groupChangeItems(visibleItems), [visibleItems]);
  const detachedReplies = [...(state.styleReplies ?? [])].filter(([key]) =>
    !state.items.some(item => styleReplyKey(item) === key && canReplyToItem(item)));
  const orphans = (review?.stored ?? []).filter(note => note.status === 'orphaned' &&
    !state.items.some(item => item.annotationId === note.id));
  const localStyles = visibleItems.filter(item => item.kind === 'style' && styles?.drafts.has(item.sceneId));
  const canClear = localStyles.length > 0 && localStyles.every(item =>
    item.status === 'pending' && !item.deliveredRevision && !item.activeBatchId);

  const { delivery, bindingSummary } = state;
  const dispatchTargetAgent = useMemo(() => (targetMode === 'copy' ? null : resolveDispatchTargetAgent({
    agents,
    items: visibleItems,
    bindingSummary,
    boardOwners: state?.boardOwners,
    selectedAgentId: selectedTargetAgentId,
  })), [targetMode, agents, visibleItems, bindingSummary, state?.boardOwners, selectedTargetAgentId]);
  const targetIcon = dispatchTargetAgent ? <AgentTargetIcon agent={dispatchTargetAgent} size={14} /> : undefined;
  const hasError = delivery?.phase === DELIVERY_PHASE.ERROR && delivery?.message;
  const unconfirmedBatch = summary.unconfirmedBatch;
  const isUnconfirmed = delivery?.phase === DELIVERY_PHASE.UNCONFIRMED || Boolean(unconfirmedBatch);
  const canLaunchInline = Boolean(launchState?.available);
  const hasVisibleBacklog = visibleItems.length > 0;

  async function handleCopyInstructions() {
    const text = formatChangeSheetCopyText({
      projectName,
      projectId: state?.projectId ?? '',
      items: visibleItems,
    });
    await copyText(text);
    setCopiedInstructions(true);
    setTimeout(() => setCopiedInstructions(false), 2000);
  }

  async function handleLaunchAndDispatch(launchConfig) {
    if (!launchState?.launchSession) return { ok: false, message: '当前环境不支持新建会话' };
    const result = await launchState.launchSession({
      ...launchConfig,
      itemIds: visibleItems.map(item => item.id),
      dispatchChanges: true,
    });
    if (result?.ok) {
      setCreatePopoverOpen(false);
      onLaunched?.(result);
    }
    return result;
  }

  function renderCreateOrSendButton(label, phase) {
    if (targetMode === 'copy') {
      if (canLaunchInline) {
        return (
          <AgentSendPicker
            agents={agents}
            targetAgent={dispatchTargetAgent}
            canSend={hasVisibleBacklog}
            placement="above"
            alignment="end"
            open={createPopoverOpen}
            onOpenChange={setCreatePopoverOpen}
            view={createPopoverView}
            onViewChange={setCreatePopoverView}
            focusNonce={createFocusNonce}
            preventAnchorCloseOnClick
            launchState={launchState}
            currentGroupId={currentGroupId}
            currentGroupTitle={currentGroupTitle}
            storage={storage}
            confirmLabel="新建并发送"
            onSelectAgent={agent => onSelectTargetAgent?.(agent)}
            onSendToAgent={agent => {
              setCreatePopoverOpen(false);
              onSelectTargetAgent?.(agent);
              onNotifyAgent?.(phase, agent.agentId);
            }}
            onConfirmLaunch={handleLaunchAndDispatch}
          >
            <Button
              size="sm"
              variant="primary"
              data-testid="sheet-create-session-send"
              icon={<Glyph name="Plus" />}
              label="新建会话并发送"
              onClick={() => {
                setCreatePopoverView('create');
                setCreateFocusNonce(n => n + 1);
                setCreatePopoverOpen(true);
              }}
            />
          </AgentSendPicker>
        );
      }
      return (
        <>
          {onCreateSession && (
            <Button
              size="sm"
              variant="primary"
              data-testid="sheet-create-session-send"
              icon={<Glyph name="Plus" />}
              label="新建会话并发送"
              onClick={() => onCreateSession()}
            />
          )}
          <Button
            size="sm"
            variant={onCreateSession ? 'secondary' : 'primary'}
            data-testid="copy-change-instructions"
            icon={<Glyph name={copiedInstructions ? 'Check' : 'Copy'} />}
            label={copiedInstructions ? '已复制' : '复制给Agent'}
            onClick={handleCopyInstructions}
          />
        </>
      );
    }

    const needsPickOrCreate = targetMode === 'pick' && !selectedTargetAgentId && (canLaunchInline || agents.some(a => a?.canWake));
    const sendButton = (
      <Button
        size="sm"
        variant="primary"
        label={label}
        icon={targetIcon}
        data-target-agent-id={dispatchTargetAgent?.agentId || undefined}
        data-target-agent-brand={dispatchTargetAgent ? (dispatchTargetAgent.brand || 'fallback') : undefined}
        isLoading={delivery.inFlight}
        isDisabled={delivery.inFlight}
        onClick={() => {
          if (needsPickOrCreate) {
            setCreatePopoverView(canLaunchInline ? 'create' : 'sessions');
            setCreateFocusNonce(n => n + 1);
            setCreatePopoverOpen(true);
            return;
          }
          onNotifyAgent?.(phase, selectedTargetAgentId);
        }}
      />
    );

    if (!canLaunchInline && !agents.some(a => a?.canWake)) return sendButton;
    return (
      <AgentSendPicker
        agents={agents}
        targetAgent={dispatchTargetAgent}
        canSend={hasVisibleBacklog && !delivery.inFlight}
        placement="above"
        alignment="end"
        open={createPopoverOpen}
        onOpenChange={setCreatePopoverOpen}
        view={createPopoverView}
        onViewChange={setCreatePopoverView}
        focusNonce={createFocusNonce}
        preventAnchorCloseOnClick={needsPickOrCreate}
        launchState={launchState}
        currentGroupId={currentGroupId}
        currentGroupTitle={currentGroupTitle}
        storage={storage}
        confirmLabel="新建并发送"
        onSelectAgent={agent => onSelectTargetAgent?.(agent)}
        onSendToAgent={agent => {
          setCreatePopoverOpen(false);
          onSelectTargetAgent?.(agent);
          onNotifyAgent?.(phase, agent.agentId);
        }}
        onConfirmLaunch={handleLaunchAndDispatch}
      >
        {sendButton}
      </AgentSendPicker>
    );
  }

  function renderFooterAction() {
    switch (summary.primaryAction) {
      case 'notify_agent':
        return <div className="change-sheet-footer-actions">
          {renderCreateOrSendButton(hasError ? '重试通知' : '通知修改', 'initial')}
          {!backlogOnly && summary.done > 0 && onRefreshCurrentPage && (
            <Button size="sm" variant="secondary"
              label="刷新验收" icon={<Glyph name="RefreshCw" />}
              onClick={() => onRefreshCurrentPage()} />
          )}
        </div>;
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
        return <div className="change-sheet-footer-actions">
          {renderCreateOrSendButton('通知返修', 'rework')}
          {!backlogOnly && summary.done > 0 && onRefreshCurrentPage && (
            <Button size="sm" variant="secondary"
              label="刷新验收" icon={<Glyph name="RefreshCw" />}
              onClick={() => onRefreshCurrentPage()} />
          )}
        </div>;
      default:
        return null;
    }
  }

  const footerActionNode = (hasVisibleBacklog || (!backlogOnly && summary.remaining > 0)) ? renderFooterAction() : null;
  const hasFooterContent = Boolean(
    hasError
    || isUnconfirmed
    || (!backlogOnly && delivery?.message && summary.primaryAction !== 'waiting_agent')
    || canClear
    || footerActionNode,
  );

  const mergedHeader = (
    <header
      ref={headerRef}
      className="ui-panel-header change-sheet-header"
      data-design-panel-header=""
      data-picking={pickingTarget ? 'true' : undefined}>
      <div className="ui-panel-heading">
        <h2 className="ui-panel-title" data-testid="change-sheet-title">修改单</h2>
      </div>
      <div className="ui-panel-actions change-sheet-header-actions">
        {agents.length > 0 && (
          <div className="change-sheet-agent-slot">
            <AgentAvatarStack
              agents={agents}
              maxVisible={4}
              interactive
              selectedAgentId={selectedTargetAgentId}
              onSelectAgent={agent => onSelectTargetAgent?.(agent)}
            />
          </div>
        )}
        {onClose && <ToolButton label="关闭" icon="X" size={16} onClick={onClose} />}
      </div>
    </header>
  );

  return <>
    <PanelShell ref={panelRef} id="unified-change-sheet-popover" className="change-sheet-popover"
      bodyClassName="change-sheet-panel-body"
      data-viewport-edge={narrow ? undefined : 'right'}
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
        const target = event.target;
        if (target?.closest?.('.comment-entry-card, button, input, textarea, [role="menuitem"]')) return;
        onDeselectItem?.();
      }} onScroll={event => {
        const list = event.currentTarget;
        const scrolled = list.scrollTop > 0;
        list.toggleAttribute('data-list-scrolled', scrolled);
        panelRef.current?.toggleAttribute('data-panel-scrolled', scrolled);
      }}>
        <div ref={scrollInnerRef} className="change-sheet-scroll-inner">
          {detachedReplies.map(([key, draft]) => <TextInput key={key} size="sm"
            label="原属性已失效，补评未保存" value={draft.text}
            onChange={text => state.editStyleReply(draft, text)} />)}

          {targetMode === 'legacy_binding' && bindingSummary && bindingSummary.bound === false && hasVisibleBacklog && (
            <Card className="change-sheet-banner" role="status">
              <Text type="caption" className="change-sheet-status-warning">
                {bindingSummary.message || '尚未配置可用的 Agent 绑定，派单前请确认本地绑定设置'}
              </Text>
            </Card>
          )}

          {orphans.length > 0 && <VStack gap={0.5}>
            <Text size="sm" weight="semibold">孤立标注（{orphans.length}）</Text>
            {orphans.map(note => <Text key={note.id} size="sm">{note.sceneTitle || note.scene} · {note.text}</Text>)}
          </VStack>}

          <Collapse open={!pages.length && !orphans.length}>
            <Text size="sm" color="secondary" className="change-sheet-empty">
              当前项目暂无待改项。
            </Text>
          </Collapse>

          <div className="change-sheet-list">
            <MotionList items={pages} itemKey={page => stylePageKey(page)} className="change-sheet-motion-item" renderItem={page => {
              const decodedRoute = decodeDisplayRoute(page.route);
              return <VStack gap={0} className="change-sheet-scene-group">
                <div className="change-sheet-scene-header" data-testid="change-sheet-scene-header" data-scene-route={decodedRoute}>
                  <Tooltip content={page.sceneTitle}>
                    <Text type="caption" color="tertiary" maxLines={1} className="change-sheet-scene-title">
                      {page.sceneTitle}
                    </Text>
                  </Tooltip>
                </div>

                <MotionList items={page.elements} itemKey={element => element.elementKey} className="change-sheet-motion-item" renderItem={element => (
                  <div className="change-sheet-element-group">
                    <div className="change-sheet-items">
                      <MotionList
                        items={element.items}
                        itemKey={item => (item.kind === 'style' ? styleReplyKey(item) : item.id)}
                        className="change-sheet-row-motion"
                        renderItem={item => (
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
            {hasError && (
              <Text type="caption" role="status" className="change-sheet-status-error">{delivery.message}</Text>
            )}
            {!hasError && isUnconfirmed && (
              <Text type="caption" role="status" className="change-sheet-status-warning">
                {unconfirmedBatch?.errorMessage || delivery?.message || '消息已发出但暂未收到确认回执，建议先重新确认；若放弃并重发，对方可能会收到两次通知。'}
              </Text>
            )}
            {!hasError && !isUnconfirmed && !backlogOnly && delivery?.message && summary.primaryAction !== 'waiting_agent' && (
              <Text type="caption" role="status" color="secondary">{delivery.message}</Text>
            )}
            {canClear && <Button size="sm" label="清空未发送样式" variant="ghost"
              onClick={() => setConfirmClear(true)} />}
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
        onOpenChange={nextOpen => { if (!nextOpen) setConfirmSupersede(null); }}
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
