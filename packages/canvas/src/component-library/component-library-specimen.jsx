// @ts-check
import React from 'react';
import { Glyph as RawGlyph } from '../ui/icons';

const Glyph = /** @type {import('react').ComponentType<any>} */ (RawGlyph);

/** @type {Array<[string, RegExp]>} */
const SPECIMEN_MATCHERS = [
  ['search', /搜索|search/],
  ['number', /数字|计数器|number|counter|stepper-num/],
  ['date', /日期|时间|日历|date|calendar|picker/],
  ['switch', /开关|switch|toggle/],
  ['checkbox', /多选|单选|checkbox|radio/],
  ['button', /按钮|button|action/],
  ['input', /输入框|文本框|表单|input|textarea|field|form/],
  ['badge', /徽标|红点|badge/],
  ['tag', /标签(?!页)|tag|chip|pill/],
  ['avatar', /头像|avatar/],
  ['image', /图片|照片|image|photo|media/],
  ['icon', /图标|icon|glyph/],
  ['color', /颜色|色彩|color|token|palette/],
  ['font', /字体|排版|font|typography|text/],
  ['link', /链接|link/],
  ['loading', /加载|骨架|loading|spinner|skeleton/],
  ['spacer', /间距|分割|spacer|divider/],
  ['tabs', /选项卡|标签页|tab|segment/],
  ['breadcrumb', /面包屑|breadcrumb/],
  ['navbar', /导航栏|顶栏|navbar|header|actionbar|bar/],
  ['sidebar', /侧边栏|菜单|sidebar|menu|sidenav/],
  ['dialog', /弹窗|对话框|dialog|modal|confirm/],
  ['sheet', /半屏|抽屉|操作面板|sheet|drawer|share/],
  ['popover', /气泡|下拉|选择器|popover|popview|dropdown|select|tooltip/],
  ['toast', /轻提示|消息条|通知|toast|snackbar|push|notice|alert/],
  ['result', /结果|空状态|result|empty/],
  ['stepper', /步骤|进度|stepper|step|progress/],
  ['cell', /单元格|列表|底栏|cell|list|footer|card/],
];

/** @type {Record<string, string>} */
const CATEGORY_FALLBACK = {
  input: 'input',
  form: 'input',
  navigation: 'navbar',
  nav: 'navbar',
  feedback: 'toast',
  layout: 'cell',
  display: 'tag',
  foundation: 'color',
  base: 'button',
};

/**
 * 根据组件元信息匹配对应的抽象扁平标本种类
 * @param {any} comp
 * @returns {string}
 */
export function resolveComponentSpecimenKind(comp) {
  if (!comp || typeof comp !== 'object') return 'cell';
  const haystack = [comp.id, comp.name, comp.zhName]
    .filter(part => typeof part === 'string' && part.trim())
    .join(' ')
    .toLowerCase();
  for (const [kind, pattern] of SPECIMEN_MATCHERS) {
    if (pattern.test(haystack)) return kind;
  }
  const cat = typeof comp.category === 'string' ? comp.category.trim().toLowerCase() : '';
  return CATEGORY_FALLBACK[cat] || 'cell';
}

/** @type {Record<string, () => React.ReactNode>} */
const CONTROL_SPECIMENS = {
  button: () => (
    <div className="comp-spec-row">
      <span className="comp-spec-btn comp-spec-btn--lg comp-spec-t3">
        <span className="comp-spec-bar-xs comp-spec-t1" />
      </span>
      <span className="comp-spec-btn comp-spec-btn--sm comp-spec-t2">
        <span className="comp-spec-bar-xs comp-spec-t3" />
      </span>
    </div>
  ),
  switch: () => (
    <div className="comp-spec-row">
      <span className="comp-spec-switch comp-spec-switch--on comp-spec-t3">
        <span className="comp-spec-switch-knob comp-spec-t4" />
      </span>
      <span className="comp-spec-switch comp-spec-t2">
        <span className="comp-spec-switch-knob comp-spec-t3" />
      </span>
    </div>
  ),
  input: () => (
    <div className="comp-spec-field comp-spec-t1">
      <span className="comp-spec-line comp-spec-w-sm comp-spec-t3" />
    </div>
  ),
  search: () => (
    <div className="comp-spec-field comp-spec-field--pill comp-spec-t1">
      <Glyph name="Search" size={11} />
      <span className="comp-spec-line comp-spec-w-sm comp-spec-t3" />
    </div>
  ),
  number: () => (
    <div className="comp-spec-row">
      <span className="comp-spec-tile comp-spec-t1"><Glyph name="Minus" size={10} /></span>
      <span className="comp-spec-num-pill comp-spec-t2">
        <span className="comp-spec-bar-xs comp-spec-t4" />
      </span>
      <span className="comp-spec-tile comp-spec-t1"><Glyph name="Plus" size={10} /></span>
    </div>
  ),
  checkbox: () => (
    <div className="comp-spec-col comp-spec-w-panel">
      <div className="comp-spec-inline">
        <span className="comp-spec-check comp-spec-t3" />
        <span className="comp-spec-line comp-spec-w-lg comp-spec-t3" />
      </div>
      <div className="comp-spec-inline">
        <span className="comp-spec-check comp-spec-t1" />
        <span className="comp-spec-line comp-spec-w-md comp-spec-t2" />
      </div>
    </div>
  ),
  date: () => (
    <div className="comp-spec-calendar comp-spec-t1">
      <span className="comp-spec-cal-head comp-spec-t3" />
      <div className="comp-spec-cal-grid">
        <span className="comp-spec-cal-dot comp-spec-t2" />
        <span className="comp-spec-cal-dot comp-spec-t2" />
        <span className="comp-spec-cal-dot comp-spec-t4" />
        <span className="comp-spec-cal-dot comp-spec-t2" />
        <span className="comp-spec-cal-dot comp-spec-t2" />
        <span className="comp-spec-cal-dot comp-spec-t2" />
        <span className="comp-spec-cal-dot comp-spec-t2" />
        <span className="comp-spec-cal-dot comp-spec-t2" />
      </div>
    </div>
  ),
  badge: () => (
    <div className="comp-spec-row">
      <span className="comp-spec-pill comp-spec-pill--md comp-spec-t3" />
      <span className="comp-spec-pill comp-spec-pill--sm comp-spec-t2" />
      <span className="comp-spec-dot comp-spec-t4" />
      <span className="comp-spec-dot comp-spec-t2" />
    </div>
  ),
  tag: () => (
    <div className="comp-spec-row">
      <span className="comp-spec-pill comp-spec-pill--lg comp-spec-t3" />
      <span className="comp-spec-pill comp-spec-pill--md comp-spec-t2" />
      <span className="comp-spec-pill comp-spec-pill--sm comp-spec-t1" />
    </div>
  ),
  avatar: () => (
    <div className="comp-spec-avatar-stack">
      <span className="comp-spec-avatar comp-spec-t3" />
      <span className="comp-spec-avatar comp-spec-t2" />
      <span className="comp-spec-avatar comp-spec-t1" />
    </div>
  ),
};

/** @type {Record<string, () => React.ReactNode>} */
const FOUNDATION_SPECIMENS = {
  image: () => (
    <div className="comp-spec-media comp-spec-t1">
      <Glyph name="Image" size={18} />
    </div>
  ),
  icon: () => (
    <div className="comp-spec-icon-grid">
      <span className="comp-spec-tile comp-spec-t1"><Glyph name="Home" size={11} /></span>
      <span className="comp-spec-tile comp-spec-t1"><Glyph name="Star" size={11} /></span>
      <span className="comp-spec-tile comp-spec-t1"><Glyph name="Heart" size={11} /></span>
      <span className="comp-spec-tile comp-spec-t1"><Glyph name="Settings" size={11} /></span>
    </div>
  ),
  color: () => (
    <div className="comp-spec-row">
      <span className="comp-spec-swatch comp-spec-t1" />
      <span className="comp-spec-swatch comp-spec-t2" />
      <span className="comp-spec-swatch comp-spec-t3" />
      <span className="comp-spec-swatch comp-spec-t4" />
    </div>
  ),
  font: () => (
    <div className="comp-spec-row">
      <span className="comp-spec-type-lg">Aa</span>
      <div className="comp-spec-col">
        <span className="comp-spec-line comp-spec-w-md comp-spec-t3" />
        <span className="comp-spec-line comp-spec-w-sm comp-spec-t2" />
      </div>
    </div>
  ),
  link: () => (
    <div className="comp-spec-col comp-spec-center">
      <div className="comp-spec-inline">
        <span className="comp-spec-line comp-spec-w-md comp-spec-t3" />
        <Glyph name="ExternalLink" size={10} />
      </div>
      <span className="comp-spec-underline comp-spec-t2" />
    </div>
  ),
  loading: () => (
    <div className="comp-spec-col comp-spec-w-panel">
      <span className="comp-spec-skel comp-spec-w-full comp-spec-t3" />
      <span className="comp-spec-skel comp-spec-w-lg comp-spec-t2" />
      <span className="comp-spec-skel comp-spec-w-md comp-spec-t1" />
    </div>
  ),
  spacer: () => (
    <div className="comp-spec-col comp-spec-w-panel">
      <span className="comp-spec-line comp-spec-w-full comp-spec-t3" />
      <span className="comp-spec-band comp-spec-t1" />
      <span className="comp-spec-line comp-spec-w-lg comp-spec-t3" />
    </div>
  ),
  tabs: () => (
    <div className="comp-spec-seg comp-spec-t1">
      <span className="comp-spec-seg-thumb comp-spec-t3" />
      <span className="comp-spec-seg-item">
        <span className="comp-spec-line comp-spec-w-sm comp-spec-t2" />
      </span>
    </div>
  ),
  navbar: () => (
    <div className="comp-spec-bar comp-spec-t1">
      <Glyph name="ArrowLeft" size={11} />
      <span className="comp-spec-line comp-spec-w-sm comp-spec-t3" />
      <Glyph name="Menu" size={11} />
    </div>
  ),
};

/** @type {Record<string, () => React.ReactNode>} */
const OVERLAY_SPECIMENS = {
  breadcrumb: () => (
    <div className="comp-spec-row comp-spec-row--tight">
      <span className="comp-spec-line comp-spec-w-xs comp-spec-t2" />
      <span className="comp-spec-slash">/</span>
      <span className="comp-spec-line comp-spec-w-xs comp-spec-t2" />
      <span className="comp-spec-slash">/</span>
      <span className="comp-spec-line comp-spec-w-xs comp-spec-t4" />
    </div>
  ),
  sidebar: () => (
    <div className="comp-spec-split">
      <div className="comp-spec-side-col">
        <span className="comp-spec-nav-item comp-spec-t3" />
        <span className="comp-spec-nav-item comp-spec-t1" />
        <span className="comp-spec-nav-item comp-spec-t1" />
      </div>
      <div className="comp-spec-side-panel comp-spec-t1" />
    </div>
  ),
  dialog: () => (
    <div className="comp-spec-modal comp-spec-t1">
      <span className="comp-spec-line comp-spec-w-sm comp-spec-t3" />
      <span className="comp-spec-line comp-spec-w-full comp-spec-t2" />
      <div className="comp-spec-modal-actions">
        <span className="comp-spec-mini-btn comp-spec-t2" />
        <span className="comp-spec-mini-btn comp-spec-t3" />
      </div>
    </div>
  ),
  sheet: () => (
    <div className="comp-spec-sheet-frame comp-spec-t1">
      <div className="comp-spec-sheet comp-spec-t2">
        <span className="comp-spec-sheet-handle comp-spec-t3" />
        <span className="comp-spec-line comp-spec-w-lg comp-spec-t3" />
        <span className="comp-spec-line comp-spec-w-md comp-spec-t2" />
      </div>
    </div>
  ),
  popover: () => (
    <div className="comp-spec-col comp-spec-center">
      <span className="comp-spec-trigger comp-spec-t2" />
      <div className="comp-spec-pop comp-spec-t1">
        <span className="comp-spec-pop-row comp-spec-t3" />
        <span className="comp-spec-pop-row comp-spec-t2" />
        <span className="comp-spec-pop-row comp-spec-t2" />
      </div>
    </div>
  ),
  toast: () => (
    <div className="comp-spec-toast comp-spec-t2">
      <span className="comp-spec-dot comp-spec-t4" />
      <span className="comp-spec-line comp-spec-w-lg comp-spec-t3" />
    </div>
  ),
  result: () => (
    <div className="comp-spec-col comp-spec-center">
      <span className="comp-spec-result-icon comp-spec-t2">
        <Glyph name="Check" size={12} />
      </span>
      <span className="comp-spec-line comp-spec-w-md comp-spec-t3" />
      <span className="comp-spec-line comp-spec-w-sm comp-spec-t2" />
    </div>
  ),
  stepper: () => (
    <div className="comp-spec-row comp-spec-row--tight">
      <span className="comp-spec-step comp-spec-t4" />
      <span className="comp-spec-step-line comp-spec-t3" />
      <span className="comp-spec-step comp-spec-t3" />
      <span className="comp-spec-step-line comp-spec-t1" />
      <span className="comp-spec-step comp-spec-t1" />
    </div>
  ),
  cell: () => (
    <div className="comp-spec-col comp-spec-w-panel">
      <div className="comp-spec-cell comp-spec-t1">
        <span className="comp-spec-line comp-spec-w-md comp-spec-t3" />
        <Glyph name="ChevronRight" size={10} />
      </div>
      <div className="comp-spec-cell comp-spec-t1">
        <span className="comp-spec-line comp-spec-w-sm comp-spec-t2" />
        <Glyph name="ChevronRight" size={10} />
      </div>
    </div>
  ),
};

const SPECIMEN_RENDERERS = {
  ...CONTROL_SPECIMENS,
  ...FOUNDATION_SPECIMENS,
  ...OVERLAY_SPECIMENS,
};

/**
 * 无样图组件卡片的抽象扁平单色灰阶标本（纯展示、零边框、零多色、亮暗自适应）
 * @param {{ comp: any }} props
 */
export function ComponentSpecimenThumb({ comp }) {
  const kind = resolveComponentSpecimenKind(comp);
  const renderSpecimen = SPECIMEN_RENDERERS[kind] || SPECIMEN_RENDERERS.cell;
  return (
    <div className="comp-spec-stage" data-specimen-kind={kind} aria-hidden="true">
      {renderSpecimen()}
    </div>
  );
}
