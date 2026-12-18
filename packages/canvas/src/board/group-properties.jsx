import React, { useEffect, useId, useRef, useState } from 'react';
import { Button, HStack, Selector, Text, VStack } from '../ui/controls';
import { Glyph } from '../ui/icons';
import { Field } from '../ui';
import { InspectorSection, stepNumericValue } from '../inspector/canvas-inspector-controls';
import { SECTION_DEFAULT_RADIUS, SECTION_MAX_RADIUS, SECTION_MIN_RADIUS } from '../canvas/section-model.mjs';
import { usePanelState } from '../ui/use-panel-state';
import { ShortcutTooltip } from '../workspace/shortcut-tooltip';
import { writeMessage } from '../canvas/canvas-data';

const kindOptions = [
  { value: '', label: '场景分组' },
  { value: 'flow', label: '用户使用场景' },
  { value: 'state', label: '交互状态展示' },
];

/**
 * 分组（Section）右侧设置面板：承载名称修改、类型切换、解散分组与删除分组。
 */
export function GroupProperties({
  data,
  id,
  history,
  focusTitleRequest = null,
  onAfterDissolve,
  onAfterDelete,
}) {
  const [expanded, setExpanded] = usePanelState('miyoo-group-property-groups', ['基本']);
  const item = (data.canvas?.groups ?? []).find(group => group?.id === id);
  const [draftTitle, setDraftTitle] = useState(null);
  const [draftRadius, setDraftRadius] = useState(null);
  const [error, setError] = useState('');
  const rootRef = useRef(null);
  const titleId = useId();
  const radiusId = useId();
  const lastFocusRef = useRef(0);
  const expandedRef = useRef(expanded);
  expandedRef.current = expanded;
  const setExpandedRef = useRef(setExpanded);
  setExpandedRef.current = setExpanded;

  useEffect(() => {
    setDraftTitle(null);
    setDraftRadius(null);
    setError('');
  }, [id, data.etags?.canvas]);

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

  const savedTitle = item.title ?? '';
  const titleValue = draftTitle ?? savedTitle;
  const savedRadius = Number.isFinite(item.radius) ? String(item.radius) : '';
  const radiusValue = draftRadius ?? savedRadius;
  const dirty = (draftTitle !== null && draftTitle !== savedTitle)
    || (draftRadius !== null && draftRadius !== savedRadius);

  function parseRadiusInput(raw) {
    const trimmed = String(raw ?? '').trim();
    if (!trimmed) return { ok: true, value: null };
    const parsed = Number(trimmed);
    if (!Number.isFinite(parsed) || parsed < SECTION_MIN_RADIUS || parsed > SECTION_MAX_RADIUS) {
      return { ok: false, message: `圆角必须是 ${SECTION_MIN_RADIUS} 到 ${SECTION_MAX_RADIUS} 的数字。` };
    }
    return { ok: true, value: Math.round(parsed) };
  }

  async function commitRadius(raw) {
    if (history.pending) return;
    const parsed = parseRadiusInput(raw);
    if (!parsed.ok) {
      setError(parsed.message);
      return;
    }
    const currentValue = Number.isFinite(item.radius) ? item.radius : null;
    if (parsed.value === currentValue) {
      setDraftRadius(null);
      setError('');
      return;
    }
    const result = await history.updateGroup(id, { radius: parsed.value });
    if (result?.ok) {
      setDraftRadius(null);
      setError('');
    } else if (result) {
      setError(result.diagnostics?.find(d => d.level === 'error')?.message ?? writeMessage(result));
    }
  }

  async function submitForm(event) {
    event?.preventDefault();
    if (!dirty || history.pending) return;
    const changes = {};
    if (draftTitle !== null && draftTitle !== savedTitle) {
      const trimmed = titleValue.trim();
      changes.title = trimmed || null;
    }
    if (draftRadius !== null && draftRadius !== savedRadius) {
      const parsed = parseRadiusInput(radiusValue);
      if (!parsed.ok) {
        setError(parsed.message);
        return;
      }
      changes.radius = parsed.value;
    }
    if (!Object.keys(changes).length) return;
    const result = await history.updateGroup(id, changes);
    if (result?.ok) {
      setDraftTitle(null);
      setDraftRadius(null);
      setError('');
    } else if (result) {
      setError(result.diagnostics?.find(d => d.level === 'error')?.message ?? writeMessage(result));
    }
  }

  function handleRadiusKeyDown(event) {
    if (history.pending || event.altKey || event.ctrlKey || event.metaKey) return;
    if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
    event.preventDefault();
    const typed = Number(event.currentTarget.value);
    const base = event.currentTarget.value.trim() !== '' && Number.isFinite(typed)
      ? typed
      : (Number.isFinite(item.radius) ? item.radius : SECTION_DEFAULT_RADIUS);
    const next = stepNumericValue(base, event.key === 'ArrowUp' ? 1 : -1, {
      shift: event.shiftKey,
      min: SECTION_MIN_RADIUS,
      max: SECTION_MAX_RADIUS,
    });
    setError('');
    setDraftRadius(String(next));
    void commitRadius(String(next));
  }

  async function changeKind(nextKind) {
    if (history.pending) return;
    setError('');
    const result = await history.updateGroup(id, { kind: nextKind || null });
    if (result && !result.ok) {
      setError(writeMessage(result));
    }
  }

  async function handleDissolve() {
    if (history.pending) return;
    setError('');
    const result = await history.dissolveGroup(id);
    if (result?.ok) onAfterDissolve?.(id);
    else if (result) setError(writeMessage(result));
  }

  async function handleDelete() {
    if (history.pending) return;
    setError('');
    const result = await history.deleteGroup(id);
    if (result?.ok) onAfterDelete?.(id);
    else if (result) setError(writeMessage(result));
  }

  return (
    <div ref={rootRef} className="inspector-fields ui-board-properties" data-group-properties={id}>
      <VStack gap={0}>
        <form
          onSubmit={submitForm}
          onKeyDown={event => {
            if (event.key === 'Enter' && (event.nativeEvent.isComposing || event.keyCode === 229)) {
              event.preventDefault();
            } else if (event.key === 'Escape' && dirty) {
              event.stopPropagation();
              setDraftTitle(null);
              setDraftRadius(null);
              setError('');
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
                  setError('');
                  const next = event.target.value;
                  setDraftTitle(next === savedTitle ? null : next);
                }}
              />
            </div>
            <div className="ui-panel-grid-span-2">
              <Field icon={<Glyph name="Layers" />} className="ui-board-select">
                <Selector
                  label="类型"
                  aria-label="类型"
                  isLabelHidden
                  size="sm"
                  variant="ghost"
                  width="100%"
                  value={item.kind ?? ''}
                  options={kindOptions}
                  isDisabled={history.pending}
                  onChange={next => { void changeKind(next); }}
                />
              </Field>
            </div>
            <div className="ui-panel-grid-span-2">
              <Field
                id={radiusId}
                icon={<span aria-hidden="true">R</span>}
                unit="px"
                aria-label="分组圆角"
                inputMode="decimal"
                placeholder={String(SECTION_DEFAULT_RADIUS)}
                value={radiusValue}
                readOnly={history.pending}
                onChange={event => {
                  setError('');
                  const next = event.target.value;
                  setDraftRadius(next === savedRadius ? null : next);
                }}
                onKeyDown={handleRadiusKeyDown}
                onBlur={() => {
                  if (draftRadius !== null && draftRadius !== savedRadius) {
                    void commitRadius(draftRadius);
                  }
                }}
              />
            </div>
            {error && <Text type="caption" className="ui-panel-grid-span-2" role="alert">{error}</Text>}
            {dirty && (
              <HStack gap={1} className="ui-panel-grid-span-2">
                <ShortcutTooltip label="保存" shortcut={['⏎']}>
                  <Button size="sm" type="submit" variant="primary" isDisabled={history.pending}>保存</Button>
                </ShortcutTooltip>
                <Button size="sm" variant="ghost" isDisabled={history.pending} onClick={() => { setDraftTitle(null); setDraftRadius(null); setError(''); }}>取消</Button>
              </HStack>
            )}
          </InspectorSection>
        </form>

        <div className="ui-group-actions">
          <Button
            size="sm"
            variant="secondary"
            data-group-dissolve=""
            isDisabled={history.pending}
            onClick={() => { void handleDissolve(); }}
          >
            解散分组
          </Button>
          <Button
            size="sm"
            variant="destructive"
            data-group-delete=""
            isDisabled={history.pending}
            onClick={() => { void handleDelete(); }}
          >
            删除分组
          </Button>
        </div>
      </VStack>
    </div>
  );
}
