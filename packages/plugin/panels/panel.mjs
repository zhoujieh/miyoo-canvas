// @ts-check
import {
  CHANGELOG_URL,
  CONNECT_AI_PROMPT,
  INSTALL_PLUGIN_PROMPT,
  PREPARE_SURFACES_PROMPT,
  SURFACE_LABELS,
  WEBSITE_URL,
  countReadySurfaces,
  escapeHtml,
  renderPanelHtml,
  splitServiceLabelAndPort,
} from './panel-render.mjs';

export {
  CHANGELOG_URL,
  CONNECT_AI_PROMPT,
  INSTALL_PLUGIN_PROMPT,
  PREPARE_SURFACES_PROMPT,
  SURFACE_LABELS,
  WEBSITE_URL,
  countReadySurfaces,
  escapeHtml,
  renderPanelHtml,
  splitServiceLabelAndPort,
};

const ALLOWED_EXTERNAL_URLS = new Set([WEBSITE_URL, CHANGELOG_URL]);

/**
 * Open an allowed external URL in the user's system browser via Orca's native frame API.
 * @param {string} url
 * @param {any} [orcaApi]
 * @param {(url: string, target?: string, features?: string) => unknown} [fallbackOpen]
 * @returns {Promise<{ opened: boolean, reason?: string }>}
 */
export async function openExternalUrl(
  url,
  orcaApi = /** @type {any} */ (globalThis).orca,
  fallbackOpen = typeof window !== 'undefined' && typeof window.open === 'function' ? window.open.bind(window) : undefined,
) {
  if (!ALLOWED_EXTERNAL_URLS.has(url)) {
    throw new Error(`不允许打开未登记的外部链接：${url}`);
  }
  if (orcaApi?.shell && typeof orcaApi.shell.openExternal === 'function') {
    const res = await orcaApi.shell.openExternal(url);
    if (res && res.opened === false && res.reason && res.reason !== 'cancelled') {
      throw new Error('无法在系统浏览器中打开链接，请稍后重试');
    }
    return { opened: Boolean(res?.opened ?? true), reason: res?.reason };
  }
  if (typeof fallbackOpen === 'function') {
    fallbackOpen(url, '_blank', 'noopener,noreferrer');
    return { opened: true };
  }
  throw new Error('当前环境不支持打开外部链接');
}

/**
 * Mount interactive HTML panel inside Orca frame.
 */
function mountPanel() {
  const root = document.getElementById('app');
  const orcaApi = /** @type {any} */ (globalThis).orca;
  if (!root || !orcaApi?.plugin) return;

  const model = {
    loading: true,
    state: /** @type {any} */ (null),
    busy: false,
    actionError: /** @type {string | null} */ (null),
    localReceipt: /** @type {any} */ (null),
    copiedPrompt: /** @type {string | null} */ (null),
    envReport: /** @type {any} */ (null),
    envChecking: false,
    activeTab: /** @type {'projects' | 'env' | 'version'} */ ('projects'),
    logoSrc: new URL('../assets/icon-512.png', import.meta.url).href,
  };

  if (location.pathname.includes('/packages/plugin/panels/')) {
    model.logoSrc = new URL('../../../assets/icon-512.png', import.meta.url).href;
  }

  /** @type {ReturnType<typeof setTimeout> | null} */
  let copiedResetTimer = null;
  function clearCopiedTimer() {
    if (copiedResetTimer !== null) {
      clearTimeout(copiedResetTimer);
      copiedResetTimer = null;
    }
  }

  function render() {
    if (!root) return;
    root.innerHTML = renderPanelHtml(model);
  }

  async function refreshState() {
    const next = await orcaApi.plugin.request('miyoo.getState');
    model.state = next;
    if (next && typeof next === 'object') model.localReceipt = null;
    model.actionError = null;
    render();
    return next;
  }

  /** @param {() => Promise<void>} fn */
  async function runAction(fn) {
    if (model.busy) return;
    model.busy = true;
    model.actionError = null;
    render();
    try {
      await fn();
    } catch (err) {
      model.actionError = err instanceof Error ? err.message : String(err);
    } finally {
      model.busy = false;
      render();
    }
  }

  /** @param {'miyoo.openOrcaTab' | 'miyoo.openSystem'} requestName */
  async function handleOpenCanvas(requestName) {
    const res = await orcaApi.plugin.request(requestName);
    if (!res || res.ok === false) throw new Error(res?.error || '打开画布失败，请检查本地画布服务状态后重试');
    await refreshState().catch(() => null);
  }

  /** @param {number} index */
  async function handleOpenProjectByIndex(index) {
    const server = model.state?.server || {};
    const projects = Array.isArray(server.projects) ? server.projects : [];
    const activeSlug = server.slug || projects[0]?.slug || null;
    const listed = server.ok && activeSlug ? projects.filter((p) => p.slug !== activeSlug) : projects;
    const proj = listed[index];
    if (!proj) return;
    const res = await orcaApi.plugin.request('miyoo.openProject', {
      slug: proj.slug,
      projectDir: proj.projectDir,
      target: 'orca',
    });
    if (!res || res.ok === false) throw new Error(res?.error || '切换项目画布失败，请稍后重试');
    await refreshState().catch(() => null);
  }

  async function handleRestartServer() {
    const res = await orcaApi.plugin.request('miyoo.restartServer');
    if (res?.state && typeof res.state === 'object') model.state = res.state;
    if (!res || res.ok === false) throw new Error(res?.error || '重启本地画布服务失败，请稍后重试');
    model.actionError = null;
  }

  async function handleCheckEnvironment() {
    if (model.envChecking) return;
    model.envChecking = true;
    model.actionError = null;
    render();
    try {
      const res = await orcaApi.plugin.request('miyoo.checkEnvironment');
      if (!res || !res.surfaces) throw new Error('环境体检未返回有效结果，请稍后重试');
      model.envReport = res;
    } catch (err) {
      model.actionError = err instanceof Error ? err.message : String(err);
    } finally {
      model.envChecking = false;
      render();
    }
  }

  async function handleRunUpdate() {
    const targetVersion = model.state?.remote?.latestVersion;
    try {
      const res = await orcaApi.plugin.request('miyoo.runUpdate', { targetVersion });
      model.localReceipt = res;
      await refreshState();
    } catch (err) {
      let recovered = false;
      for (let attempt = 0; attempt < 3; attempt++) {
        await new Promise((resolve) => setTimeout(resolve, 1500));
        try {
          const next = await refreshState();
          if (next?.receipt?.status === 'succeeded' || next?.receipt?.status === 'running' || next?.updating || next?.receipt) {
            recovered = true;
            break;
          }
        } catch {
          // Worker may still be restarting
        }
      }
      if (!recovered) throw err;
    }
  }

  /** @param {string} text */
  async function copyText(text) {
    if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      try {
        await navigator.clipboard.writeText(text);
        return;
      } catch {
        // Fall back to worker clipboard helper
      }
    }
    const res = await orcaApi.plugin.request('miyoo.copyText', { text });
    if (!res || res.ok === false) throw new Error(res?.error || '复制失败，请手动复制内容');
  }

  /** @param {string} target */
  async function handleCopyTarget(target) {
    const server = model.state?.server || {};
    const projects = Array.isArray(server.projects) ? server.projects : [];
    const activeSlug = server.slug || projects[0]?.slug || null;
    const baseOrigin = String(server.origin || '').replace(/\/+$/, '');
    const activeProjectUrl = activeSlug ? `${baseOrigin}/${activeSlug}/` : `${baseOrigin}/`;

    const textMap = {
      url: activeProjectUrl,
      connect: CONNECT_AI_PROMPT,
      prepare: PREPARE_SURFACES_PROMPT,
      install: INSTALL_PLUGIN_PROMPT,
    };
    const text = textMap[/** @type {keyof typeof textMap} */ (target)];
    if (!text) return;

    model.actionError = null;
    try {
      await copyText(text);
      model.copiedPrompt = target;
      render();
      clearCopiedTimer();
      copiedResetTimer = setTimeout(() => {
        copiedResetTimer = null;
        model.copiedPrompt = null;
        render();
      }, 2000);
    } catch (err) {
      model.actionError = err instanceof Error ? err.message : String(err);
      render();
    }
  }

  root.addEventListener('click', (event) => {
    const targetEl = /** @type {HTMLElement | null} */ (event.target);
    const btn = targetEl?.closest?.('[data-action]');
    if (!btn || /** @type {HTMLButtonElement} */ (btn).disabled) return;
    const action = btn.getAttribute('data-action');
    if (action === 'refresh') {
      void runAction(async () => { await refreshState(); });
    } else if (action === 'restart-server') {
      void runAction(handleRestartServer);
    } else if (action === 'open-orca') {
      void runAction(async () => { await handleOpenCanvas('miyoo.openOrcaTab'); });
    } else if (action === 'open-system') {
      void runAction(async () => { await handleOpenCanvas('miyoo.openSystem'); });
    } else if (action === 'open-project') {
      const idx = Number(btn.getAttribute('data-project-index'));
      if (Number.isInteger(idx) && idx >= 0) {
        void runAction(async () => { await handleOpenProjectByIndex(idx); });
      }
    } else if (action === 'copy') {
      const copyTarget = btn.getAttribute('data-target') || '';
      void handleCopyTarget(copyTarget);
    } else if (action === 'switch-tab') {
      const tab = btn.getAttribute('data-tab');
      if (tab === 'projects' || tab === 'env' || tab === 'version') {
        model.activeTab = tab;
        render();
      }
    } else if (action === 'check-env') {
      void handleCheckEnvironment();
    } else if (action === 'check-update') {
      void runAction(async () => {
        model.state = await orcaApi.plugin.request('miyoo.checkUpdate');
      });
    } else if (action === 'run-update') {
      void runAction(handleRunUpdate);
    } else if (action === 'open-external') {
      const url = btn.getAttribute('data-url') || '';
      void openExternalUrl(url, orcaApi).catch((err) => {
        model.actionError = err instanceof Error ? err.message : String(err);
        render();
      });
    }
  });

  if (typeof orcaApi.on === 'function') {
    orcaApi.on('theme', () => {
      // Orca updates --orca-* CSS variables and html.light/html.dark in place
    });
  }

  if (typeof orcaApi.plugin.on === 'function') {
    orcaApi.plugin.on('miyoo.stateChanged', (/** @type {any} */ payload) => {
      if (payload && typeof payload === 'object') {
        model.state = payload;
        if (payload.receipt || !payload.updating) model.localReceipt = null;
        model.loading = false;
        render();
      }
    });
  }

  render();
  void refreshState()
    .catch((err) => {
      model.actionError = err instanceof Error ? err.message : String(err);
    })
    .finally(() => {
      model.loading = false;
      render();
    });
}

if (typeof document !== 'undefined' && typeof globalThis !== 'undefined' && 'orca' in globalThis) {
  mountPanel();
}
