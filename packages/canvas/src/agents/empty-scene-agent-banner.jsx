// @ts-check
import React from 'react';
import { AgentBrandGlyph } from '../ui/icons';
import { AnimatePresence, MOTION_DURATION, MOTION_EASE, motion, useReducedMotion } from '../ui/motion';
import { SceneWorkingRing } from './scene-working-ring';
import '../ui/branched-menu.css';

const EMPTY_AGENTS = /** @type {readonly any[]} */ (Object.freeze([]));

/**
 * 0 画板空场景非侵入式 AI 准备胶囊：
 * 仅在当前场景无画板且有活跃 Agent 命中该场景时渲染；一旦 AI 写入占位板（scene.boards.length > 0），立即退场。
 */
export function EmptySceneAgentBanner(/** @type {any} */ {
  scene = null,
  agents = EMPTY_AGENTS,
  canCollaborateAgent = true,
}) {
  const reduced = Boolean(useReducedMotion());
  const isEmptyScene = Boolean(
    scene
    && scene.id
    && !String(scene.id).startsWith(':')
    && (scene.boards?.length ?? 0) === 0,
  );
  const activeList = canCollaborateAgent && isEmptyScene && Array.isArray(agents)
    ? agents.filter(agent => agent && agent.agentId)
    : EMPTY_AGENTS;
  const visible = activeList.length > 0;

  if (!canCollaborateAgent) return null;

  const enterTransition = reduced
    ? { duration: MOTION_DURATION.reduced, ease: MOTION_EASE.out }
    : { default: { duration: MOTION_DURATION.base, ease: MOTION_EASE.out }, opacity: { duration: 0 } };
  const exitTransition = {
    duration: reduced ? MOTION_DURATION.reduced : MOTION_DURATION.exit,
    ease: MOTION_EASE.in,
  };

  return (
    <div className="empty-scene-agent-banner-anchor" aria-live="polite">
      <AnimatePresence>
        {visible && (
          <motion.div
            key={scene.id}
            className="empty-scene-agent-banner"
            role="status"
            data-testid="empty-scene-agent-banner"
            data-scene-id={scene.id}
            data-agent-count={activeList.length}
            initial={reduced ? { opacity: 1 } : { opacity: 1, y: 6, scale: 0.98 }}
            animate={{ opacity: 1, y: 0, scale: 1, transition: enterTransition }}
            exit={reduced ? { opacity: 0, transition: exitTransition } : { opacity: 0, y: 4, scale: 0.98, transition: exitTransition }}
          >
            {activeList.map(agent => {
              const statusText = agent.label || agent.actionLabel || '准备中';
              return (
                <span
                  key={agent.agentId}
                  className="empty-scene-agent-chip"
                  data-agent-id={agent.agentId}
                  data-agent-brand={agent.brand || 'fallback'}
                  style={agent.color ? /** @type {any} */ ({ '--agent-color': agent.color }) : undefined}
                >
                  <SceneWorkingRing size={14} color={agent.color} />
                  {agent.brand && (
                    <span className="empty-scene-agent-brand" aria-hidden="true">
                      <AgentBrandGlyph brand={agent.brand} size={13} />
                    </span>
                  )}
                  <strong className="empty-scene-agent-name">{agent.name}</strong>
                  <span className="empty-scene-agent-status">{statusText}</span>
                </span>
              );
            })}
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}
