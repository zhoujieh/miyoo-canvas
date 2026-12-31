// @ts-check
import React, { useEffect, useId, useRef, useState } from 'react';
import { Field } from '../ui';
import { Badge, HStack, Text } from '../ui/controls';
import { Glyph } from '../ui/icons';
import { InspectorSection } from '../inspector/canvas-inspector-controls';
import { isLeafTextFrameElement } from './frame-style-persistence.mjs';

/**
 * 本地 HTML Frame 自动保存状态徽章（替代业务活页的 AI 修改单交付提示）
 * @param {{ saveState?: 'idle' | 'saving' | 'saved' | 'error' }} props
 */
export function FrameAutoSaveBadge({ saveState = 'idle' }) {
  const label = saveState === 'saving'
    ? '正在保存…'
    : (saveState === 'error' ? '保存失败' : '已自动保存');
  const variant = saveState === 'error' ? 'error' : 'neutral';
  return (
    <span data-testid="frame-autosave-status">
      <Badge variant={variant} label={label} />
    </span>
  );
}

/**
 * 本地 HTML Frame 叶子文本节点的紧凑文本编辑区（失焦或回车直存 `PATCH /api/frames/:frameId`）
 * @param {{
 *   element: any,
 *   targetKey: string,
 *   disabled?: boolean,
 *   onCommitText?: ((nextText: string) => Promise<any> | any) | null,
 * }} props
 */
export function FrameTextEditor({ element, targetKey, disabled = false, onCommitText = null }) {
  const canEdit = isLeafTextFrameElement(element) && typeof onCommitText === 'function';
  const currentText = typeof element?.text === 'string' ? element.text : '';
  const [draft, setDraft] = useState(currentText);
  const [saving, setSaving] = useState(false);
  const lastTargetRef = useRef(targetKey);
  const editingRef = useRef(false);
  const inputId = useId();

  useEffect(() => {
    if (lastTargetRef.current !== targetKey) {
      lastTargetRef.current = targetKey;
      editingRef.current = false;
      setDraft(currentText);
    } else if (!editingRef.current) {
      setDraft(currentText);
    }
  }, [currentText, targetKey]);

  if (!canEdit) return null;

  async function commit(/** @type {string} */ value) {
    if (disabled || saving) return;
    if (value === currentText) return;
    setSaving(true);
    try {
      const outcome = await onCommitText?.(value);
      if (outcome && outcome.ok === false) {
        setDraft(currentText);
      }
    } catch {
      setDraft(currentText);
    } finally {
      setSaving(false);
    }
  }

  return (
    <InspectorSection title="文本内容" expanded>
      <div className="ui-panel-grid-span-2" data-testid="frame-text-editor">
        <Field icon={<Glyph name="Type" size={14} />}>
          <label className="ui-sr-only astryx-screen-reader-only" htmlFor={inputId}>文本内容</label>
          <input
            id={inputId}
            type="text"
            aria-label="文本内容"
            data-testid="frame-text-input"
            value={draft}
            disabled={disabled || saving}
            onFocus={() => { editingRef.current = true; }}
            onChange={event => setDraft(event.target.value)}
            onBlur={event => {
              editingRef.current = false;
              void commit(event.currentTarget.value);
            }}
            onKeyDown={event => {
              if (event.key === 'Enter') {
                event.preventDefault();
                editingRef.current = false;
                void commit(event.currentTarget.value);
                event.currentTarget.blur();
              } else if (event.key === 'Escape') {
                event.preventDefault();
                editingRef.current = false;
                setDraft(currentText);
                event.currentTarget.blur();
              }
            }}
          />
        </Field>
        {saving && (
          <HStack align="center" gap={0.5}>
            <Text type="caption" color="secondary">正在保存文本…</Text>
          </HStack>
        )}
      </div>
    </InspectorSection>
  );
}
