// @ts-check
import React from 'react';
import { motion } from './motion';
import { VOICE_BAR_TRANSITIONS } from './voice-bars-model.mjs';

/**
 * 受控声纹竖条 `<motion.rect>` 序列（由 MiyooAvatar 5 条声纹与 VoiceMicIcon 4 条声纹共用）：
 * - `ready`：克制慢呼吸，居中主柱带鸢尾紫点缀；
 * - `silent`：收拢为圆点/极短胶囊并缓慢错峰呼吸；
 * - `soft` / `loud`：弹簧跟手追踪实时音量，高音量点亮居中语义色；
 * - `reduced`：零高频跳动、零循环，展示清晰静态声纹竖条。
 */
export function VoiceBarRects(/** @type {any} */ {
  barsModel,
  startX = 0,
  centerY = 12,
  gap = 2,
  inkFill = 'var(--colors-text)',
  accentFill = 'var(--colors-inspect)',
  reduced = false,
  dataAttr = 'data-voice-bar',
  readyBreatheDuration = 2.4,
  silentBreatheDuration = 1.5,
}) {
  if (!barsModel?.bars?.length) return null;
  const isReadyBreathe = !reduced && barsModel.mode === 'ready';
  const isSilentBreathe = !reduced && barsModel.mode === 'silent';

  return barsModel.bars.map((/** @type {any} */ bar) => {
    const x = startX + bar.index * (bar.width + gap);
    const targetY = centerY - bar.height / 2;
    const minY = centerY - bar.breatheMin / 2;
    const maxY = centerY - bar.breatheMax / 2;
    const fill = bar.accent ? accentFill : inkFill;
    const dataProps = {
      [dataAttr]: bar.index,
      'data-accent': bar.accent ? 'true' : undefined,
    };

    /** @type {any} */
    let animate = { attrY: targetY, height: bar.height, opacity: bar.opacity };
    /** @type {any} */
    let transition = VOICE_BAR_TRANSITIONS.level;

    if (reduced) {
      transition = VOICE_BAR_TRANSITIONS.reduced;
    } else if (isReadyBreathe) {
      animate = {
        attrY: [minY, maxY, minY],
        height: [bar.breatheMin, bar.breatheMax, bar.breatheMin],
        opacity: bar.opacity,
      };
      transition = { duration: readyBreatheDuration, repeat: Infinity, ease: 'easeInOut', delay: bar.delay };
    } else if (isSilentBreathe) {
      animate = {
        attrY: [minY, maxY, minY],
        height: [bar.breatheMin, bar.breatheMax, bar.breatheMin],
        opacity: [0.82, 1, 0.82],
      };
      transition = { duration: silentBreatheDuration, repeat: Infinity, ease: 'easeInOut', delay: bar.delay };
    }

    // 严禁同时传 SVG `y` 与 Motion `animate.y`（Motion 会将 `animate.y` 转为 `translateY` 叠加到 `y` 上导致竖条贴底）。
    return (
      <motion.rect
        key={bar.index}
        x={x}
        width={bar.width}
        rx={bar.width / 2}
        ry={bar.width / 2}
        fill={fill}
        initial={false}
        animate={animate}
        transition={transition}
        {...dataProps}
      />
    );
  });
}
