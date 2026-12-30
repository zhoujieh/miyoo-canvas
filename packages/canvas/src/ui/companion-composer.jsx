// @ts-check
import React, { useId, useState } from 'react';
import { Token } from './controls';
import { motion } from './motion';

/** @public */
export {
  COMPANION_PANEL_RADIUS,
  PIN_EXPAND_SPRING,
  PIN_RETRACT_TRANSITION,
  PIN_STAGE_MORPH_SPRING,
  PinMorphSurface,
  readUiFontScale,
  renderPinMorphSurface,
  resolveCompanionSurfaceRadius,
  useMeasuredMorphHeight,
  useUiFontScale,
} from './companion-composer-motion';

/** @public */
export {
  CAPSULE_COLLAPSE_HYSTERESIS_PX,
  CAPSULE_COLLAPSE_HYSTERESIS_RATIO,
  CAPSULE_MAX_HEIGHT,
  CAPSULE_SINGLE_LINE_HEIGHT,
  estimateCapsuleTextWidthPx,
  estimateComposerTextWidthPx,
  measureCapsuleTextareaHeight,
  measureComposerTextareaHeight,
  measureTextareaTextWidthPx,
  resolveCapsuleMultilineState,
  resolveComposerMultilineState,
  resolveEffectiveSingleLineHeight,
  shouldInitialComposerMultiline,
  useComposerMultiline,
} from './companion-composer-multiline';

/**
 * 全站统一双态 Composer 栅格原语：
 * - 单行态（`data-layout="single"`）：`[ 左侧触发/加号 ] [ 单行输入框 ] [ 右侧操作组 ]` 水平一行垂直居中；
 * - 多行态（`data-layout="multiline"`）：第一行输入框占满整行宽度，第二行操作栏独占一行（左 `+` 严格落左下角，右语音+发送严格落右下角）。
 */
export function renderCompanionComposerBody(/** @type {any} */ {
  className = '',
  testId,
  leadingTestId,
  fieldTestId,
  actionsTestId,
  multiline = false,
  layoutMode,
  layoutSpring,
  isMorphEntry = false,
  morphRevealTransition,
  leading = null,
  actions = null,
  children,
}) {
  return (
    <div
      className={['companion-composer-grid', className].filter(Boolean).join(' ')}
      data-testid={testId}
      data-layout={multiline ? 'multiline' : 'single'}
      data-multiline={multiline ? 'true' : undefined}
    >
      {leading ? (
        <motion.div
          layout={layoutMode}
          transition={layoutSpring}
          className="companion-capsule-leading"
          data-testid={leadingTestId}
        >
          {leading}
        </motion.div>
      ) : null}

      <motion.div
        className="companion-capsule-field"
        data-testid={fieldTestId}
        initial={isMorphEntry ? { opacity: 0, x: -4 } : false}
        animate={{ opacity: 1, x: 0 }}
        transition={isMorphEntry ? morphRevealTransition : { duration: 0 }}
      >
        {children}
      </motion.div>

      {actions ? (
        <motion.div
          layout={layoutMode}
          initial={isMorphEntry ? { opacity: 0, x: 4 } : false}
          animate={{ opacity: 1, x: 0 }}
          transition={isMorphEntry ? { ...layoutSpring, opacity: morphRevealTransition, x: morphRevealTransition } : layoutSpring}
          className="companion-capsule-actions"
          data-testid={actionsTestId}
        >
          {actions}
        </motion.div>
      ) : null}
    </div>
  );
}

/**
 * 随行 AI 胶囊与完整会话卡共用的上下文抽屉（原生简洁语义折叠结构 + @astryxdesign/core `Token`）。
 * 统一承载待发送样式改动明细/一键撤销与已选 Skill / MCP 标签，默认收起，避免 `ChatComposerDrawer`
 * 内置 StyleX 间距与粗大顶部横条破坏紧凑输入体验。
 */
export function CompanionContextDrawer(/** @type {any} */ {
  testId = 'companion-context-drawer',
  className = 'csc-composer-drawer',
  styleDiffs = [],
  styleSummary = null,
  selectedSkills = [],
  selectedMcps = [],
  expandContext = null,
  disabled = false,
  isCollapsed: controlledCollapsed,
  defaultIsCollapsed = true,
  onCollapsedChange = null,
  onUndoPendingStyles = null,
  onRemoveSkill = null,
  onRemoveMcp = null,
  activeChipsTestId = 'companion-active-chips',
}) {
  const [internalCollapsed, setInternalCollapsed] = useState(defaultIsCollapsed);
  const contentId = useId();
  const isControlled = controlledCollapsed !== undefined;
  const isCollapsed = isControlled ? controlledCollapsed : internalCollapsed;

  const normalizedStyleDiffs = Array.isArray(styleDiffs) ? styleDiffs.filter(Boolean) : [];
  const hasStyleDiffs = normalizedStyleDiffs.length > 0;
  const hasStyleSummaryOnly = !hasStyleDiffs && Boolean(styleSummary);
  const hasStyleContext = hasStyleDiffs || hasStyleSummaryOnly;
  const hasSelectedCaps = selectedSkills.length > 0 || selectedMcps.length > 0;
  const hasExpandContext = Boolean(expandContext?.label);
  const contextItemCount = (hasExpandContext ? 1 : 0) + (hasStyleDiffs ? normalizedStyleDiffs.length : (hasStyleSummaryOnly ? 1 : 0)) + selectedSkills.length + selectedMcps.length;
  if (contextItemCount === 0) return null;

  const categories = [
    hasExpandContext ? '项展开来源' : null,
    hasStyleContext ? '项样式改动' : null,
    hasSelectedCaps ? '项已选能力' : null,
  ].filter(Boolean);
  const drawerLabel = categories.length === 1 ? categories[0] : '项上下文';

  const toggle = () => {
    const next = !isCollapsed;
    if (!isControlled) setInternalCollapsed(next);
    onCollapsedChange?.(next);
  };

  const handleToggleKeyDown = (/** @type {any} */ event) => {
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      toggle();
    }
  };

  const rootClassName = ['companion-context-drawer', className].filter(Boolean).join(' ');

  return (
    <div
      className={rootClassName}
      data-testid={testId}
      data-collapsed={isCollapsed ? 'true' : undefined}
    >
      <button
        type="button"
        className="companion-context-drawer-toggle"
        aria-expanded={!isCollapsed}
        aria-controls={contentId}
        aria-label={isCollapsed ? `展开 ${contextItemCount} ${drawerLabel}` : `收起 ${contextItemCount} ${drawerLabel}`}
        onClick={toggle}
        onKeyDown={handleToggleKeyDown}
      >
        <span className="companion-context-drawer-summary" aria-hidden="true">
          <span className="companion-context-drawer-count">{contextItemCount}</span>
          <span className="companion-context-drawer-label">{drawerLabel}</span>
        </span>
        <span className="companion-context-drawer-handle" aria-hidden="true" />
      </button>

      <div
        id={contentId}
        className="companion-context-drawer-grid"
        inert={isCollapsed ? true : undefined}
      >
        <div className="companion-context-drawer-content">
          {hasExpandContext && (
            <span className="csc-drawer-group" data-testid="companion-expand-context-group">
              <Token size="sm" label={expandContext.label} data-testid="companion-expand-context" isDisabled={disabled} onRemove={expandContext.onCancel} />
            </span>
          )}
          {hasStyleDiffs && (
            <span className="csc-drawer-group" data-testid="companion-style-diffs">
              {normalizedStyleDiffs.map((diff, idx) => {
                const diffLabel = diff.before
                  ? `${diff.label}: ${diff.before} → ${diff.after}`
                  : `${diff.label}: ${diff.after}`;
                const singleRemovable = normalizedStyleDiffs.length === 1 && Boolean(onUndoPendingStyles);
                return (
                  <Token
                    key={`${diff.label}-${idx}`}
                    size="sm"
                    label={diffLabel}
                    data-testid={singleRemovable ? 'companion-style-undo' : 'companion-style-diff-item'}
                    isDisabled={disabled}
                    onRemove={singleRemovable ? () => { void onUndoPendingStyles(); } : undefined}
                  />
                );
              })}
              {normalizedStyleDiffs.length > 1 && onUndoPendingStyles && (
                <Token
                  size="sm"
                  label="撤销"
                  data-testid="companion-style-undo"
                  isDisabled={disabled}
                  onClick={() => { void onUndoPendingStyles(); }}
                />
              )}
            </span>
          )}
          {hasStyleSummaryOnly && (
            <Token
              size="sm"
              label={styleSummary}
              data-testid={onUndoPendingStyles ? 'companion-style-undo' : undefined}
              isDisabled={disabled}
              onRemove={onUndoPendingStyles ? () => { void onUndoPendingStyles(); } : undefined}
            />
          )}
          {hasSelectedCaps && (
            <span className="csc-drawer-group" data-testid={activeChipsTestId}>
              {selectedSkills.map((/** @type {any} */ id) => (
                <Token
                  key={`skill:${id}`}
                  size="sm"
                  label={`/${id}`}
                  onRemove={onRemoveSkill ? () => onRemoveSkill(id) : undefined}
                />
              ))}
              {selectedMcps.map((/** @type {any} */ id) => (
                <Token
                  key={`mcp:${id}`}
                  size="sm"
                  label={`MCP: ${id}`}
                  onRemove={onRemoveMcp ? () => onRemoveMcp(id) : undefined}
                />
              ))}
            </span>
          )}
        </div>
      </div>
    </div>
  );
}
