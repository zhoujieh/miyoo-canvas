import React from 'react';
import { AnimatePresence, motion, useReducedMotion } from 'motion/react';

export const SETTINGS_MOTION_SPEC = Object.freeze({
  panelEnterDuration: 0.18,
  panelExitDuration: 0.12,
  panelOffsetX: 16,
  stageEnterDuration: 0.12,
  reducedDuration: 0.06,
});

const EASE_OUT = [0.2, 0.8, 0.2, 1];
const EASE_IN = [0.4, 0, 1, 1];

/**
 * 全局设置单面板入退场动画参数：
 * - 入场首帧保持 opacity: 1（遵守毛玻璃层首帧直出规范），仅做轻微水平滑入；
 * - 退场同步淡出且更短；
 * - 减敏模式关闭位移动画，退化为极短淡入淡出。
 */
export function getSettingsPanelMotionProps({ reduced = false } = {}) {
  if (reduced) {
    return {
      initial: { opacity: 0 },
      animate: {
        opacity: 1,
        transition: { duration: SETTINGS_MOTION_SPEC.reducedDuration, ease: EASE_OUT },
      },
      exit: {
        opacity: 0,
        transition: { duration: SETTINGS_MOTION_SPEC.reducedDuration, ease: EASE_IN },
      },
    };
  }
  return {
    initial: { x: SETTINGS_MOTION_SPEC.panelOffsetX, opacity: 1 },
    animate: {
      x: 0,
      opacity: 1,
      transition: {
        x: {
          duration: SETTINGS_MOTION_SPEC.panelEnterDuration,
          ease: EASE_OUT,
        },
        opacity: { duration: 0 },
      },
    },
    exit: {
      x: SETTINGS_MOTION_SPEC.panelOffsetX,
      opacity: 0,
      transition: {
        duration: SETTINGS_MOTION_SPEC.panelExitDuration,
        ease: EASE_IN,
      },
    },
  };
}

/**
 * 右侧全局设置统一单层毛玻璃面板容器：
 * 仅 1 层合成表面 + 轻量入退场，避免多卡毛玻璃错峰滑入与 LayoutGroup FLIP 抖动。
 */
export function SettingsPanelSurface({
  open,
  onExited,
  className,
  children,
  ...props
}) {
  const reduced = Boolean(useReducedMotion());
  const motionProps = getSettingsPanelMotionProps({ reduced });
  const mergedClass = ['global-settings-panel', className].filter(Boolean).join(' ');
  return (
    <AnimatePresence onExitComplete={() => { if (!open) onExited?.(); }}>
      {open && (
        <motion.section
          key="global-settings-panel"
          className={mergedClass}
          {...motionProps}
          {...props}
        >
          {children}
        </motion.section>
      )}
    </AnimatePresence>
  );
}

/**
 * 设置左侧分类导航项：纯静态按钮 + 轻量 CSS 填充过渡，零 layoutId / FLIP 开销。
 */
export function SettingsNavItem({
  active = false,
  icon = null,
  label,
  badge = null,
  onClick,
  testId,
  className,
  ...props
}) {
  const mergedClass = ['global-settings-nav-item', className].filter(Boolean).join(' ');
  return (
    <button
      type="button"
      role="tab"
      aria-selected={active}
      data-active={active || undefined}
      data-testid={testId}
      className={mergedClass}
      onClick={onClick}
      {...props}
    >
      {icon && <span className="global-settings-nav-icon" aria-hidden="true">{icon}</span>}
      <span className="global-settings-nav-label">{label}</span>
      {badge}
    </button>
  );
}

/**
 * 设置分类内容舞台：无阻塞瞬时切换（去掉 AnimatePresence mode="wait"），仅做极轻淡入。
 */
export function SettingsCategoryStage({ categoryKey, className, children }) {
  const reduced = Boolean(useReducedMotion());
  const mergedClass = ['global-settings-stage', className].filter(Boolean).join(' ');
  return (
    <motion.div
      key={categoryKey}
      className={mergedClass}
      initial={reduced ? false : { opacity: 0 }}
      animate={{ opacity: 1 }}
      transition={reduced ? { duration: 0 } : { duration: SETTINGS_MOTION_SPEC.stageEnterDuration, ease: EASE_OUT }}
    >
      {children}
    </motion.div>
  );
}
