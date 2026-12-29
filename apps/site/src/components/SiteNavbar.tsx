import { useEffect, useState, type MouseEvent } from 'react';
import { AnimatePresence, motion, useReducedMotion } from 'motion/react';
import { Globe, Monitor } from 'lucide-react';
import {
  ExternalArrowIcon,
  LanguageSwitchIcon,
  MenuMorphIcon,
  ThemeMorphIcon,
} from '@zhoujieh/miyoo-design/icons';
import { useLocale } from '../i18n/LocaleContext';
import { useRouter, type SiteRoute } from '../router/RouterContext';
import { EASE_PRECISE, SITE_URLS, SPRING_SNAPPY } from '../data/siteData';

interface SiteNavbarProps {
  isDark: boolean;
  onToggleTheme: (event: MouseEvent<HTMLButtonElement>) => void;
}

const NAV_ITEMS: Array<{ route: SiteRoute; labelZh: string; labelEn: string }> = [
  { route: '/', labelZh: '首页', labelEn: 'Home' },
  { route: '/docs', labelZh: '文档', labelEn: 'Docs' },
  { route: '/changelog', labelZh: '更新日志', labelEn: 'Changelog' },
];

export function SiteNavbar({ isDark, onToggleTheme }: SiteNavbarProps) {
  const { isZh, toggleLocale } = useLocale();
  const { route, navigate } = useRouter();
  const prefersReduced = useReducedMotion();
  const [scrolled, setScrolled] = useState(false);
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);

  useEffect(() => {
    const onScroll = () => setScrolled(window.scrollY > 18);
    onScroll();
    window.addEventListener('scroll', onScroll, { passive: true });
    return () => window.removeEventListener('scroll', onScroll);
  }, []);

  useEffect(() => {
    if (!mobileMenuOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setMobileMenuOpen(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [mobileMenuOpen]);

  const handleNav = (event: MouseEvent<HTMLAnchorElement>, target: SiteRoute) => {
    event.preventDefault();
    setMobileMenuOpen(false);
    navigate(target);
  };

  const lockupSrc = isZh
    ? isDark
      ? '/lockup-zh-canvas-reverse.svg'
      : '/lockup-zh-canvas-mono-black.svg'
    : isDark
      ? '/lockup-en-canvas-reverse.svg'
      : '/lockup-en-canvas-mono-black.svg';

  return (
    <header className="site-header" data-scrolled={scrolled} data-menu-open={mobileMenuOpen}>
      <div className="site-header-inner">
        <div className="site-nav-left">
          <a
            href="/"
            className="site-brand-link"
            aria-label={isZh ? '米由设计首页' : 'MiYoo Canvas Home'}
            onClick={event => handleNav(event, '/')}
          >
            <img
              className="site-brand-lockup"
              src={lockupSrc}
              alt={isZh ? '米由设计' : 'MiYoo Canvas'}
            />
          </a>

          <nav className="site-nav-links" aria-label={isZh ? '主导航' : 'Primary navigation'}>
            {NAV_ITEMS.map(item => {
              const active = route === item.route;
              return (
                <a
                  key={item.route}
                  href={item.route}
                  className="site-nav-link"
                  data-active={active}
                  aria-current={active ? 'page' : undefined}
                  onClick={event => handleNav(event, item.route)}
                >
                  {active ? (
                    <motion.span
                      layoutId="site-nav-active-pill"
                      className="site-nav-active-pill"
                      transition={prefersReduced ? { duration: 0 } : SPRING_SNAPPY}
                    />
                  ) : null}
                  <span className="site-nav-link-label">
                    {isZh ? item.labelZh : item.labelEn}
                  </span>
                </a>
              );
            })}
          </nav>
        </div>

        <div className="site-nav-right">
          <div className="site-utility-group">
            <button
              type="button"
              className="site-icon-btn"
              onClick={toggleLocale}
              aria-label={isZh ? 'Switch to English' : '切换为中文'}
              title={isZh ? 'Switch to English' : '切换为中文'}
            >
              <LanguageSwitchIcon size={15} strokeWidth={1.8} />
            </button>

            <button
              type="button"
              className="site-icon-btn"
              onClick={onToggleTheme}
              aria-label={
                isZh
                  ? isDark
                    ? '切换为浅色主题'
                    : '切换为深色主题'
                  : isDark
                    ? 'Switch to light theme'
                    : 'Switch to dark theme'
              }
              title={
                isZh
                  ? isDark
                    ? '切换为浅色主题'
                    : '切换为深色主题'
                  : isDark
                    ? 'Switch to light theme'
                    : 'Switch to dark theme'
              }
            >
              <ThemeMorphIcon isDark={isDark} size={15} strokeWidth={1.8} />
            </button>

            <button
              type="button"
              className="site-icon-btn site-mobile-menu-btn"
              onClick={() => setMobileMenuOpen(prev => !prev)}
              aria-expanded={mobileMenuOpen}
              aria-controls="site-mobile-nav-panel"
              aria-label={
                isZh
                  ? mobileMenuOpen
                    ? '关闭导航菜单'
                    : '打开导航菜单'
                  : mobileMenuOpen
                    ? 'Close navigation menu'
                    : 'Open navigation menu'
              }
            >
              <MenuMorphIcon open={mobileMenuOpen} size={16} strokeWidth={1.9} />
            </button>
          </div>

          <div className="site-portal-entries">
            <a
              href={SITE_URLS.publicReview}
              target="_blank"
              rel="noopener noreferrer"
              className="site-btn site-btn-subtle"
            >
              <Globe size={14} strokeWidth={1.8} aria-hidden="true" />
              <span>{isZh ? '公网评审台' : 'Review Hub'}</span>
            </a>

            <a
              href={SITE_URLS.localCanvas}
              target="_blank"
              rel="noopener noreferrer"
              className="site-btn site-btn-primary"
            >
              <Monitor size={14} strokeWidth={1.9} aria-hidden="true" />
              <span>{isZh ? '打开本地画布' : 'Open Local Canvas'}</span>
              <ExternalArrowIcon size={13} strokeWidth={2} />
            </a>
          </div>
        </div>
      </div>

      {/* Compact mobile navigation drawer */}
      <AnimatePresence>
        {mobileMenuOpen ? (
          <motion.nav
            id="site-mobile-nav-panel"
            className="site-mobile-drawer"
            aria-label={isZh ? '移动导航' : 'Mobile navigation'}
            initial={prefersReduced ? false : { opacity: 0, y: -8 }}
            animate={{ opacity: 1, y: 0 }}
            exit={prefersReduced ? undefined : { opacity: 0, y: -8 }}
            transition={{ duration: 0.2, ease: EASE_PRECISE }}
          >
            <div className="site-mobile-drawer-links">
              {NAV_ITEMS.map(item => {
                const active = route === item.route;
                return (
                  <a
                    key={item.route}
                    href={item.route}
                    className="site-mobile-nav-link"
                    data-active={active}
                    aria-current={active ? 'page' : undefined}
                    onClick={event => handleNav(event, item.route)}
                  >
                    <span>{isZh ? item.labelZh : item.labelEn}</span>
                    {active ? <span className="site-mobile-active-dot" aria-hidden="true" /> : null}
                  </a>
                );
              })}
            </div>
            <div className="site-mobile-drawer-divider" />
            <div className="site-mobile-drawer-actions">
              <a
                href={SITE_URLS.publicReview}
                target="_blank"
                rel="noopener noreferrer"
                className="site-mobile-nav-ext"
                onClick={() => setMobileMenuOpen(false)}
              >
                <Globe size={14} strokeWidth={1.8} aria-hidden="true" />
                <span>{isZh ? '公网评审台' : 'Review Hub'}</span>
                <ExternalArrowIcon size={13} />
              </a>
              <a
                href={SITE_URLS.localCanvas}
                target="_blank"
                rel="noopener noreferrer"
                className="site-btn site-btn-primary site-mobile-primary-cta"
                onClick={() => setMobileMenuOpen(false)}
              >
                <Monitor size={14} strokeWidth={1.9} aria-hidden="true" />
                <span>{isZh ? '打开本地画布' : 'Open Local Canvas'}</span>
                <ExternalArrowIcon size={13} strokeWidth={2} />
              </a>
            </div>
          </motion.nav>
        ) : null}
      </AnimatePresence>
    </header>
  );
}
