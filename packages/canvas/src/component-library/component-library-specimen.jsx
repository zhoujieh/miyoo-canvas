// @ts-check
import React from 'react';
import {
  Avatar as RawAvatar,
  Badge as RawBadge,
  Button as RawButton,
  SegmentedControl as RawSegmentedControl,
  SegmentedControlItem as RawSegmentedControlItem,
  StatusDot as RawStatusDot,
  Switch as RawSwitch,
  TextInput as RawTextInput,
} from '../ui/controls';
import { Glyph as RawGlyph } from '../ui/icons';

const Avatar = /** @type {import('react').ComponentType<any>} */ (RawAvatar);
const Badge = /** @type {import('react').ComponentType<any>} */ (RawBadge);
const Button = /** @type {import('react').ComponentType<any>} */ (RawButton);
const SegmentedControl = /** @type {import('react').ComponentType<any>} */ (RawSegmentedControl);
const SegmentedControlItem = /** @type {import('react').ComponentType<any>} */ (RawSegmentedControlItem);
const StatusDot = /** @type {import('react').ComponentType<any>} */ (RawStatusDot);
const Switch = /** @type {import('react').ComponentType<any>} */ (RawSwitch);
const TextInput = /** @type {import('react').ComponentType<any>} */ (RawTextInput);
const Glyph = /** @type {import('react').ComponentType<any>} */ (RawGlyph);

const noop = () => {};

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
 * 根据组件元信息匹配对应的迷你预览标本种类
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
      <Button size="sm" variant="primary" label="确定" tabIndex={-1} />
      <Button size="sm" variant="secondary" label="取消" tabIndex={-1} />
    </div>
  ),
  switch: () => (
    <div className="comp-spec-row">
      <Switch checked onChange={noop} label="" aria-label="开启" tabIndex={-1} />
      <Switch checked={false} onChange={noop} label="" aria-label="关闭" tabIndex={-1} />
    </div>
  ),
  input: () => (
    <div className="comp-spec-input-wrap">
      <TextInput size="sm" value="输入内容" onChange={noop} aria-label="输入框" tabIndex={-1} />
    </div>
  ),
  search: () => (
    <div className="comp-spec-pill-box">
      <Glyph name="Search" size={12} />
      <span className="comp-spec-muted">搜索关键词</span>
    </div>
  ),
  number: () => (
    <div className="comp-spec-stepper-num">
      <span className="comp-spec-box-btn"><Glyph name="Minus" size={11} /></span>
      <span className="comp-spec-num-val">12</span>
      <span className="comp-spec-box-btn"><Glyph name="Plus" size={11} /></span>
    </div>
  ),
  checkbox: () => (
    <div className="comp-spec-row">
      <span className="comp-spec-check comp-spec-check--on"><Glyph name="Check" size={10} /></span>
      <span className="comp-spec-check" />
      <span className="comp-spec-radio comp-spec-radio--on"><span className="comp-spec-radio-dot" /></span>
      <span className="comp-spec-radio" />
    </div>
  ),
  date: () => (
    <div className="comp-spec-pill-box">
      <Glyph name="Calendar" size={12} />
      <span className="comp-spec-text">2026-12-29</span>
    </div>
  ),
  badge: () => (
    <div className="comp-spec-row">
      <Badge variant="error" label="9" />
      <Badge variant="success" label="新" />
      <StatusDot variant="success" label="在线" />
      <StatusDot variant="warning" label="等待" />
    </div>
  ),
  tag: () => (
    <div className="comp-spec-row">
      <Badge variant="purple" label="推荐" />
      <Badge variant="neutral" label="默认" />
      <Badge variant="warning" label="限时" />
    </div>
  ),
  avatar: () => (
    <div className="comp-spec-row">
      <Avatar size="sm" name="A" />
      <Avatar size="sm" name="B" />
      <Avatar size="sm" name="C" />
    </div>
  ),
};

/** @type {Record<string, () => React.ReactNode>} */
const FOUNDATION_SPECIMENS = {
  image: () => (
    <div className="comp-spec-media"><Glyph name="ImagePlus" size={18} /></div>
  ),
  icon: () => (
    <div className="comp-spec-icon-grid">
      <span className="comp-spec-icon-tile"><Glyph name="Home" size={12} /></span>
      <span className="comp-spec-icon-tile"><Glyph name="Star" size={12} /></span>
      <span className="comp-spec-icon-tile"><Glyph name="Heart" size={12} /></span>
      <span className="comp-spec-icon-tile"><Glyph name="Settings" size={12} /></span>
    </div>
  ),
  color: () => (
    <div className="comp-spec-swatches">
      <span className="comp-spec-swatch comp-spec-swatch--primary" />
      <span className="comp-spec-swatch comp-spec-swatch--success" />
      <span className="comp-spec-swatch comp-spec-swatch--warning" />
      <span className="comp-spec-swatch comp-spec-swatch--danger" />
    </div>
  ),
  font: () => (
    <div className="comp-spec-row">
      <span className="comp-spec-type-lg">Aa</span>
      <div className="comp-spec-col-xs">
        <span className="comp-spec-line comp-spec-line--lg" />
        <span className="comp-spec-line comp-spec-line--sm" />
      </div>
    </div>
  ),
  link: () => (
    <div className="comp-spec-link">
      <span className="comp-spec-link-text">查看详情</span>
      <Glyph name="ExternalLink" size={11} />
    </div>
  ),
  loading: () => (
    <div className="comp-spec-col-xs comp-spec-w-full">
      <span className="comp-spec-skel comp-spec-skel--lg" />
      <span className="comp-spec-skel comp-spec-skel--md" />
      <span className="comp-spec-skel comp-spec-skel--sm" />
    </div>
  ),
  spacer: () => (
    <div className="comp-spec-col-xs comp-spec-w-full">
      <span className="comp-spec-line comp-spec-line--lg" />
      <span className="comp-spec-divider-band" />
      <span className="comp-spec-line comp-spec-line--md" />
    </div>
  ),
  tabs: () => (
    <div className="comp-spec-seg-wrap">
      <SegmentedControl size="sm" value="a" onChange={noop}>
        <SegmentedControlItem value="a" label="全部" />
        <SegmentedControlItem value="b" label="精选" />
      </SegmentedControl>
    </div>
  ),
  navbar: () => (
    <div className="comp-spec-bar">
      <Glyph name="ArrowLeft" size={11} />
      <span className="comp-spec-line comp-spec-line--sm" />
      <Glyph name="Menu" size={11} />
    </div>
  ),
};

/** @type {Record<string, () => React.ReactNode>} */
const OVERLAY_SPECIMENS = {
  breadcrumb: () => (
    <div className="comp-spec-row comp-spec-row--tight">
      <span className="comp-spec-muted">首页</span>
      <span className="comp-spec-muted">/</span>
      <span className="comp-spec-muted">列表</span>
      <span className="comp-spec-muted">/</span>
      <span className="comp-spec-text">详情</span>
    </div>
  ),
  sidebar: () => (
    <div className="comp-spec-sidebar">
      <span className="comp-spec-nav-item comp-spec-nav-item--active" />
      <span className="comp-spec-nav-item" />
      <span className="comp-spec-nav-item" />
    </div>
  ),
  dialog: () => (
    <div className="comp-spec-modal">
      <span className="comp-spec-line comp-spec-line--sm" />
      <span className="comp-spec-skel comp-spec-skel--lg" />
      <div className="comp-spec-modal-actions">
        <span className="comp-spec-mini-btn" />
        <span className="comp-spec-mini-btn comp-spec-mini-btn--primary" />
      </div>
    </div>
  ),
  sheet: () => (
    <div className="comp-spec-sheet-frame">
      <div className="comp-spec-sheet">
        <span className="comp-spec-sheet-handle" />
        <span className="comp-spec-skel comp-spec-skel--lg" />
        <span className="comp-spec-skel comp-spec-skel--md" />
      </div>
    </div>
  ),
  popover: () => (
    <div className="comp-spec-col-xs comp-spec-center">
      <span className="comp-spec-trigger">
        <span>选择项</span>
        <Glyph name="ChevronDown" size={10} />
      </span>
      <div className="comp-spec-pop">
        <span className="comp-spec-pop-row comp-spec-pop-row--on" />
        <span className="comp-spec-pop-row" />
      </div>
    </div>
  ),
  toast: () => (
    <div className="comp-spec-toast">
      <StatusDot variant="success" label="成功" />
      <span className="comp-spec-text">操作已保存</span>
    </div>
  ),
  result: () => (
    <div className="comp-spec-col-xs comp-spec-center">
      <span className="comp-spec-result-icon"><Glyph name="Sparkles" size={13} /></span>
      <span className="comp-spec-line comp-spec-line--sm" />
    </div>
  ),
  stepper: () => (
    <div className="comp-spec-row comp-spec-row--tight">
      <span className="comp-spec-step comp-spec-step--done">1</span>
      <span className="comp-spec-step-line comp-spec-step-line--done" />
      <span className="comp-spec-step comp-spec-step--active">2</span>
      <span className="comp-spec-step-line" />
      <span className="comp-spec-step">3</span>
    </div>
  ),
  cell: () => (
    <div className="comp-spec-cell">
      <span className="comp-spec-text">列表标题</span>
      <Glyph name="ChevronRight" size={12} />
    </div>
  ),
};

const SPECIMEN_RENDERERS = {
  ...CONTROL_SPECIMENS,
  ...FOUNDATION_SPECIMENS,
  ...OVERLAY_SPECIMENS,
};

/**
 * 无样图组件卡片的通用迷你预览标本（纯展示、不可交互、全语义 Token 亮暗自适应）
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
