import React, { useEffect, useId, useRef, useState } from 'react';
import { Selector, VStack } from '../ui/controls';
import { Glyph } from '../ui/icons';
import { Field } from '../ui';
import { InspectorSection } from '../inspector/canvas-inspector-controls';
import { SECTION_DEFAULT_RADIUS } from '../canvas/section-model.mjs';
import { usePanelState } from '../ui/use-panel-state';

export const SECTION_RADIUS_PRESETS = [0, 8, 12, 16, 24, 32, 48, 64];

export function buildSectionRadiusOptions(currentRadius) {
  const values = [...SECTION_RADIUS_PRESETS];
  if (Number.isFinite(currentRadius) && !values.includes(currentRadius)) {
    values.push(currentRadius);
    values.sort((a, b) => a - b);
  }
  return values.map(value => ({ value: String(value), label: `${value}px` }));
}

/**
 * 分组（Section）右侧设置面板：仅承载名称与圆角等画布容器自身属性（与左侧场景解耦）。
 */
export function GroupProperties({
  data,
  id,
  history,
  focusTitleRequest = null,
}) {
  const [expanded, setExpanded] = usePanelState('miyoo-group-property-groups', ['基本']);
  const item = (data.canvas?.groups ?? []).find(group => group?.id === id);
  const [draftTitle, setDraftTitle] = useState(null);
  const rootRef = useRef(null);
  const titleId = useId();
  const lastFocusRef = useRef(0);
  const expandedRef = useRef(expanded);
  expandedRef.current = expanded;
  const setExpandedRef = useRef(setExpanded);
  setExpandedRef.current = setExpanded;

  const savedTitle = item?.title ?? '';

  useEffect(() => {
    setDraftTitle(null);
  }, [id, savedTitle]);

  useEffect(() => {
    if (!focusTitleRequest || focusTitleRequest.id !== id || focusTitleRequest.seq === lastFocusRef.current) return;
    lastFocusRef.current = focusTitleRequest.seq;
    if (!expandedRef.current.includes('基本')) setExpandedRef.current([...expandedRef.current, '基本']);
    let raf2 = 0;
    const raf1 = requestAnimationFrame(() => {
      raf2 = requestAnimationFrame(() => {
        const input = rootRef.current?.querySelector('input[aria-label="标题"]');
        if (input) {
          input.focus({ preventScroll: true });
          input.select();
        }
      });
    });
    return () => {
      cancelAnimationFrame(raf1);
      cancelAnimationFrame(raf2);
    };
  }, [focusTitleRequest, id]);

  if (!item) return null;

  const titleValue = draftTitle ?? savedTitle;
  const effectiveRadius = Number.isFinite(item.radius) ? item.radius : SECTION_DEFAULT_RADIUS;
  const radiusOptions = buildSectionRadiusOptions(Number.isFinite(item.radius) ? item.radius : null);

  async function commitTitle(raw) {
    if (history.pending) return;
    const trimmed = String(raw ?? '').trim();
    if (!trimmed || trimmed === savedTitle) {
      setDraftTitle(null);
      return;
    }
    const result = await history.updateGroup(id, { title: trimmed });
    if (result?.ok) setDraftTitle(null);
    else setDraftTitle(null);
  }

  async function commitRadius(nextValue) {
    if (history.pending || nextValue === '') return;
    const parsed = Number(nextValue);
    if (!Number.isFinite(parsed) || parsed === effectiveRadius) return;
    await history.updateGroup(id, { radius: parsed });
  }

  return (
    <div ref={rootRef} className="inspector-fields ui-board-properties" data-group-properties={id}>
      <VStack gap={0}>
        <form
          onSubmit={event => {
            event.preventDefault();
            if (draftTitle !== null) void commitTitle(draftTitle);
          }}
          onKeyDown={event => {
            if (event.key === 'Enter' && (event.nativeEvent.isComposing || event.keyCode === 229)) {
              event.preventDefault();
            } else if (event.key === 'Escape' && draftTitle !== null) {
              event.stopPropagation();
              setDraftTitle(null);
            }
          }}
        >
          <InspectorSection
            title="基本"
            expanded={expanded.includes('基本')}
            onToggle={() => setExpanded(expanded.includes('基本') ? expanded.filter(g => g !== '基本') : [...expanded, '基本'])}
          >
            <div className="ui-panel-grid-span-2">
              <Field
                id={titleId}
                icon={<Glyph name="Type" />}
                aria-label="标题"
                placeholder={id}
                value={titleValue}
                readOnly={history.pending}
                onChange={event => {
                  const next = event.target.value;
                  setDraftTitle(next === savedTitle ? null : next);
                }}
                onBlur={() => {
                  if (draftTitle !== null) void commitTitle(draftTitle);
                }}
              />
            </div>
            <Field icon={<span aria-hidden="true">R</span>} className="ui-board-select ui-panel-grid-span-2">
              <Selector
                label="分组圆角"
                aria-label="分组圆角"
                isLabelHidden
                size="sm"
                variant="ghost"
                width="100%"
                value={String(effectiveRadius)}
                options={radiusOptions}
                isDisabled={history.pending}
                onChange={next => { void commitRadius(next); }}
              />
            </Field>
          </InspectorSection>
        </form>
      </VStack>
    </div>
  );
}
