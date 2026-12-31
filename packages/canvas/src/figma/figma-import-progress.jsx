// @ts-check
import React from 'react';
import { ToolButton as RawToolButton } from '../ui';
import { Button, Text } from '../ui/controls';
import { Glyph } from '../ui/icons';
import { AnimatePresence, getOverlayTransition, motion, MOTION_PRESETS, useReducedMotion } from '../ui/motion';
import './figma.css';

const ToolButton = /** @type {import('react').ComponentType<any>} */ (RawToolButton);

/** @type {Record<string, string>} */
const PHASE_LABELS = Object.freeze({
  fetching_nodes: '正在读取设计稿节点',
  exporting_assets: '正在导出图标与切图',
  compiling_html: '正在生成页面布局',
  committing_canvas: '正在写入画布',
  done: '导入完成',
  error: '导入失败',
});

/**
 * Figma 导入非阻塞进度浮层胶囊
 * @param {{
 *   job: any,
 *   onDismiss?: (() => void) | null,
 *   onRetry?: (() => void) | null,
 * }} props
 */
export function FigmaImportProgress({ job, onDismiss = null, onRetry = null }) {
  const reduced = Boolean(useReducedMotion());
  const isError = job?.status === 'error' || job?.status === 'failed' || job?.phase === 'error';
  const isDone = job?.status === 'done' || job?.status === 'completed' || job?.phase === 'done';
  const total = Number.isFinite(job?.total) && job.total > 0 ? job.total : 0;
  const completed = Number.isFinite(job?.completed) && job.completed >= 0 ? job.completed : 0;
  const percent = total > 0 ? Math.min(100, Math.round((completed / total) * 100)) : (isDone ? 100 : 0);
  const warnings = Array.isArray(job?.warnings) ? job.warnings.filter(Boolean) : [];
  const label = job?.message || PHASE_LABELS[job?.phase] || '正在导入 Figma 设计稿';

  const fillClass = [
    'figma-progress-fill',
    isDone && 'figma-progress-fill--done',
    isError && 'figma-progress-fill--error',
  ].filter(Boolean).join(' ');

  const transition = /** @type {any} */ (getOverlayTransition(true, { reduced, pace: 'fast' }));

  return (
    <AnimatePresence>
      {job && (
        <motion.div
          key={job.jobId || 'figma-import-progress'}
          className="figma-progress-pill ui-card"
          role="status"
          aria-live="polite"
          data-testid="figma-import-progress"
          data-status={isError ? 'error' : (isDone ? 'done' : 'running')}
          initial={reduced ? { opacity: 0 } : { opacity: 0, ...MOTION_PRESETS.dialog.from }}
          animate={{ opacity: 1, ...MOTION_PRESETS.dialog.to }}
          exit={reduced ? { opacity: 0 } : { opacity: 0, ...MOTION_PRESETS.dialog.from }}
          transition={transition}
        >
          <div className="figma-progress-head">
            <div className="figma-progress-title">
              <Glyph
                name={isError ? 'CircleAlert' : (isDone ? 'CircleCheck' : 'FileCode2')}
                size={15}
              />
              <Text size="sm" weight="medium">{label}</Text>
            </div>
            <ToolButton
              size={14}
              label="关闭导入提示"
              icon="X"
              data-testid="figma-progress-dismiss"
              onClick={() => onDismiss?.()}
            />
          </div>

          <div className="figma-progress-bar" role="progressbar" aria-valuenow={percent} aria-valuemin={0} aria-valuemax={100}>
            <div className={fillClass} style={{ width: `${percent}%` }} />
          </div>

          {warnings.length > 0 && (
            <div className="figma-progress-warnings" data-testid="figma-progress-warnings">
              <span className="figma-progress-warning-head">
                <Glyph name="TriangleAlert" size={13} />
                <span>部分字体缺失，已使用相近字体回退</span>
              </span>
              {warnings.slice(0, 3).map((/** @type {string} */ item, /** @type {number} */ index) => (
                <span key={`${index}-${item}`}>{item}</span>
              ))}
            </div>
          )}

          <div className="figma-progress-footer">
            <span className="figma-progress-count" data-testid="figma-progress-count">
              {total > 0 ? `${completed} / ${total}` : (isDone ? '已完成' : '准备中')}
            </span>
            {isError && onRetry && (
              <Button
                size="sm"
                variant="secondary"
                label="重试"
                data-testid="figma-progress-retry"
                onClick={() => onRetry()}
              />
            )}
          </div>
        </motion.div>
      )}
    </AnimatePresence>
  );
}
