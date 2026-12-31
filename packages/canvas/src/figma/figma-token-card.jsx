// @ts-check
import React, { useCallback, useEffect, useState } from 'react';
import { Badge, Button, Text, TextInput } from '../ui/controls';
import { Glyph } from '../ui/icons';
import { clearFigmaToken, getFigmaTokenStatus, saveFigmaToken } from './figma-api-client.mjs';
import './figma.css';

/**
 * Figma Token 连接状态头与操作区
 * @param {{
 *   status: any,
 *   loading: boolean,
 *   configured: boolean,
 *   editing: boolean,
 *   clearing: boolean,
 *   onStartEdit: () => void,
 *   onClear: () => void,
 * }} props
 */
function FigmaTokenHeader({ status, loading, configured, editing, clearing, onStartEdit, onClear }) {
  const sourceLabel = status?.source === 'env' ? '环境变量' : '本地配置';
  return (
    <div className="figma-token-header">
      <div className="figma-token-identity">
        <span className={configured ? 'figma-token-icon-ok' : 'figma-token-icon-idle'} aria-hidden="true">
          <Glyph name={configured ? 'CircleCheck' : 'KeyRound'} size={16} />
        </span>
        <div className="figma-token-meta">
          <Text size="sm" weight="medium">
            {loading
              ? '正在检查 Figma 连接状态'
              : (configured ? (status?.handle || '已连接 Figma') : '连接 Figma 账号')}
          </Text>
          {configured && status?.maskedHint && (
            <span className="figma-token-masked" data-testid="figma-token-masked">
              {status.maskedHint}
            </span>
          )}
        </div>
      </div>
      {configured && (
        <div className="figma-token-actions">
          <Badge variant="neutral" label={sourceLabel} />
          {!editing && (
            <Button
              size="sm"
              variant="ghost"
              label="更换"
              data-testid="figma-token-replace"
              onClick={onStartEdit}
            />
          )}
          {status?.source !== 'env' && (
            <Button
              size="sm"
              variant="ghost"
              label="清除"
              isLoading={clearing}
              data-testid="figma-token-clear"
              onClick={onClear}
            />
          )}
        </div>
      )}
    </div>
  );
}

/**
 * Figma Token 输入与保存表单
 * @param {{
 *   configured: boolean,
 *   tokenInput: string,
 *   saving: boolean,
 *   onInputChange: (value: string) => void,
 *   onSave: () => void,
 *   onCancel: () => void,
 * }} props
 */
function FigmaTokenForm({ configured, tokenInput, saving, onInputChange, onSave, onCancel }) {
  return (
    <>
      <div className="figma-token-form">
        <div className="figma-token-input-wrap">
          <TextInput
            size="sm"
            width="100%"
            type="password"
            label="Figma Personal Access Token"
            isLabelHidden
            autoComplete="off"
            placeholder="粘贴 figd_ 开头的 Personal Access Token"
            value={tokenInput}
            onChange={onInputChange}
            onKeyDown={(/** @type {KeyboardEvent} */ event) => {
              if (event.key === 'Enter' && !saving) {
                event.preventDefault();
                onSave();
              }
            }}
            data-testid="figma-token-input"
          />
        </div>
        <Button
          size="sm"
          variant="primary"
          label="验证并保存"
          isLoading={saving}
          data-testid="figma-token-save"
          onClick={onSave}
        />
        {configured && (
          <Button size="sm" variant="ghost" label="取消" onClick={onCancel} />
        )}
      </div>
      <p className="figma-token-hint">
        打开 Figma → Settings → Security → Personal access tokens 生成令牌（仅需只读权限 file_content:read）
      </p>
    </>
  );
}

/**
 * Figma Personal Access Token 连接与引导卡片（同时适配全局设置与导入弹窗内嵌态）
 * @param {{
 *   compact?: boolean,
 *   onConfigured?: ((status: any) => void) | null,
 * }} props
 */
export function FigmaTokenCard({ compact = false, onConfigured = null }) {
  const [state, setState] = useState(/** @type {{
    status: any,
    loading: boolean,
    editing: boolean,
    tokenInput: string,
    busy: null | 'saving' | 'clearing',
    error: string,
  }} */ ({
    status: null,
    loading: true,
    editing: false,
    tokenInput: '',
    busy: null,
    error: '',
  }));

  const loadStatus = useCallback(async () => {
    setState(prev => ({ ...prev, loading: true, error: '' }));
    try {
      const result = await getFigmaTokenStatus();
      setState(prev => ({ ...prev, status: result, editing: !result?.configured, loading: false }));
      return result;
    } catch (/** @type {any} */ err) {
      setState(prev => ({ ...prev, error: err?.message || '无法读取 Figma 连接状态', loading: false }));
      return null;
    }
  }, []);

  useEffect(() => {
    let active = true;
    void loadStatus().then(result => {
      if (active && result?.configured) onConfigured?.(result);
    });
    return () => { active = false; };
  }, [loadStatus, onConfigured]);

  const handleSave = useCallback(async () => {
    const trimmed = state.tokenInput.trim();
    if (!trimmed) {
      setState(prev => ({ ...prev, error: '请先输入 Figma Personal Access Token' }));
      return;
    }
    setState(prev => ({ ...prev, busy: 'saving', error: '' }));
    try {
      const result = await saveFigmaToken(trimmed);
      setState(prev => ({ ...prev, status: result, tokenInput: '', editing: false, busy: null }));
      onConfigured?.(result);
    } catch (/** @type {any} */ err) {
      setState(prev => ({ ...prev, error: err?.message || 'Token 验证失败，请检查权限与有效期', busy: null }));
    }
  }, [state.tokenInput, onConfigured]);

  const handleClear = useCallback(async () => {
    setState(prev => ({ ...prev, busy: 'clearing', error: '' }));
    try {
      const result = await clearFigmaToken();
      setState(prev => ({ ...prev, status: result, tokenInput: '', editing: !result?.configured, busy: null }));
      onConfigured?.(result);
    } catch (/** @type {any} */ err) {
      setState(prev => ({ ...prev, error: err?.message || '清除 Figma Token 失败', busy: null }));
    }
  }, [onConfigured]);

  const configured = Boolean(state.status?.configured);
  const showForm = !configured || state.editing;

  return (
    <div
      className={['ui-card figma-token-card', compact && 'figma-token-card--compact'].filter(Boolean).join(' ')}
      data-testid="figma-token-card"
      data-configured={configured ? 'true' : 'false'}
    >
      <FigmaTokenHeader
        status={state.status}
        loading={state.loading}
        configured={configured}
        editing={state.editing}
        clearing={state.busy === 'clearing'}
        onStartEdit={() => setState(prev => ({ ...prev, editing: true, error: '' }))}
        onClear={() => { void handleClear(); }}
      />
      {!state.loading && showForm && (
        <FigmaTokenForm
          configured={configured}
          tokenInput={state.tokenInput}
          saving={state.busy === 'saving'}
          onInputChange={(/** @type {string} */ value) => setState(prev => ({ ...prev, tokenInput: value, error: '' }))}
          onSave={() => { void handleSave(); }}
          onCancel={() => setState(prev => ({ ...prev, editing: false, tokenInput: '', error: '' }))}
        />
      )}
      {state.error && (
        <p className="figma-dialog-error" role="alert" data-testid="figma-token-error">{state.error}</p>
      )}
    </div>
  );
}
