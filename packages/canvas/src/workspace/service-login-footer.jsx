// @ts-check
import React, { useEffect, useRef, useState } from 'react';
import { isValidServiceLoginPath } from '@miyoo/schema/service-login';
import { Button as RawButton, Text as RawText, TextInput as RawTextInput } from '../ui/controls';
import { Glyph as RawGlyph, MorphGlyph as RawMorphGlyph } from '../ui/icons';
import { AnimatePresence, MOTION_DURATION, MOTION_EASE, motion } from '../ui/motion';

const Button = /** @type {import('react').ComponentType<any>} */ (RawButton);
const Text = /** @type {import('react').ComponentType<any>} */ (RawText);
const TextInput = /** @type {import('react').ComponentType<any>} */ (RawTextInput);
const Glyph = /** @type {import('react').ComponentType<any>} */ (RawGlyph);
const MorphGlyph = /** @type {import('react').ComponentType<any>} */ (RawMorphGlyph);

/** @param {{ error: string, saved: string }} saveState */
function renderLoginFeedback(saveState) {
  if (saveState.error) {
    return (
      <div className="service-login-feedback" role="alert" data-testid="service-login-settings-error">
        <span className="service-login-feedback-icon" data-tone="danger" aria-hidden="true">
          <Glyph name="CircleAlert" size={14} />
        </span>
        <Text type="caption" color="secondary" className="service-login-feedback-text">{saveState.error}</Text>
      </div>
    );
  }
  if (saveState.saved) {
    return (
      <div className="service-login-feedback" role="status" data-testid="service-login-settings-saved">
        <span className="service-login-feedback-icon" data-tone="success" aria-hidden="true">
          <Glyph name="CircleCheck" size={14} />
        </span>
        <Text type="caption" color="secondary" className="service-login-feedback-text">{saveState.saved}</Text>
      </div>
    );
  }
  return null;
}

/**
 * @param {{
 *   latestRoute: string,
 *   saving: boolean,
 *   onRemember: () => void,
 * }} params
 */
function renderRememberBanner({ latestRoute, saving, onRemember }) {
  return (
    <div className="service-login-remember-banner" data-testid="service-login-remember-banner">
      <div className="service-login-remember-meta">
        <Glyph name="Compass" size={14} className="service-login-remember-icon" />
        <Text type="caption" color="secondary" className="service-login-remember-path" maxLines={1} title={latestRoute}>
          当前页 {latestRoute}
        </Text>
      </div>
      <Button size="sm" variant="secondary" label="记住当前页为登录页" isDisabled={saving}
        data-testid="service-login-remember-route" onClick={onRemember} />
    </div>
  );
}

/**
 * @param {{
 *   service: any,
 *   draft: { loginPath: string, cookieName: string, cookieDirty: boolean },
 *   saving: boolean,
 *   feedbackNode: any,
 *   onKeyDown: (event: any) => void,
 *   onPathChange: (val: any) => void,
 *   onCookieChange: (val: any) => void,
 *   onSubmit: () => void,
 * }} params
 */
function renderSettingsForm({ service, draft, saving, feedbackNode, onKeyDown, onPathChange, onCookieChange, onSubmit }) {
  return (
    <div className="service-login-settings-form" data-testid="service-login-settings-form">
      <div className="service-login-settings-row">
        <Text type="caption" color="secondary" className="service-login-field-label">登录页路径</Text>
        <TextInput size="sm" width="100%" label="登录页路径" isLabelHidden
          placeholder="/login 或 /#/login（留空清除）" value={draft.loginPath}
          onKeyDown={onKeyDown} onChange={onPathChange} data-testid="service-login-path-input" />
      </div>
      <div className="service-login-settings-row">
        <Text type="caption" color="secondary" className="service-login-field-label">登录态 Cookie</Text>
        <TextInput size="sm" width="100%" label="登录态 Cookie 名" isLabelHidden
          placeholder={service.hasLoggedInCookieCheck ? '已配置，留空保持不变' : '可选，如 sid（仅填名称）'}
          value={draft.cookieName} onKeyDown={onKeyDown} onChange={onCookieChange}
          data-testid="service-login-cookie-input" />
      </div>
      <div className="service-login-settings-footer">
        {feedbackNode}
        <Button size="sm" variant="primary" className="service-login-settings-save" label="保存设置"
          isLoading={saving} data-testid="service-login-settings-save" onClick={onSubmit} />
      </div>
    </div>
  );
}

/**
 * 登录弹窗底部轻横幅与可折叠登录检测设置区
 * @param {{
 *   service: any,
 *   latestRoute: string,
 *   reduced?: boolean,
 *   canSaveConfig?: boolean,
 *   onComplete: () => void,
 *   onSaveLoginConfig?: ((serviceId: string, patch: { loginPath?: string | null, loggedInCookie?: string | null }) => Promise<any>) | null,
 * }} props
 */
export function ServiceLoginFooter({ service, latestRoute, reduced = false, canSaveConfig = true, onComplete, onSaveLoginConfig = null }) {
  const initialPathRef = useRef(service?.loginPath ?? '');
  initialPathRef.current = service?.loginPath ?? '';
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [draft, setDraft] = useState(() => ({ loginPath: service?.loginPath ?? '', cookieName: '', cookieDirty: false }));
  const [saveState, setSaveState] = useState({ saving: false, error: '', saved: '' });

  useEffect(() => {
    setDraft({ loginPath: initialPathRef.current, cookieName: '', cookieDirty: false });
    setSaveState({ saving: false, error: '', saved: '' });
    setSettingsOpen(false);
  }, [service?.id]);

  useEffect(() => {
    if (!saveState.saved) return undefined;
    const timer = setTimeout(() => {
      setSaveState(prev => (prev.saved ? { ...prev, saved: '' } : prev));
    }, 2600);
    return () => clearTimeout(timer);
  }, [saveState.saved]);

  const showConfig = canSaveConfig && typeof onSaveLoginConfig === 'function';
  const canRememberCurrentRoute = showConfig
    && Boolean(latestRoute)
    && !latestRoute.startsWith('/__miyoo/')
    && isValidServiceLoginPath(latestRoute)
    && latestRoute !== (service.loginPath ?? '');

  const runSave = async (
    /** @type {{ loginPath?: string | null, loggedInCookie?: string | null }} */ patch,
    /** @type {{ savedText?: string }} */ options = {},
  ) => {
    if (saveState.saving || !onSaveLoginConfig) return;
    setSaveState({ saving: true, error: '', saved: '' });
    try {
      const result = await onSaveLoginConfig(service.id, patch);
      if (!result?.ok) {
        setSaveState({ saving: false, error: result?.message || '保存失败，请检查输入格式', saved: '' });
      } else {
        setDraft(prev => ({
          loginPath: Object.hasOwn(patch, 'loginPath') ? (patch.loginPath ?? '') : prev.loginPath,
          cookieName: Object.hasOwn(patch, 'loggedInCookie') ? '' : prev.cookieName,
          cookieDirty: Object.hasOwn(patch, 'loggedInCookie') ? false : prev.cookieDirty,
        }));
        setSaveState({ saving: false, error: '', saved: options.savedText ?? '已保存登录检测设置' });
        setSettingsOpen(false);
      }
    } catch (error) {
      setSaveState({ saving: false, error: error instanceof Error ? error.message : '保存失败', saved: '' });
    }
  };

  const handleSubmitSettings = () => {
    const trimmedPath = draft.loginPath.trim();
    if (trimmedPath && !isValidServiceLoginPath(trimmedPath)) {
      setSaveState({ saving: false, error: '登录页路径需以 / 开头，不能包含域名或空格', saved: '' });
      return;
    }
    /** @type {{ loginPath?: string | null, loggedInCookie?: string | null }} */
    const patch = { loginPath: trimmedPath ? trimmedPath : null };
    if (draft.cookieDirty) {
      const trimmedCookie = draft.cookieName.trim();
      patch.loggedInCookie = trimmedCookie ? trimmedCookie : null;
    }
    void runSave(patch, { savedText: '已保存登录检测设置' });
  };

  const handleInputKeyDown = (/** @type {any} */ event) => {
    if (event?.key === 'Enter' && !event.isComposing) {
      event.preventDefault?.();
      handleSubmitSettings();
    }
  };

  const clearFeedbackIfNeeded = () => {
    if (saveState.error || saveState.saved) setSaveState(prev => ({ ...prev, error: '', saved: '' }));
  };

  const collapseTransition = reduced
    ? { duration: MOTION_DURATION.reduced }
    : { duration: MOTION_DURATION.base, ease: MOTION_EASE.inOut };
  const feedbackNode = renderLoginFeedback(saveState);

  return (
    <div className="service-login-footer" data-testid="service-login-footer">
      {canRememberCurrentRoute && renderRememberBanner({
        latestRoute,
        saving: saveState.saving,
        onRemember: () => void runSave({ loginPath: latestRoute }, { savedText: `已记住 ${latestRoute} 为登录页` }),
      })}
      <div className="service-login-footer-row" data-align={showConfig ? undefined : 'end'}>
        {showConfig && (
          <Button size="sm" variant="ghost" className="service-login-settings-toggle" label="登录检测设置"
            aria-expanded={settingsOpen} data-testid="service-login-settings-toggle"
            endContent={<MorphGlyph kind="disclosure" name={settingsOpen ? 'ChevronDown' : 'ChevronRight'} size={14} />}
            onClick={() => setSettingsOpen(open => !open)} />
        )}
        <Button size="sm" variant="secondary" label="已登录，刷新画板" icon={<Glyph name="Check" size={14} />}
          data-testid="service-login-footer-refresh" onClick={onComplete} />
      </div>
      {showConfig && !settingsOpen && feedbackNode}
      {showConfig && (
        <AnimatePresence initial={false}>
          {settingsOpen && (
            <motion.div
              key="service-login-settings"
              className="service-login-settings-collapse"
              initial={reduced ? { opacity: 0 } : { height: 0, opacity: 0 }}
              animate={reduced ? { opacity: 1 } : { height: 'auto', opacity: 1 }}
              exit={reduced ? { opacity: 0 } : { height: 0, opacity: 0 }}
              transition={collapseTransition}
            >
              {renderSettingsForm({
                service,
                draft,
                saving: saveState.saving,
                feedbackNode,
                onKeyDown: handleInputKeyDown,
                onPathChange: val => {
                  clearFeedbackIfNeeded();
                  setDraft(prev => ({ ...prev, loginPath: typeof val === 'string' ? val : (val?.target?.value ?? '') }));
                },
                onCookieChange: val => {
                  clearFeedbackIfNeeded();
                  setDraft(prev => ({ ...prev, cookieDirty: true, cookieName: typeof val === 'string' ? val : (val?.target?.value ?? '') }));
                },
                onSubmit: handleSubmitSettings,
              })}
            </motion.div>
          )}
        </AnimatePresence>
      )}
    </div>
  );
}
