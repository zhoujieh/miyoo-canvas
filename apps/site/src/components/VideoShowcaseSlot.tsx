import { useState } from 'react';
import { AnimatePresence, motion, useReducedMotion } from 'motion/react';
import { PlayPauseIcon } from '@zhoujieh/miyoo-design/icons';
import { useLocale } from '../i18n/LocaleContext';
import { EASE_PRECISE, VIDEO_CHAPTERS } from '../data/siteData';

export function VideoShowcaseSlot() {
  const { isZh, pick } = useLocale();
  const prefersReduced = useReducedMotion();
  const [activeId, setActiveId] = useState(VIDEO_CHAPTERS[0].id);

  const activeChapter =
    VIDEO_CHAPTERS.find(chapter => chapter.id === activeId) ?? VIDEO_CHAPTERS[0];

  return (
    <section className="site-section" aria-labelledby="video-slot-heading">
      <div className="site-container">
        <header className="section-header-split">
          <h2 id="video-slot-heading" className="section-heading">
            {isZh ? '完整流程演示，视频筹备中' : 'Full walkthrough video in preparation.'}
          </h2>
          <p className="section-sub">
            {isZh
              ? '当前交互仍在持续打磨，本槽位已预留章节与 16:9 静态封面结构，交互定稿后将直接替换为 MP4 实录'
              : 'Interactions are being refined. This 16:9 frame reserves chapter navigation and will swap directly to the final MP4 recording once locked.'}
          </p>
        </header>

        <motion.div
          className="video-frame"
          initial={prefersReduced ? false : { opacity: 0, y: 14 }}
          whileInView={prefersReduced ? undefined : { opacity: 1, y: 0 }}
          viewport={{ once: true, amount: 0.2 }}
          transition={{ duration: 0.45, ease: EASE_PRECISE }}
        >
          {/* Minimal 1px Hairline 16:9 Poster Stage (Zero purple aura) */}
          <div
            className="video-stage"
            data-chapter={activeChapter.id}
            role="region"
            aria-label={pick(activeChapter.title)}
          >
            <div className="video-stage-top">
              <span className="video-meta-mono">
                {isZh ? 'MP4 实录槽位 · 交互定稿后替换' : 'MP4 SLOT · PENDING FINAL INTERACTION LOCK'}
              </span>
              <span className="video-meta-mono">02:35 · 1080p</span>
            </div>

            {/* Subtle monochrome software wireframe poster */}
            <div className="video-poster-wireframe" aria-hidden="true">
              <div className="vpw-rail">
                <span className="vpw-line" />
                <span className="vpw-line short" />
                <span className="vpw-line short" />
              </div>
              <div className="vpw-canvas">
                <div className="vpw-board">
                  <div className="vpw-board-head" />
                  <div className="vpw-board-row" />
                  <div className="vpw-board-row short" />
                  <div className="vpw-board-anchor" />
                </div>
              </div>
              <div className="vpw-inspector">
                <span className="vpw-line" />
                <span className="vpw-line short" />
              </div>
            </div>

            <div className="video-stage-center">
              <div className="video-play-btn" aria-hidden="true">
                <PlayPauseIcon playing={false} size={16} />
              </div>
              <AnimatePresence mode="wait">
                <motion.div
                  key={activeChapter.id}
                  className="video-stage-copy"
                  initial={prefersReduced ? false : { opacity: 0, y: 4 }}
                  animate={{ opacity: 1, y: 0 }}
                  exit={prefersReduced ? undefined : { opacity: 0, y: -4 }}
                  transition={{ duration: 0.18, ease: EASE_PRECISE }}
                >
                  <p className="video-stage-title">{pick(activeChapter.title)}</p>
                  <p className="video-stage-desc">{pick(activeChapter.summary)}</p>
                </motion.div>
              </AnimatePresence>
            </div>
          </div>

          {/* 3-Column 1px Hairline Chapter Switcher */}
          <div className="video-chapters" role="tablist" aria-label={isZh ? '视频章节' : 'Video chapters'}>
            {VIDEO_CHAPTERS.map(chapter => {
              const active = chapter.id === activeChapter.id;
              return (
                <button
                  key={chapter.id}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  className="video-chapter-btn"
                  data-active={active}
                  onClick={() => setActiveId(chapter.id)}
                >
                  <span className="video-chapter-time">{chapter.time}</span>
                  <span className="video-chapter-label">{pick(chapter.title)}</span>
                </button>
              );
            })}
          </div>
        </motion.div>
      </div>
    </section>
  );
}
