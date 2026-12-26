import React from 'react';
import { AnimatePresence, LayoutGroup, motion, useReducedMotion } from 'motion/react';

export const SETTINGS_MOTION_SPEC = Object.freeze({
  cardEnterDuration: 0.28,
  cardEnterStagger: 0.06,
  cardExitDuration: 0.14,
  cardExitStagger: 0.035,
  cardOffsetX: '108%',
  navItemDelayBase: 0.06,
  navItemStagger: 0.025,
  navItemDuration: 0.16,
  stageEnterDuration: 0.18,
  stageExitDuration: 0.10,
  stageOffsetY: 8,
  reducedDuration: 0.06,
});

const EASE_OUT = [0.2, 0.8, 0.2, 1];
const EASE_IN = [0.4, 0, 1, 1];
const NAV_PILL_SPRING = {
  type: 'spring',
  stiffness: 380,
  damping: 32,
  mass: 0.8,
};

/**
 * 全局设置三卡错峰入退场动画参数：
 * - 入场首帧保持 opacity: 1（遵守毛玻璃层首帧直出规范），仅做右侧错峰滑入；
 * - 退场按自下而上反向错峰快速向右收回，不加随机歪斜角度；
 * - 减敏模式关闭位移动画，退化为极短淡入淡出。
 */
export function getSettingsCardMotionProps({ index = 0, total = 3, reduced = false } = {}) {
  const safeIndex = Math.max(0, Number(index) || 0);
  const safeTotal = Math.max(1, Number(total) || 1);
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
  const reverseIndex = Math.max(0, safeTotal - 1 - safeIndex);
  return {
    initial: { x: SETTINGS_MOTION_SPEC.cardOffsetX, opacity: 1 },
    animate: {
      x: 0,
      opacity: 1,
      transition: {
        x: {
          duration: SETTINGS_MOTION_SPEC.cardEnterDuration,
          ease: EASE_OUT,
          delay: safeIndex * SETTINGS_MOTION_SPEC.cardEnterStagger,
        },
        opacity: { duration: 0 },
      },
    },
    exit: {
      x: SETTINGS_MOTION_SPEC.cardOffsetX,
      opacity: 0,
      transition: {
        duration: SETTINGS_MOTION_SPEC.cardExitDuration,
        ease: EASE_IN,
        delay: reverseIndex * SETTINGS_MOTION_SPEC.cardExitStagger,
      },
    },
  };
}

/**
 * 右侧悬浮设置多卡容器：统一挂载 LayoutGroup 与 AnimatePresence，
 * 仅在仍处于关闭态时通知外层卸载/关闭宿主 Drawer，避免快速重开误关面板。
 */
export function SettingsBentoStack({
  open,
  onExited,
  onBackdropClick,
  className,
  children,
}) {
  const mergedClass = ['global-settings-bento-stack', className].filter(Boolean).join(' ');
  return (
    <LayoutGroup id="global-settings-bento">
      <AnimatePresence onExitComplete={() => { if (!open) onExited?.(); }}>
        {open && (
          <motion.div
            key="settings-bento-stack"
            className={mergedClass}
            onClick={event => {
              if (event.target === event.currentTarget) onBackdropClick?.();
            }}
          >
            {children}
          </motion.div>
        )}
      </AnimatePresence>
    </LayoutGroup>
  );
}

/**
 * 全局设置单张悬浮卡片（毛玻璃容器，首帧 opacity: 1 错峰滑入）。
 */
export function SettingsBentoCard({
  index = 0,
  total = 3,
  slot,
  className,
  children,
  ...props
}) {
  const reduced = Boolean(useReducedMotion());
  const motionProps = getSettingsCardMotionProps({ index, total, reduced });
  const mergedClass = ['global-settings-bento-card', className].filter(Boolean).join(' ');
  return (
    <motion.section
      data-bento-slot={slot}
      className={mergedClass}
      {...motionProps}
      {...props}
    >
      {children}
    </motion.section>
  );
}

/**
 * 设置左侧分类导航项：开面板时轻微错峰浮现，选中态使用共享布局胶囊顺滑滑动。
 */
export function SettingsNavItem({
  index = 0,
  active = false,
  icon = null,
  label,
  badge = null,
  onClick,
  testId,
  className,
  ...props
}) {
  const reduced = Boolean(useReducedMotion());
  const safeIndex = Math.max(0, Number(index) || 0);
  const mergedClass = ['global-settings-nav-item', className].filter(Boolean).join(' ');
  return (
    <motion.button
      type="button"
      role="tab"
      aria-selected={active}
      data-active={active || undefined}
      data-testid={testId}
      className={mergedClass}
      onClick={onClick}
      initial={reduced ? false : { opacity: 0, y: 4 }}
      animate={{ opacity: 1, y: 0 }}
      transition={reduced
        ? { duration: 0 }
        : {
          duration: SETTINGS_MOTION_SPEC.navItemDuration,
          delay: SETTINGS_MOTION_SPEC.navItemDelayBase + safeIndex * SETTINGS_MOTION_SPEC.navItemStagger,
          ease: EASE_OUT,
        }}
      {...props}
    >
      {active && (
        <motion.span
          className="global-settings-nav-pill"
          layoutId="global-settings-nav-pill"
          aria-hidden="true"
          transition={reduced ? { duration: 0 } : NAV_PILL_SPRING}
        />
      )}
      {icon && <span className="global-settings-nav-icon" aria-hidden="true">{icon}</span>}
      <span className="global-settings-nav-label">{label}</span>
      {badge}
    </motion.button>
  );
}

const stageVariants = {
  enter: ({ direction, reduced }) => (
    reduced
      ? { opacity: 0 }
      : { opacity: 0, y: direction === 0 ? 6 : direction * SETTINGS_MOTION_SPEC.stageOffsetY }
  ),
  center: ({ reduced }) => ({
    opacity: 1,
    y: 0,
    transition: {
      duration: reduced ? SETTINGS_MOTION_SPEC.reducedDuration : SETTINGS_MOTION_SPEC.stageEnterDuration,
      ease: EASE_OUT,
    },
  }),
  exit: ({ direction, reduced }) => (
    reduced
      ? { opacity: 0, transition: { duration: SETTINGS_MOTION_SPEC.reducedDuration, ease: EASE_IN } }
      : {
        opacity: 0,
        y: direction === 0 ? -4 : -direction * Math.round(SETTINGS_MOTION_SPEC.stageOffsetY * 0.75),
        transition: { duration: SETTINGS_MOTION_SPEC.stageExitDuration, ease: EASE_IN },
      }
  ),
};

/**
 * 方案 A：方向感轻推淡换的内容切换舞台。
 */
export function SettingsCategoryStage({ categoryKey, direction = 0, className, children }) {
  const reduced = Boolean(useReducedMotion());
  const mergedClass = ['global-settings-stage', className].filter(Boolean).join(' ');
  const custom = { direction, reduced };
  return (
    <AnimatePresence mode="wait" initial={false} custom={custom}>
      <motion.div
        key={categoryKey}
        custom={custom}
        className={mergedClass}
        variants={stageVariants}
        initial="enter"
        animate="center"
        exit="exit"
      >
        {children}
      </motion.div>
    </AnimatePresence>
  );
}
