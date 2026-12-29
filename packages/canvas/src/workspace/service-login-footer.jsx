// @ts-check
import React, { useEffect, useRef, useState } from 'react';
import { isValidServiceLoginPath } from '@miyoo/schema/service-login';
import { Button as RawButton, Text as RawText, TextInput as RawTextInput } from '../ui/controls';
import { Glyph as RawGlyph } from '../ui/icons';

const Button = /** @type {import('react').ComponentType<any>} */ (RawButton);
const Text = /** @type {import('react').ComponentType<any>} */ (RawText);
const TextInput = /** @type {import('react').ComponentType<any>} */ (RawTextInput);
const Glyph = /** @type {import('react').ComponentType<any>} */ (RawGlyph);

/**
 * 登录弹窗底部操作与折叠检测设置区。
 * @param {{
 *   service: any,
 *   latestRoute: string,
 *   onComplete: () => void,
 *   onSaveLoginConfig: (serviceId: string, patch: { loginPath?: string | null, loggedInCookie?: string | null }) => Promise<any>,
 * }} props
 */
export function ServiceLoginFooter({ service, latestRoute, onComplete, onSaveLoginConfig }) {
  const initialPathRef = useRef(service?.loginPath ?? '');
  initialPathRef.current = service?.loginPath ?? '';
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [draft, setDraft] = useState(() => ({ loginPath: service?.loginPath ?? '', cookieName: '', cookieDirty: false }));
  const [saveState, setSaveState] = useState({ saving: false, error: '' });

  useEffect(() => {
    setDraft({ loginPath: initialPathRef.current, cookieName: '', cookieDirty: false });
    setSaveState({ saving: false, error: '' });
    setSettingsOpen(false);
  }, [service?.id]);

  const canRememberCurrentRoute = Boolean(latestRoute)
    && !latestRoute.startsWith('/__miyoo/')
    && isValidServiceLoginPath(latestRoute)
    && latestRoute !== (service.loginPath ?? '');

  const runSave = async (/** @type {{ loginPath?: string | null, loggedInCookie?: string | null }} */ patch) => {
    if (saveState.saving) return;
    setSaveState({ saving: true, error: '' });
    try {
      const result = await onSaveLoginConfig(service.id, patch);
      if (!result?.ok) {
        setSaveState({ saving: false, error: result?.message || '保存失败，请检查配置格式' });
      } else {
        setDraft(prev => ({
          loginPath: Object.hasOwn(patch, 'loginPath') ? (patch.loginPath ?? '') : prev.loginPath,
          cookieName: Object.hasOwn(patch, 'loggedInCookie') ? '' : prev.cookieName,
          cookieDirty: Object.hasOwn(patch, 'loggedInCookie') ? false : prev.cookieDirty,
        }));
        setSaveState({ saving: false, error: '' });
        setSettingsOpen(false);
      }
    } catch (error) {
      setSaveState({ saving: false, error: error instanceof Error ? error.message : '保存失败' });
    }
  };

  const handleSubmitSettings = () => {
    const trimmedPath = draft.loginPath.trim();
    /** @type {{ loginPath?: string | null, loggedInCookie?: string | null }} */
    const patch = { loginPath: trimmedPath ? trimmedPath : null };
    if (draft.cookieDirty) {
      const trimmedCookie = draft.cookieName.trim();
      patch.loggedInCookie = trimmedCookie ? trimmedCookie : null;
    }
    void runSave(patch);
  };

  return (
    <div className="service-login-footer" data-testid="service-login-footer">
      <div className="service-login-footer-row">
        <Button size="sm" variant="ghost" label="已登录，刷新画板" data-testid="service-login-footer-refresh" onClick={onComplete} />
        <div className="service-login-footer-actions">
          {canRememberCurrentRoute && (
            <Button size="sm" variant="ghost" label="记住当前页为登录页" isDisabled={saveState.saving}
              data-testid="service-login-remember-route" onClick={() => void runSave({ loginPath: latestRoute })} />
          )}
          <Button size="sm" variant="ghost" label="登录检测设置" aria-expanded={settingsOpen}
            data-testid="service-login-settings-toggle" onClick={() => setSettingsOpen(open => !open)}>
            <Glyph name={settingsOpen ? 'ChevronDown' : 'ChevronRight'} />
            <span>登录检测设置</span>
          </Button>
        </div>
      </div>
      {settingsOpen && (
        <div className="service-login-settings-form" data-testid="service-login-settings-form">
          <div className="service-login-settings-row">
            <Text type="caption" color="tertiary">登录页路径（留空清除）</Text>
            <TextInput size="sm" label="登录页路径" isLabelHidden placeholder="/login 或 /#/login" value={draft.loginPath}
              onChange={(/** @type {any} */ val) => setDraft(prev => ({ ...prev, loginPath: typeof val === 'string' ? val : (val?.target?.value ?? '') }))}
              data-testid="service-login-path-input" />
          </div>
          <div className="service-login-settings-row">
            <Text type="caption" color="tertiary">
              {service.hasLoggedInCookieCheck ? '登录态 Cookie 名（已配置，留空保持不变）' : '登录态 Cookie 名（可选，仅填名称）'}
            </Text>
            <TextInput size="sm" label="登录态 Cookie 名" isLabelHidden placeholder="如 sid 或 token，禁填凭证值" value={draft.cookieName}
              onChange={(/** @type {any} */ val) => setDraft(prev => ({ ...prev, cookieDirty: true, cookieName: typeof val === 'string' ? val : (val?.target?.value ?? '') }))}
              data-testid="service-login-cookie-input" />
          </div>
          {saveState.error && (
            <div className="service-login-settings-error" role="alert" data-testid="service-login-settings-error">
              {saveState.error}
            </div>
          )}
          <div className="service-login-footer-row">
            <div className="service-login-footer-actions">
              <Button size="sm" variant="primary" label="保存设置" isLoading={saveState.saving}
                data-testid="service-login-settings-save" onClick={handleSubmitSettings} />
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
