import React, { useMemo } from 'react';
import { Glyph } from '../ui/icons';
import { motion, MOTION_DURATION, MOTION_EASE, MOTION_PRESETS, useReducedMotion } from '../ui/motion';
import { clampActiveIndex, handleSlashKeyDown, SLASH_ITEM_KINDS } from './slash-command-model.mjs';
import '../ui/slash-command-menu.css';

const EMPTY = Object.freeze([]);

export { handleSlashKeyDown };

function isItemSelected(selectedIds, item) {
  if (!selectedIds || !item) return false;
  const scopedKey = `${item.kind}:${item.id}`;
  if (selectedIds instanceof Set) {
    return selectedIds.has(item.id) || selectedIds.has(scopedKey);
  }
  if (Array.isArray(selectedIds)) {
    return selectedIds.includes(item.id) || selectedIds.includes(scopedKey);
  }
  return false;
}

/**
 * 受控 `/` 斜杠命令浮层菜单，支持按 Skill / MCP 分组展示、选中态高亮与键盘导航。
 */
export function SlashCommandMenu({
  items = EMPTY,
  activeIndex = 0,
  selectedIds = EMPTY,
  onSelect = null,
  onHoverIndex = null,
  onClose = null,
  placement = 'top',
  query = '',
  emptyLabel = '未找到匹配的 Skill 或 MCP',
  className = '',
}) {
  const reduced = Boolean(useReducedMotion());
  const normalizedPlacement = placement === 'bottom' ? 'bottom' : 'top';
  const safeActiveIndex = clampActiveIndex(activeIndex, items.length);

  const groups = useMemo(() => {
    const sections = [];
    const byKind = new Map();
    items.forEach((item, flatIndex) => {
      const kind = item?.kind === SLASH_ITEM_KINDS.MCP ? SLASH_ITEM_KINDS.MCP : SLASH_ITEM_KINDS.SKILL;
      let section = byKind.get(kind);
      if (!section) {
        section = {
          kind,
          label: kind === SLASH_ITEM_KINDS.MCP ? 'MCP' : 'Skill',
          entries: [],
        };
        byKind.set(kind, section);
        sections.push(section);
      }
      section.entries.push({ item, flatIndex });
    });
    return sections;
  }, [items]);

  const preset = normalizedPlacement === 'top' ? MOTION_PRESETS.menuAbove : MOTION_PRESETS.menuBelow;
  const initialState = reduced ? { opacity: 0, ...preset.to } : { opacity: 0, ...preset.from };
  const animateState = { opacity: 1, ...preset.to };
  const transition = reduced
    ? { duration: MOTION_DURATION.reduced, ease: MOTION_EASE.out }
    : { duration: MOTION_DURATION.fast, ease: MOTION_EASE.out };

  return (
    <motion.div
      className={['slash-command-menu', 'ui-glass', className].filter(Boolean).join(' ')}
      data-testid="slash-command-menu"
      data-placement={normalizedPlacement}
      role="listbox"
      aria-label="斜杠命令：选择 Skill 或 MCP"
      initial={initialState}
      animate={animateState}
      exit={initialState}
      transition={transition}
      onPointerDown={event => event.stopPropagation()}
      onKeyDown={event => handleSlashKeyDown(event, {
        items,
        activeIndex: safeActiveIndex,
        onSelect,
        onClose,
      })}
    >
      <div className="slash-command-list">
        {items.length > 0 ? groups.map(section => (
          <div key={section.kind} className="slash-command-group" role="group" aria-label={section.label}>
            <div className="slash-command-group-label">{section.label}</div>
            {section.entries.map(({ item, flatIndex }) => {
              const isActive = flatIndex === safeActiveIndex;
              const isSelected = isItemSelected(selectedIds, item);
              const isMcp = item.kind === SLASH_ITEM_KINDS.MCP;
              const iconName = isSelected ? 'Check' : (isMcp ? 'Package' : 'Zap');
              return (
                <button
                  key={`${item.kind}:${item.id}`}
                  type="button"
                  role="option"
                  className="slash-command-item"
                  aria-selected={isActive}
                  data-active={isActive || undefined}
                  data-selected={isSelected || undefined}
                  data-slash-kind={item.kind}
                  data-slash-item-id={item.id}
                  onMouseDown={event => event.preventDefault()}
                  onMouseEnter={() => onHoverIndex?.(flatIndex)}
                  onClick={() => onSelect?.(item)}
                >
                  <span className="slash-command-item-icon" aria-hidden="true">
                    <Glyph name={iconName} size={13} />
                  </span>
                  <span className="slash-command-item-meta">
                    <span className="slash-command-item-title-row">
                      <span className="slash-command-item-name">{item.name || item.id}</span>
                      <span className="slash-command-item-badge">{item.typeLabel || (isMcp ? 'MCP' : 'Skill')}</span>
                    </span>
                    {item.description && (
                      <span className="slash-command-item-desc">{item.description}</span>
                    )}
                  </span>
                </button>
              );
            })}
          </div>
        )) : (
          <div className="slash-command-empty" data-testid="slash-command-empty">
            {query ? `${emptyLabel}（/${query}）` : emptyLabel}
          </div>
        )}
      </div>
      <div className="slash-command-footer" aria-hidden="true">
        <span>↑↓ 切换</span>
        <span>Enter 选择</span>
        <span>Esc 关闭</span>
      </div>
    </motion.div>
  );
}
