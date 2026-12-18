import React, { memo } from 'react';
import { IconButton } from '../ui/controls';
import { Glyph } from '../ui/icons';

const borderSides = ['top', 'right', 'bottom', 'left'];
const cornerHandles = ['nw', 'ne', 'sw', 'se'];

function showTruncatedSectionTitle(event) {
  const button = event.currentTarget;
  const label = button.querySelector('.section-title-label');
  if (label && label.scrollWidth > label.clientWidth) button.title = label.textContent;
  else button.removeAttribute('title');
}

/**
 * Figma 风格画布 Section（分组）容器节点：
 * - 带圆角边框与极浅半透明底色；空分组渲染为弱虚线框并支持直接点选/拖动。
 * - 左上角外置胶囊标题，不同缩放比例下反向缩放保持清晰可读；右侧提供与画板一致的信息图标入口。
 * - 非空容器内部 `pointer-events: none`，不拦截画布空白框选；边框与标题胶囊可点选/拖动整组。
 * - 选中时展示四角缩放手柄。
 */
export const SectionNode = memo(function SectionNode({
  id,
  data: section,
  selected = false,
  inspected = false,
  moving = false,
  canMove = true,
  onSelect,
  onInspectSection,
}) {
  const frame = section.frame ?? { x: section.x ?? 0, y: section.y ?? 0, w: section.w ?? 480, h: section.h ?? 360, empty: true };
  const empty = Boolean(frame.empty);
  const title = section.title || id;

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
      style={{ width: frame.w, height: frame.h }}
    >
      <div className="section-heading">
        <div className="section-title-capsule" data-selected={selected || undefined}>
          <button
            type="button"
            className="section-title-btn"
            data-testid="section-title"
            data-section-move-handle={canMove ? 'title' : undefined}
            aria-pressed={selected}
            onPointerEnter={showTruncatedSectionTitle}
            onFocus={showTruncatedSectionTitle}
            onClick={event => {
              event.stopPropagation();
              onSelect?.(id, true, { shiftKey: false });
            }}
            onDoubleClick={event => {
              event.stopPropagation();
              onInspectSection?.(id, { keepOpen: true, focusTitle: true });
            }}
          >
            <span className="section-title-label">{title}</span>
          </button>
          {onInspectSection && (
            <IconButton
              className="section-title-info nodrag"
              size="sm"
              variant="ghost"
              label="分组信息"
              title="分组信息"
              data-testid="section-title-info"
              aria-pressed={inspected}
              icon={<Glyph name="Info" />}
              onPointerDown={event => event.stopPropagation()}
              onClick={event => {
                event.stopPropagation();
                onInspectSection(id);
              }}
            />
          )}
        </div>
      </div>

      <div
        className="section-surface"
        data-section-surface=""
        data-section-move-handle={empty && canMove ? 'surface' : undefined}
        onClick={empty ? event => {
          event.stopPropagation();
          onSelect?.(id, true, { shiftKey: false });
        } : undefined}
      />

      {canMove && (
        <div className="section-move-border" aria-hidden="true">
          {borderSides.map(side => (
            <i
              key={side}
              data-section-move-handle={side}
              onClick={event => {
                event.stopPropagation();
                onSelect?.(id, true, { shiftKey: false });
              }}
            />
          ))}
        </div>
      )}

      {selected && canMove && (
        <div className="section-resize-handles" aria-hidden="true">
          {cornerHandles.map(handle => (
            <button
              key={handle}
              type="button"
              tabIndex={-1}
              className={`section-resize-handle section-resize-handle--${handle} nodrag`}
              data-section-resize-handle={handle}
              data-section-id={id}
              aria-label={`调整分组大小 ${handle}`}
            />
          ))}
        </div>
      )}
    </section>
  );
});
