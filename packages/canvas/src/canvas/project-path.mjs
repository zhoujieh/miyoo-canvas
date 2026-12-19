export function projectSlugFromLocation(pathname = typeof window !== 'undefined' ? window.location.pathname : '/') {
  if (typeof pathname !== 'string' || pathname === '/') return null;
  const match = /^\/([^/]+)(?:\/|$)/.exec(pathname);
  return match ? decodeURIComponent(match[1]) : null;
}

export function projectBasePath(pathname) {
  const slug = projectSlugFromLocation(pathname);
  return slug ? '/' + encodeURIComponent(slug) : '';
}

export function projectUrl(targetPath, pathname) {
  const clean = targetPath.startsWith('/') ? targetPath : '/' + targetPath;
  return projectBasePath(pathname) + clean;
}

export function readPageToken(doc = typeof document !== 'undefined' ? document : null) {
  return doc?.querySelector?.('meta[name="miyoo-page-token"]')?.getAttribute?.('content') || '';
}

export function withPageTokenHeaders(headers = {}, doc) {
  const token = readPageToken(doc);
  return token ? { ...headers, 'X-Miyoo-Page-Token': token } : { ...headers };
}
