// @ts-check
import React, { useRef } from 'react';
import { motion, useReducedMotion } from 'motion/react';

export const SETTINGS_MOTION_SPEC = Object.freeze({
  stageEnterDuration: 0.12,
  reducedDuration: 0.06,
});

const EASE_OUT = /** @type {[number, number, number, number]} */ ([0.2, 0.8, 0.2, 1]);

/**
 * 设置分类内容舞台：面板首次打开时首帧直出不淡入闪烁，仅在用户主动切换分类 Tab 时做极轻淡入。
 */
export function SettingsCategoryStage(/** @type {any} */ { categoryKey, className, children }) {
  const reduced = Boolean(useReducedMotion());
  const initialKeyRef = useRef(categoryKey);
  const hasSwitchedRef = useRef(false);
  if (categoryKey !== initialKeyRef.current) {
    hasSwitchedRef.current = true;
  }
  const shouldFadeIn = !reduced && hasSwitchedRef.current;
  const mergedClass = ['global-settings-stage', className].filter(Boolean).join(' ');
  return (
    <motion.div
      key={categoryKey}
      className={mergedClass}
      initial={shouldFadeIn ? { opacity: 0 } : false}
      animate={{ opacity: 1 }}
      transition={shouldFadeIn ? { duration: SETTINGS_MOTION_SPEC.stageEnterDuration, ease: EASE_OUT } : { duration: 0 }}
    >
      {children}
    </motion.div>
  );
}
