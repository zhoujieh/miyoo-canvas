const PHISHING_COPY = Object.freeze({
  'scenario-only': Object.freeze({
    mode: 'scenario-only',
    persistentBanner: false,
    bannerText: '',
    passwordFocusText: '已预配测试号，请勿输入真实密码',
  }),
  'visitor-login': Object.freeze({
    mode: 'visitor-login',
    persistentBanner: true,
    bannerText: '公网评审代理中，请勿输入真实密码',
    passwordFocusText: '公网评审代理中，请勿输入真实密码',
  }),
  none: Object.freeze({
    mode: 'none',
    persistentBanner: false,
    bannerText: '',
    passwordFocusText: '公网评审代理中，请勿输入真实密码',
  }),
});

/**
 * 按公网代理 credentialMode 返回防钓鱼轻提示文案；本机模式或未知模式返回 null。
 */
export function getPhishingHintCopy(mode) {
  if (typeof mode !== 'string' || !Object.prototype.hasOwnProperty.call(PHISHING_COPY, mode)) {
    return null;
  }
  return PHISHING_COPY[mode];
}

function isPasswordInput(target) {
  if (!target || typeof target !== 'object') return false;
  const tag = String(target.tagName ?? target.localName ?? '').toLowerCase();
  if (tag !== 'input') return false;
  const type = String(target.type ?? target.getAttribute?.('type') ?? '').trim().toLowerCase();
  return type === 'password';
}

function applyStyles(el, styles) {
  if (!el?.style) return;
  for (const [key, value] of Object.entries(styles)) {
    if (typeof el.style.setProperty === 'function') el.style.setProperty(key, value);
    else el.style[key] = value;
  }
}

function createOverlayNode(doc, { attrName, role, live, text, styles }) {
  const el = doc.createElement('div');
  el.setAttribute('data-miyoo-overlay', 'phishing-hint');
  el.setAttribute(attrName, 'true');
  el.setAttribute('role', role);
  if (live) el.setAttribute('aria-live', live);
  el.textContent = text;
  applyStyles(el, styles);
  return el;
}

const BANNER_STYLES = {
  position: 'fixed',
  top: '0',
  left: '0',
  right: '0',
  'z-index': '2147483646',
  padding: '6px 12px',
  'font-family': '-apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif',
  'font-size': '12px',
  'line-height': '1.4',
  'text-align': 'center',
  color: '#7a4f01',
  background: '#fff7e0',
  'border-bottom': '1px solid #f0c36d',
  'pointer-events': 'none',
  'box-sizing': 'border-box',
};

const TOAST_STYLES = {
  position: 'fixed',
  top: '10px',
  left: '50%',
  transform: 'translateX(-50%)',
  'z-index': '2147483647',
  padding: '6px 12px',
  'border-radius': '999px',
  'font-family': '-apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif',
  'font-size': '12px',
  'line-height': '1.4',
  'white-space': 'nowrap',
  color: '#7a4f01',
  background: '#fff7e0',
  border: '1px solid #f0c36d',
  'box-shadow': '0 4px 12px rgba(0, 0, 0, 0.12)',
  'pointer-events': 'none',
};

/**
 * 仅在 public-review 模式下安装代理页防钓鱼轻提示：
 * - visitor-login：顶部常驻轻提示条；
 * - 全部公网代理模式：检测到 <input type="password"> 聚焦时显示轻提示；
 * - 本机模式（mode 为空/非法）：完全不安装任何节点或监听器。
 */
export function installPhishingHint(doc, mode) {
  const copy = getPhishingHintCopy(mode);
  const root = doc?.documentElement;
  if (!doc || !root || !copy) {
    return { installed: false, mode: null, copy: null, destroy() {} };
  }
  if (root.hasAttribute?.('data-miyoo-phishing-hint')) {
    return { installed: false, mode: copy.mode, copy, destroy() {} };
  }
  root.setAttribute?.('data-miyoo-phishing-hint', copy.mode);

  let bannerEl = null;
  let toastEl = null;
  let destroyed = false;

  const mountRoot = () => doc.body ?? doc.documentElement;
  const ensureBanner = () => {
    if (destroyed || !copy.persistentBanner || bannerEl) return;
    const host = mountRoot();
    if (!host) return;
    bannerEl = createOverlayNode(doc, {
      attrName: 'data-miyoo-phishing-banner',
      role: 'note',
      live: null,
      text: copy.bannerText,
      styles: BANNER_STYLES,
    });
    host.appendChild(bannerEl);
  };

  const showToast = () => {
    if (destroyed) return;
    const host = mountRoot();
    if (!host) return;
    if (!toastEl) {
      toastEl = createOverlayNode(doc, {
        attrName: 'data-miyoo-phishing-toast',
        role: 'status',
        live: 'polite',
        text: copy.passwordFocusText,
        styles: copy.persistentBanner ? { ...TOAST_STYLES, top: '38px' } : TOAST_STYLES,
      });
      host.appendChild(toastEl);
    } else if (toastEl.style) {
      toastEl.style.display = 'block';
    }
  };

  const hideToast = () => {
    if (toastEl?.style) {
      toastEl.style.display = 'none';
    }
  };

  const onFocusIn = event => {
    if (isPasswordInput(event?.target)) showToast();
  };
  const onFocusOut = event => {
    if (isPasswordInput(event?.target)) hideToast();
  };
  const onReady = () => {
    ensureBanner();
  };

  if (copy.persistentBanner) {
    if (doc.body || doc.readyState === 'interactive' || doc.readyState === 'complete') {
      ensureBanner();
    } else {
      doc.addEventListener?.('DOMContentLoaded', onReady, { once: true });
    }
  }
  doc.addEventListener?.('focusin', onFocusIn, true);
  doc.addEventListener?.('focusout', onFocusOut, true);

  return {
    installed: true,
    mode: copy.mode,
    copy,
    destroy() {
      if (destroyed) return;
      destroyed = true;
      doc.removeEventListener?.('DOMContentLoaded', onReady);
      doc.removeEventListener?.('focusin', onFocusIn, true);
      doc.removeEventListener?.('focusout', onFocusOut, true);
      bannerEl?.remove?.();
      toastEl?.remove?.();
      bannerEl = null;
      toastEl = null;
      root.removeAttribute?.('data-miyoo-phishing-hint');
    },
  };
}
