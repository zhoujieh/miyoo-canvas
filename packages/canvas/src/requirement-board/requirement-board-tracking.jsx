// @ts-check
import React, { useState } from 'react';
import { Badge as RawBadge, StatusDot as RawStatusDot } from '../ui/controls';
import { AnimatePresence, MOTION_DURATION, MOTION_EASE, motion, useReducedMotion } from '../ui/motion';
import {
  REFERENCE_KIND_LABELS,
  groupTrackingByStatus,
  safeReferenceUrl,
  toDotVariant,
} from './requirement-board-model.mjs';

const Badge = /** @type {import('react').ComponentType<any>} */ (RawBadge);
const StatusDot = /** @type {import('react').ComponentType<any>} */ (RawStatusDot);

/** @param {{ item: any }} props */
function TrackingItemRow({ item }) {
  const [expanded, setExpanded] = useState(false);
  const reduced = Boolean(useReducedMotion());
  const transition = /** @type {any} */ (reduced
    ? { duration: MOTION_DURATION.reduced }
    : { duration: expanded ? MOTION_DURATION.base : MOTION_DURATION.exit, ease: expanded ? MOTION_EASE.inOut : MOTION_EASE.in });

  return (
    <article className="req-board-item-card" data-testid={`req-tracking-${item.id}`}>
      <div className="req-board-item-head">
        <code className="req-board-event-name">{item.event}</code>
        {item.detail && (
          <button
            type="button"
            className="req-board-text-toggle"
            aria-expanded={expanded}
            data-testid={`req-tracking-expand-${item.id}`}
            onClick={() => setExpanded(prev => !prev)}
          >
            {expanded ? '收起' : '口径'}
          </button>
        )}
      </div>
      {item.description && <p className="req-board-item-summary">{item.description}</p>}
      {item.detail && (
        <AnimatePresence initial={false}>
          {expanded && (
            <motion.div
              className="req-board-collapse"
              initial={{ height: 0, opacity: 0 }}
              animate={{ height: 'auto', opacity: 1 }}
              exit={{ height: 0, opacity: 0 }}
              transition={transition}
            >
              <div className="req-board-item-detail" data-testid={`req-tracking-detail-${item.id}`}>
                {item.detail}
              </div>
            </motion.div>
          )}
        </AnimatePresence>
      )}
    </article>
  );
}

/**
 * 需求看板「埋点与资料」视图：埋点按状态分组可展开口径明细，资料链接优先内置网页文档打开。
 * @param {{ board: any, canUseDocsBrowser?: boolean, onOpenReference?: ((url: string, title?: string) => void) | null }} props
 */
export function RequirementBoardTracking({ board, onOpenReference }) {
  const groups = groupTrackingByStatus(board?.tracking ?? []);
  const references = (Array.isArray(board?.references) ? board.references : [])
    .map((/** @type {any} */ ref) => ({ ...ref, safeUrl: safeReferenceUrl(ref.url) }))
    .filter((/** @type {any} */ ref) => Boolean(ref.safeUrl));

  return (
    <div className="req-board-body" data-testid="req-board-tracking">
      <div className="req-board-content-inner">
        {groups.map(group => (
          <section key={group.status} className="req-board-section">
            <div className="req-board-group-head">
              <StatusDot variant={toDotVariant(group.tone)} label={group.label} />
              <h3 className="req-board-section-title">{group.label}</h3>
              <span className="req-board-meta">{group.items.length}</span>
            </div>
            <div className="req-board-tracking-list">
              {group.items.map((/** @type {any} */ item) => <TrackingItemRow key={item.id} item={item} />)}
            </div>
          </section>
        ))}

        {references.length > 0 && (
          <section className="req-board-section">
            <h3 className="req-board-section-title">关联资料</h3>
            <div className="req-board-ref-list">
              {references.map((/** @type {any} */ ref) => (
                <button
                  key={ref.id}
                  type="button"
                  className="req-board-ref-row"
                  data-testid={`req-ref-${ref.id}`}
                  onClick={() => onOpenReference?.(ref.safeUrl, ref.title)}
                >
                  <div className="req-board-item-title-wrap">
                    <span className="req-board-item-title req-board-ref-title">{ref.title}</span>
                    {ref.kind && (
                      <Badge variant="neutral" label={REFERENCE_KIND_LABELS[ref.kind] ?? ref.kind} />
                    )}
                  </div>
                  <span className="req-board-ref-url">{ref.safeUrl}</span>
                </button>
              ))}
            </div>
          </section>
        )}
      </div>
    </div>
  );
}
