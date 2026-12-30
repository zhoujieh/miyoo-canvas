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

/**
 * 将 Markdown 文本按顶层一/二级标题拆分为独立章节卡片，正确跳过 fenced code block 内的标题行。
 * @param {string} markdownText
 * @returns {Array<{ title: string | null, body: string }>}
 */
export function splitMarkdownIntoSections(markdownText) {
  if (typeof markdownText !== 'string') return [];
  const trimmed = markdownText.trim();
  if (!trimmed) return [];

  const lines = trimmed.split('\n');
  /** @type {Array<{ title: string | null, bodyLines: string[] }>} */
  const rawSections = [];
  /** @type {{ title: string | null, bodyLines: string[] } | null} */
  let current = null;
  /** @type {{ char: string, len: number } | null} */
  let activeFence = null;

  for (const line of lines) {
    const fenceMatch = line.match(/^[ ]{0,3}(`{3,}|~{3,})/);
    if (fenceMatch) {
      const marker = fenceMatch[1];
      if (!activeFence) {
        activeFence = { char: marker[0], len: marker.length };
      } else if (marker[0] === activeFence.char && marker.length >= activeFence.len && /^[ ]{0,3}(`+|~+)[ \t]*$/.test(line)) {
        activeFence = null;
      }
    }

    if (!activeFence) {
      const headingMatch = line.match(/^#{1,2}\s+(.+)$/);
      if (headingMatch) {
        if (current) rawSections.push(current);
        current = { title: headingMatch[1].trim(), bodyLines: [] };
        continue;
      }
    }

    if (!current) {
      current = { title: null, bodyLines: [] };
    }
    current.bodyLines.push(line);
  }
  if (current) rawSections.push(current);

  const sections = rawSections
    .map(section => ({
      title: section.title,
      body: section.bodyLines.join('\n').trim(),
    }))
    .filter(section => Boolean(section.title || section.body));

  return sections.length > 0 ? sections : [{ title: null, body: trimmed }];
}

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

/** @param {{ kind: string, testId: string, title: string, lines: string[] }} props */
function BriefCard({ kind, testId, title, lines }) {
  return (
    <section className="req-board-brief-group" data-brief-kind={kind} data-testid={testId}>
      <h3 className="req-board-section-title">{title}</h3>
      <div className="req-board-brief-card">
        {lines.length > 1 ? (
          <ul className="req-board-brief-list">
            {lines.map((line, idx) => (
              <li key={`${idx}-${line.slice(0, 12)}`} className="req-board-brief-list-item">
                <span className="req-board-brief-text">{line}</span>
              </li>
            ))}
          </ul>
        ) : (
          <p className="req-board-brief-prose">{lines[0]}</p>
        )}
      </div>
    </section>
  );
}

/** @param {{ backgroundLines: string[], currentStateLines: string[], goals: string[], progressLines: string[] }} props */
function BriefGrid({ backgroundLines, currentStateLines, goals, progressLines }) {
  const cards = [
    { kind: 'background', testId: 'req-board-background-card', title: '背景', lines: backgroundLines },
    { kind: 'current-state', testId: 'req-board-current-state-card', title: '现状', lines: currentStateLines },
    { kind: 'goals', testId: 'req-board-goals-card', title: '目标', lines: goals },
    { kind: 'progress', testId: 'req-board-progress-card', title: '当前进度', lines: progressLines },
  ].filter(card => card.lines.length > 0);
  if (cards.length === 0) return null;

  return (
    <section
      className="req-board-brief-grid"
      data-testid="req-board-brief"
      data-brief-count={cards.length}
      aria-label="需求背景、现状、目标与当前进度"
    >
      {cards.map(card => (
        <BriefCard key={card.kind} kind={card.kind} testId={card.testId} title={card.title} lines={card.lines} />
      ))}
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
      title={item.summary || item.title}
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
  const currentStateLines = parseBackgroundLines(overview.currentState);
  const progressLines = parseBackgroundLines(overview.progress);
  const goals = Array.isArray(overview.goals)
    ? overview.goals.filter((/** @type {any} */ g) => typeof g === 'string' && g.trim()).map((/** @type {string} */ g) => g.trim())
    : [];
  const scopeItems = Array.isArray(overview.scopeItems) ? overview.scopeItems : [];
  const linkedScopeItems = scopeItems.filter((/** @type {any} */ item) => item.linkedSceneId || item.linkedBoardId);
  const doneCount = scopeItems.filter((/** @type {any} */ item) => item.status === 'done').length;
  const inProgressCount = scopeItems.filter((/** @type {any} */ item) => item.status === 'in-progress').length;
  const scopeProgressText = `已完成 ${doneCount} / ${scopeItems.length}${inProgressCount > 0 ? ` · 进行中 ${inProgressCount}` : ''}`;

  if (markdownText) {
    const mdSections = splitMarkdownIntoSections(markdownText);
    return (
      <div className="req-board-body" data-testid="req-board-overview">
        <div className="req-board-content-inner">
          <BriefGrid
            backgroundLines={backgroundLines}
            currentStateLines={currentStateLines}
            goals={goals}
            progressLines={progressLines}
          />

          <div className="req-board-md-cards" data-testid="req-board-markdown">
            {mdSections.map((section, idx) => (
              <section
                key={`${idx}-${section.title ?? 'intro'}`}
                className="req-board-section"
                data-testid="req-board-md-card"
              >
                {section.title && (
                  <h3 className="req-board-section-title">{section.title}</h3>
                )}
                {section.body && (
                  <div className="req-board-section-card">
                    <div className="req-board-markdown">
                      <Markdown contentWidth="100%" components={MARKDOWN_COMPONENTS}>{section.body}</Markdown>
                    </div>
                  </div>
                )}
              </section>
            ))}
          </div>

          {linkedScopeItems.length > 0 && (
            <section className="req-board-section req-board-linked-section">
              <div className="req-board-section-head">
                <h3 className="req-board-section-title">关联画板</h3>
                <span className="req-board-section-meta">{linkedScopeItems.length}</span>
              </div>
              <div className="req-board-linked-card" data-linked-count={linkedScopeItems.length}>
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
        <BriefGrid
          backgroundLines={backgroundLines}
          currentStateLines={currentStateLines}
          goals={goals}
          progressLines={progressLines}
        />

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
