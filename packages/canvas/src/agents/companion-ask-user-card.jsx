// @ts-check
import React, { useState } from 'react';
import { Button, Text, TextInput } from '../ui/controls';
import { companionStreamStore } from './companion-stream-store.mjs';

/**
 * 画布内 `miyoo_ask_user` SSE 拍板选项卡片：
 * 支持单选、多选与自定义回复文本，经 POST /api/ask-user/:id/answer 实时回传 Agent。
 */
export function CompanionAskUserCard(/** @type {any} */ { ask, store = companionStreamStore, onAnswered = null }) {
  const [selectedIds, setSelectedIds] = useState(/** @type {any[]} */ ([]));
  const [customText, setCustomText] = useState('');

  if (!ask?.askId) return null;

  const isPending = ask.status === 'pending';
  const isSubmitting = Boolean(ask.submitting);
  const canSubmit = isPending && !isSubmitting && (selectedIds.length > 0 || Boolean(customText.trim()));

  const toggleOption = (/** @type {any} */ optionId) => {
    if (!isPending || isSubmitting) return;
    if (ask.multiSelect) {
      setSelectedIds(prev => (prev.includes(optionId) ? prev.filter(id => id !== optionId) : [...prev, optionId]));
    } else {
      setSelectedIds(prev => (prev[0] === optionId ? [] : [optionId]));
    }
  };

  const handleSubmit = async () => {
    if (!canSubmit) return;
    const res = await store.submitAskUserAnswer(ask.askId, {
      selectedIds,
      customText: customText.trim(),
    });
    if (res?.ok) onAnswered?.(ask.askId, res);
  };

  const handleCancel = async () => {
    if (!isPending || isSubmitting) return;
    const res = await store.submitAskUserAnswer(ask.askId, { cancelled: true });
    if (res?.ok) onAnswered?.(ask.askId, res);
  };

  return (
    <section
      className="companion-ask-card"
      data-testid="companion-ask-user-card"
      data-ask-id={ask.askId}
      data-ask-status={ask.status}
      aria-label="待拍板确认"
    >
      <Text size="sm" weight="semibold">{ask.question}</Text>
      {isPending ? (
        <>
          <div className="companion-ask-options" role={ask.multiSelect ? 'group' : 'radiogroup'}>
            {(ask.options ?? []).map((/** @type {any} */ option) => {
              const selected = selectedIds.includes(option.id);
              return (
                <button
                  key={option.id}
                  type="button"
                  className="companion-ask-option"
                  data-selected={selected || undefined}
                  data-option-id={option.id}
                  disabled={isSubmitting}
                  onClick={() => toggleOption(option.id)}
                >
                  <Text size="sm" weight="semibold">{option.label}</Text>
                  {option.description && <Text type="caption" color="secondary">{option.description}</Text>}
                </button>
              );
            })}
          </div>
          {ask.allowCustom !== false && (
            <TextInput
              size="sm"
              label="补充说明"
              isLabelHidden
              placeholder="或输入自定义拍板说明…"
              value={customText}
              isDisabled={isSubmitting}
              onChange={(/** @type {any} */ value) => setCustomText(typeof value === 'string' ? value : (value?.target?.value ?? ''))}
            />
          )}
          {ask.error && <Text type="caption" color="danger" role="alert">{ask.error}</Text>}
          <div className="companion-ask-footer">
            <Button size="sm" variant="ghost" label="跳过" isDisabled={isSubmitting} onClick={() => { void handleCancel(); }} />
            <Button
              size="sm"
              variant="primary"
              label="确认拍板"
              data-testid="companion-ask-submit"
              isLoading={isSubmitting}
              isDisabled={!canSubmit}
              onClick={() => { void handleSubmit(); }}
            />
          </div>
        </>
      ) : (
        <Text type="caption" color="secondary">
          {ask.status === 'answered'
            ? `已拍板：${[...(ask.selectedLabels ?? []), ask.customText].filter(Boolean).join(' · ') || '已确认'}`
            : ask.status === 'cancelled'
              ? '已跳过此拍板'
              : '该拍板已超时结束'}
        </Text>
      )}
    </section>
  );
}
