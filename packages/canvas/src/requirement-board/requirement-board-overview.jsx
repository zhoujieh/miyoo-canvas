// @ts-check
import React, { useState } from 'react';
import { IconButton as RawIconButton, StatusDot as RawStatusDot, Tooltip } from '../ui/controls';
import { Markdown as RawMarkdown } from '../ui/rich-controls';
import { Glyph as RawGlyph } from '../ui/icons';
import { AnimatePresence, MOTION_DURATION, MOTION_EASE, motion, useReducedMotion } from '../ui/motion';
import { SCOPE_STATUS_LABELS, toDotVariant } from './requirement-board-model.mjs';

const IconButton = /** @type {import('react').ComponentType<any>} */ (RawIconButton);
const StatusDot = /** @type {import('react').ComponentType<any>} */ (RawStatusDot);
const Markdown = /** @type {import('react').ComponentType<any>} */ (RawMarkdown);
const Glyph = /** @type {import('react').ComponentType<any>} */ (RawGlyph);

/** @param {{ level?: number, id?: string, children?: any }} props */
function MarkdownHeading({ level, id, children }) {
  const safeLevel = Math.min(6, Math.max(1, Number(level) || 2));
  const Tag = /** @type {any} */ (`h${safeLevel}`);
  return (
    <Tag id={id} className="req-board-md-heading" data-level={safeLevel}>
      {children}
    </Tag>
  );
}

/** @param {{ children?: any }} props */
function MarkdownParagraph({ children }) {
  return <p className="req-board-md-p">{children}</p>;
}

/** @param {{ children?: any }} props */
function MarkdownBlockquote({ children }) {
  return <blockquote className="req-board-md-quote">{children}</blockquote>;
}

/** @param {{ children?: any }} props */
function MarkdownInlineCode({ children }) {
  return <code className="req-board-md-inline-code">{children}</code>;
}

const MARKDOWN_COMPONENTS = Object.freeze({
  heading: MarkdownHeading,
  paragraph: MarkdownParagraph,
  blockquote: MarkdownBlockquote,
  inlineCode: MarkdownInlineCode,
});

/** @param {{ open: boolean, testId: string, children: any }} props */
function CollapseReveal({ open, testId, children }) {
  const reduced = Boolean(useReducedMotion());
  const transition = /** @type {any} */ (reduced
    ? { duration: MOTION_DURATION.reduced }
    : { duration: open ? MOTION_DURATION.base : MOTION_DURATION.exit, ease: open ? MOTION_EASE.inOut : MOTION_EASE.in });

  return (
    <AnimatePresence initial={false}>
      {open && (
        <motion.div
          className="req-board-collapse"
          initial={{ height: 0, opacity: 0 }}
          animate={{ height: 'auto', opacity: 1 }}
          exit={{ height: 0, opacity: 0 }}
          transition={transition}
        >
          <div className="req-board-item-detail" data-testid={testId}>
            {children}
          </div>
        </motion.div>
      )}
    </AnimatePresence>
  );
}

/** @param {{ item: any, onLocateBoard?: ((sceneId: string | null, boardId: string | null) => void) | null }} props */
function ScopeItemCard({ item, onLocateBoard }) {
  const [expanded, setExpanded] = useState(false);
  const statusInfo = item.status ? SCOPE_STATUS_LABELS[item.status] : null;
  const canLocate = Boolean(item.linkedSceneId || item.linkedBoardId) && typeof onLocateBoard === 'function';

  return (
    <article
      className="req-board-item-card"
      data-status={item.status ?? 'none'}
      data-testid={`req-scope-item-${item.id}`}
    >
      <div className="req-board-item-head">
        <div className="req-board-item-title-wrap">
          <span className="req-board-item-title">{item.title}</span>
          {statusInfo && (
            <span className="req-board-status-inline">
              <StatusDot variant={toDotVariant(statusInfo.tone)} label={statusInfo.label} />
              <span>{statusInfo.label}</span>
            </span>
          )}
        </div>
        {(canLocate || item.detail) && (
          <div className="req-board-item-actions">
            {canLocate && (
              <Tooltip content="定位画板" placement="above" alignment="end" hasHoverIndication={false}>
                <IconButton
                  size="sm"
                  variant="ghost"
                  className="req-board-locate-btn"
                  data-testid={`req-locate-board-${item.id}`}
                  label="定位画板"
                  icon={<Glyph name="Crosshair" size={14} />}
                  onClick={() => onLocateBoard(item.linkedSceneId ?? null, item.linkedBoardId ?? null)}
                />
              </Tooltip>
            )}
            {item.detail && (
              <button
                type="button"
                className="req-board-text-toggle"
                aria-expanded={expanded}
                data-testid={`req-scope-expand-${item.id}`}
                onClick={() => setExpanded(prev => !prev)}
              >
                {expanded ? '收起' : '明细'}
              </button>
            )}
          </div>
        )}
      </div>
      {item.summary && <p className="req-board-item-summary">{item.summary}</p>}
      {item.detail && (
        <CollapseReveal open={expanded} testId={`req-scope-detail-${item.id}`}>
          {item.detail}
        </CollapseReveal>
      )}
    </article>
  );
}

/**
 * 需求看板「概览」视图：优先渲染自由 Markdown 正文（保留可选画板快捷定位 scopeItems）；仅存在旧结构化字段时平滑回退渲染。
 * @param {{ board: any, onLocateBoard?: ((sceneId: string | null, boardId: string | null) => void) | null }} props
 */
export function RequirementBoardOverview({ board, onLocateBoard }) {
  const [notesExpanded, setNotesExpanded] = useState(false);
  const overview = board?.overview ?? {};
  const markdownText = typeof overview.markdown === 'string' ? overview.markdown.trim() : '';
  const goals = Array.isArray(overview.goals) ? overview.goals : [];
  const scopeItems = Array.isArray(overview.scopeItems) ? overview.scopeItems : [];
  const linkedScopeItems = scopeItems.filter((/** @type {any} */ item) => item.linkedSceneId || item.linkedBoardId);
  const doneCount = scopeItems.filter((/** @type {any} */ item) => item.status === 'done').length;
  const inProgressCount = scopeItems.filter((/** @type {any} */ item) => item.status === 'in-progress').length;
  const scopeProgressText = `已完成 ${doneCount} / ${scopeItems.length}${inProgressCount > 0 ? ` · 进行中 ${inProgressCount}` : ''}`;

  if (markdownText) {
    return (
      <div className="req-board-body" data-testid="req-board-overview">
        <div className="req-board-content-inner">
          <section className="req-board-markdown" data-testid="req-board-markdown">
            <Markdown contentWidth="100%" components={MARKDOWN_COMPONENTS}>{markdownText}</Markdown>
          </section>

          {linkedScopeItems.length > 0 && (
            <section className="req-board-section req-board-linked-section">
              <div className="req-board-section-head">
                <h3 className="req-board-section-title">关联画板</h3>
                <span className="req-board-section-meta">{linkedScopeItems.length}</span>
              </div>
              <div className="req-board-scope-list req-board-linked-grid" data-linked-count={linkedScopeItems.length}>
                {linkedScopeItems.map((/** @type {any} */ item) => (
                  <ScopeItemCard key={item.id} item={item} onLocateBoard={onLocateBoard} />
                ))}
              </div>
            </section>
          )}
        </div>
      </div>
    );
  }

  return (
    <div className="req-board-body" data-testid="req-board-overview">
      <div className="req-board-content-inner">
        {overview.summary && (
          <section className="req-board-lead" aria-label="核心摘要">
            <p className="req-board-lead-text">{overview.summary}</p>
          </section>
        )}

        {goals.length > 0 && (
          <section className="req-board-section req-board-goals-panel">
            <h3 className="req-board-section-title">目标</h3>
            <ol className="req-board-goal-list">
              {goals.map((/** @type {string} */ goal, /** @type {number} */ idx) => (
                <li key={`${idx}-${goal.slice(0, 12)}`} className="req-board-goal-item">
                  <span className="req-board-goal-index" aria-hidden="true">
                    {String(idx + 1).padStart(2, '0')}
                  </span>
                  <span className="req-board-goal-text">{goal}</span>
                </li>
              ))}
            </ol>
          </section>
        )}

        {scopeItems.length > 0 && (
          <section className="req-board-section">
            <div className="req-board-section-head">
              <h3 className="req-board-section-title">范围</h3>
              <span className="req-board-section-meta" data-testid="req-scope-progress">{scopeProgressText}</span>
            </div>
            <div className="req-board-scope-list">
              {scopeItems.map((/** @type {any} */ item) => (
                <ScopeItemCard key={item.id} item={item} onLocateBoard={onLocateBoard} />
              ))}
            </div>
          </section>
        )}

        {overview.background && (
          <section className="req-board-section">
            <h3 className="req-board-section-title">背景</h3>
            <p className="req-board-prose">{overview.background}</p>
          </section>
        )}

        {overview.notes && (
          <section className="req-board-section">
            <div className="req-board-item-head">
              <h3 className="req-board-section-title">备注</h3>
              <button
                type="button"
                className="req-board-text-toggle"
                aria-expanded={notesExpanded}
                data-testid="req-notes-expand-btn"
                onClick={() => setNotesExpanded(prev => !prev)}
              >
                {notesExpanded ? '收起' : '展开'}
              </button>
            </div>
            <CollapseReveal open={notesExpanded} testId="req-notes-detail">
              {overview.notes}
            </CollapseReveal>
          </section>
        )}
      </div>
    </div>
  );
}
