// @ts-check
export const ADMIN_PAGE_CSS = `
:root {
  color-scheme: light dark;
  --colors-canvas: #F2F2F4;
  --colors-surface: #FFFFFF;
  --colors-text: #18181B;
  --colors-text-secondary: #52525B;
  --colors-text-tertiary: #6B6B74;
  --colors-primary: #18181B;
  --colors-on-primary: #FFFFFF;
  --colors-review: #009BFF;
  --colors-success: #388360;
  --colors-warning: #B7791F;
  --colors-danger: #F24822;
  --fill-control: rgba(24, 24, 27, 0.055);
  --fill-hover: rgba(24, 24, 27, 0.09);
  --fill-selected: rgba(24, 24, 27, 0.13);
  --backdrop: rgba(12, 12, 14, 0.36);
  --shadow-modal: 0 24px 64px rgba(0, 0, 0, 0.16);
  --radius-sm: 6px;
  --radius-md: 10px;
  --radius-lg: 14px;
  --radius-xl: 20px;
  --font: -apple-system, BlinkMacSystemFont, "PingFang SC", "Helvetica Neue", "Segoe UI", sans-serif;
  --mono: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
}
@media (prefers-color-scheme: dark) {
  :root:not([data-theme="light"]) {
    --colors-canvas: #121417;
    --colors-surface: #1B1F24;
    --colors-text: #F4F4F5;
    --colors-text-secondary: #B4B8C0;
    --colors-text-tertiary: #8B909A;
    --colors-primary: #F4F4F5;
    --colors-on-primary: #121417;
    --colors-review: #4DB8FF;
    --colors-success: #5FB38A;
    --colors-warning: #D6A456;
    --colors-danger: #F07A5E;
    --fill-control: rgba(255, 255, 255, 0.07);
    --fill-hover: rgba(255, 255, 255, 0.12);
    --fill-selected: rgba(255, 255, 255, 0.17);
    --backdrop: rgba(0, 0, 0, 0.56);
    --shadow-modal: 0 24px 64px rgba(0, 0, 0, 0.45);
  }
}
:root[data-theme="dark"] {
  --colors-canvas: #121417;
  --colors-surface: #1B1F24;
  --colors-text: #F4F4F5;
  --colors-text-secondary: #B4B8C0;
  --colors-text-tertiary: #8B909A;
  --colors-primary: #F4F4F5;
  --colors-on-primary: #121417;
  --colors-review: #4DB8FF;
  --colors-success: #5FB38A;
  --colors-warning: #D6A456;
  --colors-danger: #F07A5E;
  --fill-control: rgba(255, 255, 255, 0.07);
  --fill-hover: rgba(255, 255, 255, 0.12);
  --fill-selected: rgba(255, 255, 255, 0.17);
  --backdrop: rgba(0, 0, 0, 0.56);
  --shadow-modal: 0 24px 64px rgba(0, 0, 0, 0.45);
}
* { box-sizing: border-box; }
html, body { margin: 0; min-height: 100%; }
body {
  background: var(--colors-canvas);
  color: var(--colors-text);
  font-family: var(--font);
  font-size: 14px;
  line-height: 1.5;
  -webkit-font-smoothing: antialiased;
}
button, input, select { font: inherit; color: inherit; border: 0; background: none; }
button { cursor: pointer; }
button:disabled { opacity: 0.55; cursor: not-allowed; }
.hidden { display: none !important; }
.login-wrap { min-height: 100vh; display: grid; place-items: center; padding: 24px; }
.login-card {
  width: 100%;
  max-width: 380px;
  background: var(--colors-surface);
  border-radius: var(--radius-xl);
  padding: 32px 28px;
  display: flex;
  flex-direction: column;
  gap: 20px;
}
.brand { display: flex; align-items: center; gap: 10px; }
.brand-mark {
  width: 28px;
  height: 28px;
  border-radius: var(--radius-md);
  background: var(--colors-primary);
  color: var(--colors-on-primary);
  display: grid;
  place-items: center;
  font-weight: 700;
  font-size: 13px;
  flex-shrink: 0;
}
.brand-title { margin: 0; font-size: 16px; font-weight: 600; letter-spacing: -0.01em; }
.brand-sub { margin: 2px 0 0; font-size: 12px; color: var(--colors-text-tertiary); }
.field { display: flex; flex-direction: column; gap: 8px; }
.field label { font-size: 12px; font-weight: 500; color: var(--colors-text-secondary); }
.input {
  height: 40px;
  padding: 0 12px;
  border-radius: var(--radius-md);
  background: var(--fill-control);
  color: var(--colors-text);
  outline: none;
  transition: background 120ms ease;
}
.input:focus { background: var(--fill-hover); }
.btn {
  height: 36px;
  padding: 0 14px;
  border-radius: var(--radius-md);
  background: var(--fill-control);
  color: var(--colors-text);
  font-size: 13px;
  font-weight: 500;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  text-decoration: none;
  transition: background 120ms ease, opacity 120ms ease;
  white-space: nowrap;
}
.btn:hover:not(:disabled) { background: var(--fill-hover); }
.btn-primary { background: var(--colors-primary); color: var(--colors-on-primary); height: 40px; }
.btn-primary:hover:not(:disabled) { opacity: 0.9; background: var(--colors-primary); }
.btn-danger {
  background: color-mix(in srgb, var(--colors-danger) 14%, transparent);
  color: var(--colors-danger);
}
.btn-danger:hover:not(:disabled) {
  background: color-mix(in srgb, var(--colors-danger) 22%, transparent);
}
.btn-sm { height: 32px; padding: 0 12px; font-size: 12px; }
.error-banner, .warn-banner {
  padding: 10px 12px;
  border-radius: var(--radius-md);
  font-size: 12px;
}
.error-banner {
  background: color-mix(in srgb, var(--colors-danger) 12%, transparent);
  color: var(--colors-danger);
}
.warn-banner {
  background: color-mix(in srgb, var(--colors-warning) 13%, transparent);
  color: var(--colors-warning);
}
.shell {
  max-width: 1120px;
  margin: 0 auto;
  padding: 24px 20px 56px;
  display: flex;
  flex-direction: column;
  gap: 20px;
}
.topbar { display: flex; align-items: center; justify-content: space-between; gap: 16px; flex-wrap: wrap; }
.topbar-actions { display: flex; align-items: center; gap: 8px; }
.health-grid { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 12px; }
@media (max-width: 780px) { .health-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); } }
.stat-card {
  background: var(--colors-surface);
  border-radius: var(--radius-lg);
  padding: 16px 18px;
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.stat-label { font-size: 12px; color: var(--colors-text-tertiary); }
.stat-value { font-size: 20px; font-weight: 600; letter-spacing: -0.02em; font-variant-numeric: tabular-nums; }
.stat-meta { font-size: 12px; color: var(--colors-text-secondary); }
.section-head { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 0 2px; }
.section-title { margin: 0; font-size: 14px; font-weight: 600; color: var(--colors-text-secondary); }
.project-list { display: flex; flex-direction: column; gap: 12px; }
.project-card {
  background: var(--colors-surface);
  border-radius: var(--radius-xl);
  padding: 20px;
  display: flex;
  flex-direction: column;
  gap: 14px;
}
.project-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 16px; flex-wrap: wrap; }
.project-title-row { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.project-title { margin: 0; font-size: 16px; font-weight: 600; letter-spacing: -0.01em; }
.chip {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 24px;
  padding: 0 9px;
  border-radius: 999px;
  font-size: 12px;
  font-weight: 500;
  background: var(--fill-control);
  color: var(--colors-text-secondary);
  white-space: nowrap;
}
.chip-mono { font-family: var(--mono); font-size: 11px; }
.chip-ok { background: color-mix(in srgb, var(--colors-success) 13%, transparent); color: var(--colors-success); }
.chip-warn { background: color-mix(in srgb, var(--colors-warning) 14%, transparent); color: var(--colors-warning); }
.chip-err { background: color-mix(in srgb, var(--colors-danger) 13%, transparent); color: var(--colors-danger); }
.chip-info { background: color-mix(in srgb, var(--colors-review) 13%, transparent); color: var(--colors-review); }
.dot { width: 6px; height: 6px; border-radius: 999px; background: currentColor; }
.project-meta-row { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; margin-top: 8px; }
.comment-box {
  background: var(--fill-control);
  border-radius: var(--radius-md);
  padding: 12px 14px;
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.comment-meta { font-size: 11px; color: var(--colors-text-tertiary); display: flex; align-items: center; gap: 8px; }
.comment-text { font-size: 13px; color: var(--colors-text-secondary); word-break: break-word; }
.actions-row { display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap; }
.actions-group { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.empty-state {
  background: var(--colors-surface);
  border-radius: var(--radius-xl);
  padding: 40px 24px;
  text-align: center;
  color: var(--colors-text-tertiary);
  font-size: 13px;
}
.modal-backdrop {
  position: fixed;
  inset: 0;
  background: var(--backdrop);
  display: grid;
  place-items: center;
  padding: 20px;
  z-index: 50;
}
.modal {
  width: 100%;
  max-width: 420px;
  background: var(--colors-surface);
  border-radius: var(--radius-xl);
  padding: 24px;
  box-shadow: var(--shadow-modal);
  display: flex;
  flex-direction: column;
  gap: 16px;
}
.modal h3 { margin: 0; font-size: 16px; font-weight: 600; }
.modal p { margin: 0; font-size: 13px; color: var(--colors-text-secondary); }
.choice-list { display: flex; flex-direction: column; gap: 8px; }
.choice-item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 12px 14px;
  border-radius: var(--radius-md);
  background: var(--fill-control);
  cursor: pointer;
  transition: background 120ms ease;
}
.choice-item:hover { background: var(--fill-hover); }
.choice-item[data-selected="true"] { background: var(--fill-selected); }
.choice-title { font-size: 13px; font-weight: 500; }
.choice-desc { font-size: 12px; color: var(--colors-text-tertiary); }
.modal-actions { display: flex; justify-content: flex-end; gap: 8px; margin-top: 4px; }
.toast {
  position: fixed;
  left: 50%;
  bottom: 24px;
  transform: translateX(-50%);
  padding: 10px 16px;
  border-radius: 999px;
  background: var(--colors-primary);
  color: var(--colors-on-primary);
  font-size: 13px;
  font-weight: 500;
  z-index: 80;
  pointer-events: none;
}
`;
