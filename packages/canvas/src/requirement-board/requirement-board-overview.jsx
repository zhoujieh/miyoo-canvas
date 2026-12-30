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

/** @param {unknown} raw */
function parseBackgroundLines(raw) {
  if (typeof raw !== 'string') return [];
  return raw
    .split('\n')
    .map(line => line.trim().replace(/^[-*•]\s+/, '').trim())
    .filter(Boolean);
}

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

/** @param {{ backgroundLines: string[], goals: string[] }} props */
function BriefGrid({ backgroundLines, goals }) {
  const hasBackground = backgroundLines.length > 0;
  const hasGoals = goals.length > 0;
  const briefCount = (hasBackground ? 1 : 0) + (hasGoals ? 1 : 0);
  if (briefCount === 0) return null;

  return (
    <section
      className="req-board-brief-grid"
      data-testid="req-board-brief"
      data-brief-count={briefCount}
      aria-label="需求背景与核心目标"
    >
      {hasBackground && (
        <article className="req-board-brief-card" data-testid="req-board-background-card">
          <h3 className="req-board-brief-title">需求背景</h3>
          {backgroundLines.length > 1 ? (
            <ul className="req-board-brief-list">
              {backgroundLines.map((line, idx) => (
                <li key={`${idx}-${line.slice(0, 12)}`} className="req-board-brief-list-item">
                  {line}
                </li>
              ))}
            </ul>
          ) : (
            <p className="req-board-brief-prose">{backgroundLines[0]}</p>
          )}
        </article>
      )}

      {hasGoals && (
        <article className="req-board-brief-card" data-testid="req-board-goals-card">
          <h3 className="req-board-brief-title">核心目标</h3>
          <ol className="req-board-goal-list">
            {goals.map((goal, idx) => (
              <li key={`${idx}-${goal.slice(0, 12)}`} className="req-board-goal-item">
                <span className="req-board-goal-index" aria-hidden="true">
                  {String(idx + 1).padStart(2, '0')}
                </span>
                <span className="req-board-goal-text">{goal}</span>
              </li>
            ))}
          </ol>
        </article>
      )}
    </section>
  );
}

/** @param {{ item: any, onLocateBoard?: ((sceneId: string | null, boardId: string | null) => void) | null }} props */
function LinkedBoardItem({ item, onLocateBoard }) {
  const statusInfo = item.status ? SCOPE_STATUS_LABELS[item.status] : null;
  const canLocate = Boolean(item.linkedSceneId || item.linkedBoardId) && typeof onLocateBoard === 'function';
  const handleLocate = () => {
    if (canLocate) onLocateBoard(item.linkedSceneId ?? null, item.linkedBoardId ?? null);
  };

  return (
    <article
      className="req-board-linked-item"
      data-status={item.status ?? 'none'}
      data-clickable={canLocate ? 'true' : undefined}
      data-testid={`req-scope-item-${item.id}`}
      onClick={canLocate ? handleLocate : undefined}
    >
      <div className="req-board-linked-row">
        <div className="req-board-linked-main">
          {statusInfo && (
            <StatusDot variant={toDotVariant(statusInfo.tone)} label={statusInfo.label} />
          )}
          <span className="req-board-linked-title">{item.title}</span>
        </div>
        {canLocate && (
          <Tooltip content="定位画板" placement="above" alignment="end" hasHoverIndication={false}>
            <IconButton
              size="sm"
              variant="ghost"
              className="req-board-locate-btn"
              data-testid={`req-locate-board-${item.id}`}
              label="定位画板"
              icon={<Glyph name="Crosshair" size={14} />}
              onClick={(/** @type {any} */ event) => {
                event?.stopPropagation?.();
                handleLocate();
              }}
            />
          </Tooltip>
        )}
      </div>
      {item.summary && <p className="req-board-linked-summary">{item.summary}</p>}
    </article>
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
 * 需求看板「概览」视图：顶部「需求背景 + 核心目标」结构化双卡 → 中部零缩进精简 Markdown 正文 → 底部紧凑关联画板。
 * 仅存在旧结构化字段时平滑回退渲染。
 * @param {{ board: any, onLocateBoard?: ((sceneId: string | null, boardId: string | null) => void) | null }} props
 */
export function RequirementBoardOverview({ board, onLocateBoard }) {
  const [notesExpanded, setNotesExpanded] = useState(false);
  const overview = board?.overview ?? {};
  const markdownText = typeof overview.markdown === 'string' ? overview.markdown.trim() : '';
  const backgroundLines = parseBackgroundLines(overview.background);
  const goals = Array.isArray(overview.goals)
    ? overview.goals.filter((/** @type {any} */ g) => typeof g === 'string' && g.trim()).map((/** @type {string} */ g) => g.trim())
    : [];
  const scopeItems = Array.isArray(overview.scopeItems) ? overview.scopeItems : [];
  const linkedScopeItems = scopeItems.filter((/** @type {any} */ item) => item.linkedSceneId || item.linkedBoardId);
  const doneCount = scopeItems.filter((/** @type {any} */ item) => item.status === 'done').length;
  const inProgressCount = scopeItems.filter((/** @type {any} */ item) => item.status === 'in-progress').length;
  const scopeProgressText = `已完成 ${doneCount} / ${scopeItems.length}${inProgressCount > 0 ? ` · 进行中 ${inProgressCount}` : ''}`;

  if (markdownText) {
    return (
      <div className="req-board-body" data-testid="req-board-overview">
        <div className="req-board-content-inner">
          <BriefGrid backgroundLines={backgroundLines} goals={goals} />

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
                  <LinkedBoardItem key={item.id} item={item} onLocateBoard={onLocateBoard} />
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
        <BriefGrid backgroundLines={backgroundLines} goals={goals} />

        {overview.summary && (
          <section className="req-board-lead" aria-label="核心摘要">
            <p className="req-board-lead-text">{overview.summary}</p>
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
