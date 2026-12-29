// @ts-check
import React, { useState } from 'react';
import {
  Badge as RawBadge,
  Button as RawButton,
  IconButton as RawIconButton,
  SegmentedControl,
  SegmentedControlItem,
  TextArea as RawTextArea,
  TextInput as RawTextInput,
  Tooltip,
} from '../ui/controls';
import { Glyph as RawGlyph } from '../ui/icons';
import {
  SCOPE_STATUS_LABELS,
  STAGE_LABELS,
  buildBoardSavePayload,
  draftFromBoard,
} from './requirement-board-model.mjs';

const Badge = /** @type {import('react').ComponentType<any>} */ (RawBadge);
const Button = /** @type {import('react').ComponentType<any>} */ (RawButton);
const IconButton = /** @type {import('react').ComponentType<any>} */ (RawIconButton);
const TextArea = /** @type {import('react').ComponentType<any>} */ (RawTextArea);
const TextInput = /** @type {import('react').ComponentType<any>} */ (RawTextInput);
const Glyph = /** @type {import('react').ComponentType<any>} */ (RawGlyph);

const STAGE_KEYS = Object.keys(STAGE_LABELS);
const SCOPE_STATUS_KEYS = Object.keys(SCOPE_STATUS_LABELS);

/**
 * 需求看板轻量就地编辑器：维护标题、迭代、阶段、摘要、背景及范围项。
 * @param {{
 *   board?: any,
 *   fallbackTitle?: string,
 *   saving?: boolean,
 *   onSave?: ((payload: any) => Promise<any>) | null,
 *   onCancel?: (() => void) | null,
 * }} props
 */
export function RequirementBoardEditor({
  board = null,
  fallbackTitle = '',
  saving = false,
  onSave,
  onCancel,
}) {
  const [draft, setDraft] = useState(() => draftFromBoard(board, fallbackTitle));
  const [formError, setFormError] = useState('');

  /** @param {string} key @param {any} value */
  const updateField = (key, value) => {
    setDraft(prev => ({ ...prev, [key]: value }));
    if (formError) setFormError('');
  };

  /** @param {number} index @param {Record<string, any>} patch */
  const updateScopeItem = (index, patch) => {
    setDraft(prev => ({
      ...prev,
      scopeItems: prev.scopeItems.map((/** @type {any} */ item, /** @type {number} */ idx) => (idx === index ? { ...item, ...patch } : item)),
    }));
  };

  const addScopeItem = () => {
    setDraft(prev => ({
      ...prev,
      scopeItems: [
        ...prev.scopeItems,
        { id: `scope-${Date.now()}-${prev.scopeItems.length + 1}`, title: '', summary: '', status: 'planned' },
      ],
    }));
  };

  /** @param {number} index */
  const removeScopeItem = index => {
    setDraft(prev => ({
      ...prev,
      scopeItems: prev.scopeItems.filter((/** @type {any} */ _, /** @type {number} */ idx) => idx !== index),
    }));
  };

  /** @param {any} event */
  const handleSubmit = async event => {
    event?.preventDefault?.();
    if (!String(draft.title ?? '').trim()) {
      setFormError('请填写需求标题');
      return;
    }
    const payload = buildBoardSavePayload(draft, board);
    const res = await onSave?.(payload);
    if (res && !res.ok) {
      setFormError(res.message || '保存失败');
    }
  };

  return (
    <form className="req-board-editor" data-testid="req-board-editor" onSubmit={handleSubmit}>
      <div className="req-board-editor-row">
        <TextInput
          label="标题"
          size="sm"
          width="100%"
          value={draft.title}
          placeholder="例如：订单详情页改版"
          onChange={(/** @type {string} */ value) => updateField('title', value)}
        />
        <TextInput
          label="迭代"
          size="sm"
          width="100%"
          value={draft.iteration}
          placeholder="例如：v0.18"
          onChange={(/** @type {string} */ value) => updateField('iteration', value)}
        />
      </div>

      <div className="req-board-section">
        <span className="req-board-section-title">阶段</span>
        <SegmentedControl
          size="sm"
          label="选择需求阶段"
          value={draft.stage}
          onChange={(/** @type {string} */ value) => updateField('stage', value)}
        >
          {STAGE_KEYS.map(key => (
            <SegmentedControlItem key={key} value={key} label={STAGE_LABELS[key].label} />
          ))}
        </SegmentedControl>
      </div>

      <TextArea
        label="概览正文（Markdown）"
        size="sm"
        width="100%"
        rows={10}
        value={draft.markdown}
        placeholder={'自由使用 Markdown 编排，参考范本：\n## 背景与目标\n- \n\n## 核心改动\n- \n\n## 关键流程与边界\n- \n\n## 验收重点\n- '}
        onChange={(/** @type {string} */ value) => updateField('markdown', value)}
      />

      <TextInput
        label="摘要"
        size="sm"
        width="100%"
        value={draft.summary}
        placeholder="一句话说明核心目标"
        onChange={(/** @type {string} */ value) => updateField('summary', value)}
      />

      <TextArea
        label="背景"
        size="sm"
        width="100%"
        rows={3}
        value={draft.background}
        placeholder="背景、痛点或关键约束"
        onChange={(/** @type {string} */ value) => updateField('background', value)}
      />

      <div className="req-board-section">
        <div className="req-board-item-head">
          <span className="req-board-section-title">范围</span>
          <Button
            size="sm"
            variant="ghost"
            label="添加范围"
            onClick={addScopeItem}
          />
        </div>
        {draft.scopeItems.map((/** @type {any} */ item, /** @type {number} */ idx) => (
          <div key={item.id ?? idx} className="req-board-editor-scope-item">
            <div className="req-board-editor-scope-head">
              <div className="req-board-editor-scope-input">
                <TextInput
                  label={`范围 ${idx + 1}`}
                  isLabelHidden
                  size="sm"
                  width="100%"
                  value={item.title}
                  placeholder="范围标题"
                  onChange={(/** @type {string} */ value) => updateScopeItem(idx, { title: value })}
                />
              </div>
              <Tooltip content="移除" placement="above" alignment="end" hasHoverIndication={false}>
                <IconButton
                  size="sm"
                  variant="ghost"
                  label="移除"
                  icon={<Glyph name="Trash2" size={14} />}
                  onClick={() => removeScopeItem(idx)}
                />
              </Tooltip>
            </div>
            <TextInput
              label={`范围说明 ${idx + 1}`}
              isLabelHidden
              size="sm"
              width="100%"
              value={item.summary}
              placeholder="简短说明（可选）"
              onChange={(/** @type {string} */ value) => updateScopeItem(idx, { summary: value })}
            />
            <SegmentedControl
              size="sm"
              label={`范围 ${idx + 1} 状态`}
              value={item.status || 'planned'}
              onChange={(/** @type {string} */ value) => updateScopeItem(idx, { status: value })}
            >
              {SCOPE_STATUS_KEYS.map(key => (
                <SegmentedControlItem key={key} value={key} label={SCOPE_STATUS_LABELS[key].label} />
              ))}
            </SegmentedControl>
          </div>
        ))}
      </div>

      {formError && <Badge variant="error" label={formError} role="alert" />}

      <div className="req-board-editor-actions">
        <Button size="sm" variant="ghost" label="取消" isDisabled={saving} onClick={onCancel} />
        <Button
          size="sm"
          variant="primary"
          type="submit"
          label={saving ? '保存中…' : '保存'}
          isDisabled={saving}
        />
      </div>
    </form>
  );
}
