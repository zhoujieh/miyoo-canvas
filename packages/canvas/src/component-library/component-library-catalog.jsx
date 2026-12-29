// @ts-check
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { ClickableCard as RawClickableCard, IconButton as RawIconButton, Tooltip as RawTooltip } from '../ui/controls';
import { Glyph as RawGlyph } from '../ui/icons';
import {
  buildCategoryCounts,
  computeCategoryScrollFade,
  computeCategoryScrollTarget,
  resolveComponentPreviewImageSrc,
} from './component-library-model.mjs';
import { ComponentSpecimenThumb } from './component-library-specimen';

const ClickableCard = /** @type {import('react').ComponentType<any>} */ (RawClickableCard);
const IconButton = /** @type {import('react').ComponentType<any>} */ (RawIconButton);
const Tooltip = /** @type {import('react').ComponentType<any>} */ (RawTooltip);
const Glyph = /** @type {import('react').ComponentType<any>} */ (RawGlyph);

/** @param {{ query: string, entries: any[], onSelectComponent: any, onClearRecommendation: any }} props */
function ComponentRecommendationBanner({ query, entries, onSelectComponent, onClearRecommendation }) {
  if (entries.length === 0) return null;
  return (
    <section className="comp-lib-rec-banner" data-testid="comp-lib-rec-banner">
      <div className="comp-lib-rec-head">
        <span className="comp-lib-rec-title">
          <Glyph name="Sparkles" size={14} />
          <span>AI 选型推荐 · {query || '匹配组件'}</span>
        </span>
        {typeof onClearRecommendation === 'function' && (
          <Tooltip content="清除推荐" placement="below" alignment="end" hasHoverIndication={false}>
            <IconButton size="sm" variant="ghost" data-testid="comp-lib-clear-rec-btn" label="清除推荐" icon={<Glyph name="X" size={14} />} onClick={() => onClearRecommendation()} />
          </Tooltip>
        )}
      </div>
      <div className="comp-lib-rec-list">
        {entries.map(entry => (
          <button key={entry.component.id} type="button" className="comp-lib-rec-item" data-testid={`comp-lib-rec-item-${entry.component.id}`} onClick={() => onSelectComponent?.(entry.component)}>
            <span className="comp-lib-rec-name">
              {entry.component.zhName || entry.component.name}
              {entry.component.zhName && entry.component.name && entry.component.zhName !== entry.component.name ? ` · ${entry.component.name}` : ''}
            </span>
            {entry.reason && <span className="comp-lib-rec-reason">{entry.reason}</span>}
          </button>
        ))}
      </div>
    </section>
  );
}

/** @param {{ comp: any, onSelectComponent: any, onCopyComponent: any }} props */
function ComponentCatalogCard({ comp, onSelectComponent, onCopyComponent }) {
  const firstImg = Array.isArray(comp.previewImages) && comp.previewImages[0]?.url
    ? resolveComponentPreviewImageSrc(comp.previewImages[0].url)
    : null;
  const [imgFailed, setImgFailed] = useState(false);
  useEffect(() => { setImgFailed(false); }, [firstImg]);
  const displayName = comp.zhName || comp.name;
  const showImage = Boolean(firstImg && !imgFailed);
  return (
    <div className="comp-lib-card" data-testid={`comp-lib-card-${comp.id}`}>
      <ClickableCard
        className="comp-lib-card-main"
        variant="transparent"
        padding={0}
        label={displayName}
        onClick={() => onSelectComponent?.(comp)}
      >
        <div className="comp-lib-card-thumb" data-has-image={showImage ? 'true' : undefined}>
          {showImage
            ? (
              <img
                className="comp-lib-card-thumb-img"
                src={firstImg ?? undefined}
                alt={displayName}
                loading="lazy"
                onError={() => setImgFailed(true)}
              />
            )
            : <ComponentSpecimenThumb comp={comp} />}
        </div>
        <div className="comp-lib-card-body">
          <div className="comp-lib-card-heading">
            <h4 className="comp-lib-card-name">{displayName}</h4>
            {comp.zhName && comp.name && comp.zhName !== comp.name && <span className="comp-lib-card-sub">{comp.name}</span>}
          </div>
          {comp.summary && <p className="comp-lib-card-summary">{comp.summary}</p>}
        </div>
      </ClickableCard>
      {typeof onCopyComponent === 'function' && (
        <div className="comp-lib-card-copy">
          <Tooltip content="一键复制给 Agent" placement="below" alignment="end" hasHoverIndication={false}>
            <IconButton
              size="sm"
              variant="secondary"
              className="comp-lib-card-copy-btn"
              data-testid={`comp-lib-card-copy-${comp.id}`}
              label={`复制 ${displayName} 给 Agent`}
              icon={<Glyph name="Copy" size={14} />}
              onClick={(/** @type {any} */ event) => { event?.stopPropagation?.(); onCopyComponent(comp, 'summary'); }}
            />
          </Tooltip>
        </div>
      )}
    </div>
  );
}

/**
 * 分类胶囊条交互：左右溢出渐隐蒙层、选中项自动居中/留白滚动、鼠标拖拽与滚轮横滚
 * @param {string} selectedCategory
 * @param {number} categoryCount
 */
function useCategoryRail(selectedCategory, categoryCount) {
  const railRef = useRef(/** @type {HTMLDivElement | null} */ (null));
  const dragRef = useRef(/** @type {{ startX: number, startScrollLeft: number, moved: boolean } | null} */ (null));
  const suppressClickRef = useRef(false);
  const [fade, setFade] = useState({ fadeLeft: false, fadeRight: false });
  const [dragging, setDragging] = useState(false);

  useEffect(() => {
    const rail = railRef.current;
    if (!rail) return undefined;
    const syncFade = () => {
      const next = computeCategoryScrollFade({
        scrollLeft: rail.scrollLeft,
        clientWidth: rail.clientWidth,
        scrollWidth: rail.scrollWidth,
      });
      setFade(prev => (prev.fadeLeft === next.fadeLeft && prev.fadeRight === next.fadeRight ? prev : next));
    };
    /** @param {WheelEvent} event */
    const onWheel = event => {
      if (rail.scrollWidth <= rail.clientWidth + 2) return;
      if (Math.abs(event.deltaY) <= Math.abs(event.deltaX)) return;
      rail.scrollLeft += event.deltaY;
      event.preventDefault();
    };
    syncFade();
    rail.addEventListener('scroll', syncFade, { passive: true });
    rail.addEventListener('wheel', onWheel, { passive: false });
    const ro = typeof ResizeObserver === 'function' ? new ResizeObserver(syncFade) : null;
    ro?.observe(rail);
    return () => {
      rail.removeEventListener('scroll', syncFade);
      rail.removeEventListener('wheel', onWheel);
      ro?.disconnect();
    };
  }, [categoryCount]);

  useEffect(() => {
    const rail = railRef.current;
    if (!rail) return;
    const active = /** @type {HTMLElement | null} */ (rail.querySelector('[data-active="true"]'));
    if (!active) return;
    const railRect = rail.getBoundingClientRect();
    const activeRect = active.getBoundingClientRect();
    const target = computeCategoryScrollTarget({
      scrollLeft: rail.scrollLeft,
      clientWidth: rail.clientWidth,
      scrollWidth: rail.scrollWidth,
      itemLeft: activeRect.left - railRect.left + rail.scrollLeft,
      itemWidth: activeRect.width,
      margin: 48,
    });
    if (Math.abs(target - rail.scrollLeft) <= 1) return;
    const reduced = typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches;
    rail.scrollTo?.({ left: target, behavior: reduced ? 'auto' : 'smooth' });
  }, [selectedCategory, categoryCount]);

  /** @param {React.MouseEvent<HTMLDivElement>} event */
  const onMouseDown = event => {
    if (event.button !== 0) return;
    const rail = railRef.current;
    if (!rail || rail.scrollWidth <= rail.clientWidth + 2) return;
    suppressClickRef.current = false;
    dragRef.current = { startX: event.clientX, startScrollLeft: rail.scrollLeft, moved: false };
    /** @param {MouseEvent} moveEvent */
    const onMove = moveEvent => {
      const state = dragRef.current;
      if (!state || !railRef.current) return;
      const dx = moveEvent.clientX - state.startX;
      if (!state.moved && Math.abs(dx) > 5) {
        state.moved = true;
        suppressClickRef.current = true;
        setDragging(true);
      }
      if (state.moved) {
        railRef.current.scrollLeft = state.startScrollLeft - dx;
      }
    };
    const onUp = () => {
      dragRef.current = null;
      setDragging(false);
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
      if (suppressClickRef.current) {
        window.setTimeout(() => { suppressClickRef.current = false; }, 0);
      }
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  };

  /** @param {React.MouseEvent<HTMLDivElement>} event */
  const onClickCapture = event => {
    if (!suppressClickRef.current) return;
    suppressClickRef.current = false;
    event.preventDefault();
    event.stopPropagation();
  };

  return { railRef, fade, dragging, onMouseDown, onClickCapture };
}

/**
 * 组件库目录页：无搜索框，支持顶部 AI 推荐条、分类计数胶囊与 2 列组件卡片网格。
 * @param {any} props
 */
export function ComponentLibraryCatalog({
  library,
  selectedCategory = 'all',
  recommendation = null,
  onSelectCategory = null,
  onSelectComponent = null,
  onCopyComponent = null,
  onClearRecommendation = null,
}) {
  const categories = useMemo(() => (Array.isArray(library?.categories) ? library.categories : []), [library?.categories]);
  const components = useMemo(() => (Array.isArray(library?.components) ? library.components : []), [library?.components]);
  const categoryItems = useMemo(() => buildCategoryCounts(components, categories), [components, categories]);
  const { railRef, fade, dragging, onMouseDown, onClickCapture } = useCategoryRail(selectedCategory, categoryItems.length);
  const recommendedEntries = useMemo(() => {
    if (!recommendation || !Array.isArray(recommendation.items)) return [];
    const byId = new Map(components.filter((/** @type {any} */ c) => c?.id).map((/** @type {any} */ c) => [c.id, c]));
    return recommendation.items
      .map((/** @type {any} */ item) => {
        const comp = byId.get(item.componentId);
        return comp ? { component: comp, reason: item.reason || comp.summary || '' } : null;
      })
      .filter(Boolean);
  }, [recommendation, components]);
  const visibleComponents = useMemo(
    () => (!selectedCategory || selectedCategory === 'all' ? components : components.filter((/** @type {any} */ c) => c?.category === selectedCategory)),
    [components, selectedCategory],
  );

  return (
    <div className="comp-lib-stack" data-testid="component-library-catalog">
      <ComponentRecommendationBanner query={recommendation?.query || ''} entries={recommendedEntries} onSelectComponent={onSelectComponent} onClearRecommendation={onClearRecommendation} />
      {categoryItems.length > 1 && (
        <div
          ref={railRef}
          className="comp-lib-cats"
          role="tablist"
          aria-label="组件分类"
          data-testid="comp-lib-categories"
          data-fade-left={fade.fadeLeft ? 'true' : undefined}
          data-fade-right={fade.fadeRight ? 'true' : undefined}
          data-dragging={dragging ? 'true' : undefined}
          onMouseDown={onMouseDown}
          onClickCapture={onClickCapture}
        >
          {categoryItems.map(item => (
            <button key={item.id} type="button" role="tab" aria-selected={selectedCategory === item.id} data-active={selectedCategory === item.id ? 'true' : undefined} data-testid={`comp-lib-cat-${item.id}`} className="comp-lib-cat-pill" onClick={() => onSelectCategory?.(item.id)}>
              <span>{item.label}</span>
              <span className="comp-lib-cat-count">{item.count}</span>
            </button>
          ))}
        </div>
      )}
      {visibleComponents.length === 0
        ? <div className="comp-lib-meta">该分类下暂无组件</div>
        : (
          <div className="comp-lib-grid" data-count={visibleComponents.length} data-testid="comp-lib-grid">
            {visibleComponents.map((/** @type {any} */ comp) => (
              <ComponentCatalogCard key={comp.id} comp={comp} onSelectComponent={onSelectComponent} onCopyComponent={onCopyComponent} />
            ))}
          </div>
        )}
    </div>
  );
}
