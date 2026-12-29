import { motion, useReducedMotion } from 'motion/react';
import { ExternalArrowIcon } from '@zhoujieh/miyoo-design/icons';
import { useLocale } from '../i18n/LocaleContext';
import { CHANGELOG_RELEASES } from '../data/changelogData';
import { EASE_PRECISE, SITE_URLS } from '../data/siteData';

export function ChangelogPage() {
  const { isZh, pick } = useLocale();
  const prefersReduced = useReducedMotion();

  return (
    <main className="subpage-shell">
      <div className="site-container changelog-wrap">
        <header className="subpage-header">
          <span className="subpage-eyebrow">{isZh ? '版本演进' : 'Changelog'}</span>
          <h1>{isZh ? '更新日志' : 'Release History'}</h1>
          <p>
            {isZh
              ? '记录米由设计每次关键能力演进与体验打磨。完整历史版本可在 GitHub Releases 查阅'
              : 'Key milestones and refinements across MiYoo Canvas releases. Full archive is available on GitHub Releases.'}
          </p>
          <a
            href={SITE_URLS.githubReleases}
            target="_blank"
            rel="noopener noreferrer"
            className="site-link-action"
          >
            <span>{isZh ? '前往 GitHub Releases' : 'View on GitHub Releases'}</span>
            <ExternalArrowIcon size={13} />
          </a>
        </header>

        <div className="timeline-list">
          {CHANGELOG_RELEASES.map((release, index) => {
            const isLatest = index === 0;
            return (
              <motion.article
                key={release.version}
                className="timeline-item"
                data-latest={isLatest}
                initial={prefersReduced ? false : { opacity: 0, y: 14 }}
                whileInView={prefersReduced ? undefined : { opacity: 1, y: 0 }}
                viewport={{ once: true, amount: 0.15 }}
                transition={{ duration: 0.4, delay: Math.min(index * 0.03, 0.15), ease: EASE_PRECISE }}
              >
                <div className="timeline-rail">
                  <div className="timeline-version-row">
                    {isLatest ? <span className="timeline-latest-dot" aria-hidden="true" /> : null}
                    <span className="timeline-version">{release.version}</span>
                  </div>
                  <time className="timeline-date">{release.date}</time>
                </div>

                <div className="timeline-body">
                  <h2>{pick(release.headline)}</h2>
                  <ul className="timeline-entries">
                    {release.entries.map(entry => (
                      <li key={entry.title.en} className="timeline-entry">
                        <span className="timeline-kind" data-kind={entry.kind}>
                          {entry.kind === 'feature'
                            ? isZh
                              ? '新增'
                              : 'Feature'
                            : isZh
                              ? '优化'
                              : 'Fix'}
                        </span>
                        <div className="timeline-entry-body">
                          <strong>{pick(entry.title)}</strong>
                          <p>{pick(entry.detail)}</p>
                        </div>
                      </li>
                    ))}
                  </ul>
                </div>
              </motion.article>
            );
          })}
        </div>
      </div>
    </main>
  );
}
