import React, { useRef, useState } from 'react';
import { Card, DropdownMenu, IconButton, Text } from '../ui/controls';
import { Glyph } from '../ui/icons';
import { useSurfaceShapeMotion } from '../ui/motion';
import { AgentTargetIcon } from '../agents/agent-status-pill';
import { AgentSendPicker } from '../agents/agent-send-picker';
import { AnnotationInput, handleCommentTextareaKeyDown } from './annotation-input';
import { ReviewAvatar } from './review-author-popover';

/**
 * 统一评论 / 修改单条目卡片骨架：
 * - 顶行：[28px 头像] + [名称 + 时间] + 右上角单一 `...` 更多操作菜单（列表内仅 hover/focus/展开时显现）；
 * - 正文：统一左侧缩进对齐头像右侧，不展示多余常驻状态标签或底部常驻按钮；
 * - 底部插槽：用于原地展开共享评论输入框或回复列表。
 */
export function CommentEntryCard({
  asCard = true,
  className = '',
  avatar,
  avatarSize = 28,
  authorName = '我',
  timeText = '',
  timeTitle,
  menuItems = [],
  menuTestId,
  menuDisabled = false,
  headerExtra = null,
  pinnedActions = null,
  hoverActions = false,
  onBodyClick,
  selected = false,
  body,
  footer = null,
  ...rest
}) {
  const [actionsOpen, setActionsOpen] = useState(false);
  const hasMenu = menuItems.length > 0;
  const Wrapper = asCard ? Card : 'div';
  const classes = ['comment-entry-card', className].filter(Boolean).join(' ');

  return (
    <Wrapper
      className={classes}
      data-hover-actions={hoverActions ? 'true' : undefined}
      data-has-hover-actions={hoverActions && hasMenu ? 'true' : undefined}
      data-actions-open={actionsOpen ? 'true' : undefined}
      {...rest}>
      <div className="comment-entry-header">
        <div className="comment-entry-author">
          <ReviewAvatar
            name={avatar?.name || authorName}
            avatar={avatar?.avatar}
            src={avatar?.src}
            size={avatarSize}
            className="comment-entry-avatar"
          />
          <div className="comment-entry-meta">
            <Text size="sm" weight="semibold" maxLines={1}>{authorName}</Text>
            {timeText && (
              <Text type="caption" color="tertiary" title={timeTitle}>{timeText}</Text>
            )}
          </div>
        </div>
        {(hasMenu || headerExtra || pinnedActions) && (
          <div className="comment-entry-header-actions">
            {(hasMenu || headerExtra) && (
              <div className={hoverActions ? 'comment-entry-actions comment-entry-actions--hover' : 'comment-entry-actions'}>
                {hasMenu && (
                  <DropdownMenu
                    placement="below"
                    alignment="end"
                    presentation="popover"
                    onOpenChange={setActionsOpen}
                    renderTrigger={trigger => (
                      <IconButton
                        {...trigger}
                        size="sm"
                        variant="ghost"
                        label="更多操作"
                        tooltip="更多操作"
                        isDisabled={menuDisabled}
                        data-change-item-more={menuTestId || undefined}
                        icon={<Glyph name="Ellipsis" size={14} />}
                      />
                    )}
                    items={menuItems}
                  />
                )}
                {headerExtra}
              </div>
            )}
            {pinnedActions && (
              <div className="comment-entry-actions comment-entry-actions--pinned">
                {pinnedActions}
              </div>
            )}
          </div>
        )}
      </div>

      {onBodyClick ? (
        <button
          type="button"
          className="ui-list-row comment-entry-body-button"
          onClick={onBodyClick}
          aria-current={selected || undefined}>
          <div className="comment-entry-body">{body}</div>
        </button>
      ) : (
        <div className="comment-entry-body">{body}</div>
      )}

      {footer}
    </Wrapper>
  );
}

/**
 * 统一评论 / 回复 / 补评圆角输入条（22px 全圆角浅灰底、多行自适应、IME 防误发）：
 * - 提供 onDirectSubmit 时默认直发优先：Enter / 主按钮（带 Agent 图标）保存并直发给 Agent，⌘/Ctrl+Enter / 次按钮仅保存；
 * - 未提供 onDirectSubmit 时：Enter / 主按钮提交保存。
 */
export function CommentComposerBar({
  value = '',
  onChange,
  placeholder,
  label = '评论内容',
  hasAutoFocus = false,
  pending = false,
  disabled = false,
  canSubmit: canSubmitOverride,
  leading = null,
  trailing = null,
  onSubmit,
  onDirectSubmit,
  onDismiss,
  onPaste,
  agents = [],
  targetAgent = null,
  needsAgentPick = false,
  onSelectTargetAgent = null,
  hasWakeableAgent = true,
  canCreateSession = false,
  launchContext = null,
  saveLabel = '仅保存评论',
  saveTooltip = '仅保存评论（⌘/Ctrl+Enter）',
  directLabel = '交给 Agent',
  className = '',
  formRef,
  testId,
  error = '',
  onMultilineChange = null,
  animateShape = true,
}) {
  const internalFormRef = useRef(null);
  const setMergedFormRef = node => {
    internalFormRef.current = node;
    if (typeof formRef === 'function') formRef(node);
    else if (formRef && typeof formRef === 'object') formRef.current = node;
  };
  const [pickerOpen, setPickerOpen] = useState(false);
  const [pickerView, setPickerView] = useState('create');
  const [pickerFocusNonce, setPickerFocusNonce] = useState(0);
  const [wrappedMultiline, setWrappedMultiline] = useState(false);
  const rawValue = String(value ?? '');
  const trimmed = rawValue.trim();
  const hasNewline = rawValue.includes('\n');
  const isMultiline = rawValue.length > 0 && (hasNewline || wrappedMultiline);
  useSurfaceShapeMotion(internalFormRef, { isMultiline, enabled: animateShape });
  const busy = pending || disabled;
  const canSubmit = canSubmitOverride !== undefined
    ? Boolean(canSubmitOverride) && !busy
    : Boolean(trimmed) && trimmed.length <= 2000 && !busy;
  const resolvedPlaceholder = placeholder ?? '添加评论…';

  function handleMultilineChange(next) {
    setWrappedMultiline(prev => (prev === next ? prev : next));
    onMultilineChange?.(next);
  }

  function focusTextarea() {
    const focus = () => internalFormRef.current?.querySelector('textarea')?.focus({ preventScroll: true });
    focus();
    if (typeof requestAnimationFrame === 'function') requestAnimationFrame(focus);
  }

  function handleSave(event) {
    event?.preventDefault?.();
    if (!canSubmit) return;
    onSubmit?.(trimmed);
  }

  const hasWakeable = agents.some(agent => agent?.canWake);
  const canLaunchInline = Boolean(launchContext?.launchState?.available);
  const hasPicker = hasWakeable || canLaunchInline;

  function handleDirect(event) {
    event?.preventDefault?.();
    if (!canSubmit || !onDirectSubmit) return;
    if (needsAgentPick && hasPicker) {
      setPickerView(canLaunchInline ? 'create' : 'sessions');
      setPickerFocusNonce(n => n + 1);
      setPickerOpen(true);
      return;
    }
    onDirectSubmit(trimmed);
  }

  const directTooltip = targetAgent
    ? `交给 ${targetAgent.displayName || targetAgent.brandLabel}（Enter）`
    : (hasWakeableAgent
      ? '交给 Agent（Enter）'
      : (canCreateSession ? '新建 Agent 会话并发送（Enter）' : '暂未连接 Agent，先存到修改单'));

  return (
    <form
      ref={setMergedFormRef}
      className={['comment-composer-bar', className].filter(Boolean).join(' ')}
      data-testid={testId || undefined}
      data-multiline={isMultiline ? 'true' : undefined}
      onSubmit={onDirectSubmit ? handleDirect : handleSave}
      onClick={event => event.stopPropagation()}
      onKeyDown={event => handleCommentTextareaKeyDown(event, {
        canSubmit,
        onSubmit: handleSave,
        onDirectSubmit: onDirectSubmit ? handleDirect : undefined,
        canDirectSubmit: canSubmit && Boolean(onDirectSubmit),
        onDismiss,
      })}>
      {leading}
      <div className="canvas-inline-composer-field">
        <AnnotationInput
          label={label}
          placeholder={resolvedPlaceholder}
          value={value}
          multiline={isMultiline}
          hasAutoFocus={hasAutoFocus}
          isReadOnly={busy}
          onChange={next => onChange?.(next)}
          onMultilineChange={handleMultilineChange}
          onPaste={onPaste}
        />
      </div>
      <div className="canvas-inline-composer-footer">
        {trailing}
        <div className="canvas-inline-composer-actions">
          {onDirectSubmit ? (
            <>
              <IconButton
                size="sm"
                variant="secondary"
                type="button"
                label={saveLabel}
                tooltip={saveTooltip}
                data-testid="comment-save-only"
                icon={<Glyph name="MessageSquarePlus" />}
                isDisabled={!canSubmit}
                onClick={handleSave}
              />
              <AgentSendPicker
                agents={agents}
                targetAgent={targetAgent}
                canSend={canSubmit}
                placement="above"
                alignment="end"
                open={pickerOpen}
                onOpenChange={setPickerOpen}
                view={pickerView}
                onViewChange={setPickerView}
                focusNonce={pickerFocusNonce}
                preventAnchorCloseOnClick={needsAgentPick && hasPicker}
                trapOutsideClick
                launchState={launchContext?.launchState ?? null}
                currentGroupId={launchContext?.currentGroupId ?? null}
                currentGroupTitle={launchContext?.currentGroupTitle ?? null}
                storage={launchContext?.storage ?? null}
                confirmLabel="新建并发送"
                onEscapeClose={focusTextarea}
                onOutsideClose={focusTextarea}
                onSelectAgent={onSelectTargetAgent}
                onConfirmLaunch={canLaunchInline ? (launchConfig => onDirectSubmit(trimmed, { launchConfig })) : null}
                onCreateSession={canCreateSession ? () => {
                  setPickerOpen(false);
                  onDirectSubmit(trimmed, { createNewSession: true });
                } : null}
                onSendToAgent={agent => {
                  setPickerOpen(false);
                  onSelectTargetAgent?.(agent);
                  onDirectSubmit(trimmed, { targetAgentId: agent.agentId });
                }}>
                <IconButton
                  size="sm"
                  variant="primary"
                  type="submit"
                  label={directLabel}
                  tooltip={hasWakeable || pickerOpen ? undefined : directTooltip}
                  data-testid="comment-direct-dispatch"
                  data-target-agent-id={targetAgent?.agentId || undefined}
                  data-target-agent-brand={targetAgent ? (targetAgent.brand || 'fallback') : undefined}
                  icon={<AgentTargetIcon agent={targetAgent} size={14} fallback={<Glyph name="ArrowUp" />} />}
                  isLoading={pending}
                  isDisabled={!canSubmit}
                />
              </AgentSendPicker>
            </>
          ) : (
            <IconButton
              size="sm"
              variant="primary"
              type="submit"
              label={saveLabel}
              tooltip={`${saveLabel}（Enter）`}
              data-testid="comment-save-only"
              icon={<Glyph name="ArrowUp" />}
              isLoading={pending}
              isDisabled={!canSubmit}
            />
          )}
        </div>
      </div>
      {error && <Text type="caption" role="status" className="review-author-error">{error}</Text>}
    </form>
  );
}
