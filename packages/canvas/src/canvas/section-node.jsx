// @ts-check
import React, { memo } from 'react';
import { IconButton } from '../ui/workspace-controls';
import { Glyph } from '../ui/icons';
import { ResizeHandles } from './resize-handles';
import { SECTION_DEFAULT_RADIUS } from './section-model.mjs';

function showTruncatedSectionTitle(/** @type {any} */ event) {
  const button = event.currentTarget;
  const label = button.querySelector('.section-title-label');
  if (label && label.scrollWidth > label.clientWidth) button.title = label.textContent;
  else button.removeAttribute('title');
}

/**
 * Figma 风格画布 Section（分组）容器节点：
 * - 带圆角边框（默认 24px，可自定义）与极浅半透明底色；空分组渲染为弱虚线框。
 * - 左上角外置无框标题（与画板标题高度、字号及右侧信息图标对齐一致），不同缩放比例下反向缩放保持清晰可读。
 * - 整组拖动由顶部标题及分组内部空白区承载；四边与四角用于 8 向自由缩放，双击四边自适应贴合组内画板。
 */
export const SectionNode = memo(function SectionNode(/** @type {any} */ {
  id,
  data: section,
  selected = false,
  inspected = false,
  moving = false,
  canMove = true,
  onSelect,
  onInspectSection,
  onFitSection,
}) {
  const frame = section.frame ?? { x: section.x ?? 0, y: section.y ?? 0, w: section.w ?? 480, h: section.h ?? 360, empty: true };
  const empty = Boolean(frame.empty);
  const title = section.title || id;
  const radius = Number.isFinite(section.radius) ? section.radius : SECTION_DEFAULT_RADIUS;
  const sectionStyle = /** @type {any} */ ({
    width: frame.w,
    height: frame.h,
    '--section-radius': `${radius}px`,
    ...(typeof section.fill === 'string' && section.fill ? { '--section-fill': section.fill } : {}),
    ...(typeof section.stroke === 'string' && section.stroke ? { '--section-stroke': section.stroke } : {}),
  });

  return (
    <section
      className="canvas-section"
      data-section={id}
      data-section-kind={section.kind || 'free'}
      data-section-empty={empty || undefined}
      data-section-selected={selected || undefined}
      data-section-moving={moving || undefined}
      data-section-drop-target={section.dropTarget || undefined}
      aria-label={`分组 ${title}`}
      style={sectionStyle}
    >
      <div className="section-heading" style={{ '--section-heading-world-width': `${frame.w}px` }}>
        <div className="section-title-capsule" data-selected={selected || undefined}>
          <button
            type="button"
            className="section-title-btn"
            data-testid="section-title"
            data-section-move-handle={canMove ? 'title' : undefined}
            aria-pressed={selected}
            onPointerEnter={showTruncatedSectionTitle}
            onFocus={showTruncatedSectionTitle}
            onClick={(/** @type {any} */ event) => {
              event.stopPropagation();
              onSelect?.(id, true, { shiftKey: event.shiftKey });
            }}
            onDoubleClick={(/** @type {any} */ event) => {
              event.stopPropagation();
              onInspectSection?.(id, { keepOpen: true, focusTitle: true });
            }}
          >
            <span className="section-title-label">{title}</span>
          </button>
          {onInspectSection && (
            <div className="section-title-actions">
              <IconButton
                tool={undefined}
                className="section-title-info nodrag"
                size="sm"
                variant="ghost"
                label="分组信息"
                title="分组信息"
                data-testid="section-title-info"
                aria-pressed={inspected}
                icon={<Glyph name="Info" className="" ref={undefined} />}
                onPointerDown={(/** @type {any} */ event) => event.stopPropagation()}
                onClick={(/** @type {any} */ event) => {
                  event.stopPropagation();
                  onInspectSection(id);
                }}
              />
            </div>
          )}
        </div>
      </div>

      <div
        className="section-surface"
        data-section-surface=""
        data-section-move-handle={canMove ? 'surface' : undefined}
        onClick={(/** @type {any} */ event) => {
          event.stopPropagation();
          onSelect?.(id, true, { shiftKey: event.shiftKey });
        }}
      />

      {canMove && (
        <ResizeHandles
          targetType="section"
          targetId={id}
          showCorners={selected}
          className="section-resize-handles"
          ariaLabelPrefix="调整分组大小"
          onHandleClick={(/** @type {any} */ event) => {
            event.stopPropagation();
            onSelect?.(id, true, { shiftKey: event.shiftKey });
          }}
          onHandleDoubleClick={onFitSection ? (/** @type {any} */ event, /** @type {any} */ handle) => {
            if (handle !== 'n' && handle !== 's' && handle !== 'e' && handle !== 'w') return;
            event.stopPropagation();
            onFitSection(id);
          } : undefined}
        />
      )}
    </section>
  );
});
