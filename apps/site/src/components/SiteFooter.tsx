import { ExternalArrowIcon } from '@zhoujieh/miyoo-design/icons';
import { motion, useReducedMotion } from 'motion/react';
import { useLocale } from '../i18n/LocaleContext';
import { useRouter } from '../router/RouterContext';
import { EASE_PRECISE, SITE_URLS } from '../data/siteData';

export function SiteFooter() {
  const { isZh } = useLocale();
  const { navigate } = useRouter();
  const prefersReduced = useReducedMotion();

  return (
    <footer className="site-footer">
      <div className="site-footer-matrix">
        <motion.div
          className="site-footer-brand-col"
          initial={prefersReduced ? false : { opacity: 0, y: 16 }}
          whileInView={prefersReduced ? undefined : { opacity: 1, y: 0 }}
          viewport={{ once: true, amount: 0.2 }}
          transition={{ duration: 0.55, ease: EASE_PRECISE }}
        >
          <svg
            className="site-footer-supergraphic"
            viewBox="0 0 240 200"
            role="img"
            aria-label={isZh ? '米由 oó 超级符号' : 'MiYoo oó supergraphic'}
          >
            <path
              fill="currentColor"
              fillOpacity="0.16"
              fillRule="nonzero"
              d="M60.7 190Q45 190 32.1 182.7Q19.1 175.4 11.5 162.8Q4 150.2 4 134Q4 117.8 11.5 105.2Q19.1 92.6 32 85.3Q44.8 78 60.7 78Q76.3 78 89.1 85.3Q102 92.6 109.6 105.2Q117.3 117.8 117.3 134Q117.3 150.2 109.6 162.9Q102 175.6 89.1 182.8Q76.3 190 60.7 190M60.7 166.3Q69.2 166.3 75.9 162.2Q82.6 158.1 86.5 150.8Q90.3 143.5 90.3 134Q90.3 124.7 86.5 117.4Q82.6 110.1 75.9 105.9Q69.2 101.7 60.7 101.7Q51.9 101.7 45.2 105.9Q38.5 110.1 34.6 117.4Q30.8 124.7 30.8 134Q30.8 143.5 34.6 150.8Q38.5 158.1 45.2 162.2Q51.9 166.3 60.7 166.3ZM179.5 190Q163.7 190 150.8 182.7Q137.8 175.4 130.3 162.8Q122.7 150.2 122.7 134Q122.7 117.8 130.3 105.2Q137.8 92.6 150.7 85.3Q163.5 78 179.5 78Q195 78 207.8 85.3Q220.7 92.6 228.4 105.2Q236 117.8 236 134Q236 150.2 228.4 162.9Q220.7 175.6 207.8 182.8Q195 190 179.5 190M179.5 166.3Q187.9 166.3 194.6 162.2Q201.3 158.1 205.2 150.8Q209 143.5 209 134Q209 124.7 205.2 117.4Q201.3 110.1 194.6 105.9Q187.9 101.7 179.5 101.7Q170.6 101.7 163.9 105.9Q157.2 110.1 153.3 117.4Q149.5 124.7 149.5 134Q149.5 143.5 153.3 150.8Q157.2 158.1 163.9 162.2Q170.6 166.3 179.5 166.3Z"
            />
            <path fill="var(--iris)" d="M190 65 L166 65 L198 38 L222 38 Z" />
          </svg>
          <p className="site-footer-tagline">
            {isZh
              ? '克制、清晰、可验证。真实页面直接上画板，让每次界面评审直达代码'
              : 'Restrained, legible, verifiable. Live pages straight on canvas so every review reaches code.'}
          </p>
        </motion.div>

        <div className="site-footer-cols">
          <div className="site-footer-col">
            <h3>{isZh ? '产品' : 'Product'}</h3>
            <a
              href="/"
              onClick={event => {
                event.preventDefault();
                navigate('/');
              }}
            >
              {isZh ? '首页' : 'Home'}
            </a>
            <a href={SITE_URLS.localCanvas} target="_blank" rel="noopener noreferrer">
              <span>{isZh ? '打开本地画布' : 'Open Local Canvas'}</span>
              <ExternalArrowIcon size={13} />
            </a>
            <a href={SITE_URLS.publicReview} target="_blank" rel="noopener noreferrer">
              <span>{isZh ? '公网评审台' : 'Review Hub'}</span>
              <ExternalArrowIcon size={13} />
            </a>
          </div>

          <div className="site-footer-col">
            <h3>{isZh ? '文档与资源' : 'Resources'}</h3>
            <a
              href="/docs"
              onClick={event => {
                event.preventDefault();
                navigate('/docs');
              }}
            >
              {isZh ? '使用文档' : 'Documentation'}
            </a>
            <a
              href="/changelog"
              onClick={event => {
                event.preventDefault();
                navigate('/changelog');
              }}
            >
              {isZh ? '更新日志' : 'Changelog'}
            </a>
            <a href={SITE_URLS.githubRepo} target="_blank" rel="noopener noreferrer">
              <span>{isZh ? '开源仓库' : 'GitHub Repository'}</span>
              <ExternalArrowIcon size={13} />
            </a>
          </div>

          <div className="site-footer-col">
            <h3>{isZh ? '米由矩阵' : 'MiYoo Ecosystem'}</h3>
            <a href={SITE_URLS.portalHome} target="_blank" rel="noopener noreferrer">
              <span>{isZh ? '米由门户' : 'MiYoo Portal'}</span>
              <ExternalArrowIcon size={13} />
            </a>
            <a href={SITE_URLS.designSystem} target="_blank" rel="noopener noreferrer">
              <span>{isZh ? '米由设计系统' : 'MiYoo Design System'}</span>
              <ExternalArrowIcon size={13} />
            </a>
            <a href={SITE_URLS.githubIssues} target="_blank" rel="noopener noreferrer">
              <span>{isZh ? '问题反馈' : 'Issue Tracker'}</span>
              <ExternalArrowIcon size={13} />
            </a>
          </div>
        </div>
      </div>

      <div className="site-footer-legal">
        <span>{isZh ? '© 2026 米由设计' : '© 2026 MiYoo Canvas'}</span>
        <div className="site-footer-beian">
          <a href={SITE_URLS.icpUrl} target="_blank" rel="noopener noreferrer">
            湘ICP备2026024787号-2
          </a>
          <a href={SITE_URLS.mpsUrl} target="_blank" rel="noopener noreferrer">
            <img
              src="/mps-beian.png"
              alt={isZh ? '公安备案标识' : 'MPS Filing Badge'}
              width={14}
              height={14}
              className="mps-badge-img"
            />
            <span>湘公网安备43072602000277号</span>
          </a>
        </div>
      </div>
    </footer>
  );
}
