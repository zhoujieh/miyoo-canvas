// @ts-check
export function formatAnnotationTime(/** @type {any} */ value, now = new Date()) {
  if (!value) return '';
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return '';
  const year = date.getFullYear() === now.getFullYear() ? '' : date.getFullYear() + '/';
  return year + (date.getMonth() + 1) + '/' + date.getDate() + ' ' +
    String(date.getHours()).padStart(2, '0') + ':' + String(date.getMinutes()).padStart(2, '0');
}

const relative = new Intl.RelativeTimeFormat('zh-CN', { numeric: 'auto' });

export function relativeAnnotationTime(/** @type {any} */ value, now = Date.now()) {
  const difference = Date.parse(value) - now;
  if (!Number.isFinite(difference)) return '';
  const seconds = difference / 1000;
  if (Math.abs(seconds) < 60) return '刚刚';
  const units = [[31536000, 'year'], [2592000, 'month'], [86400, 'day'], [3600, 'hour'], [60, 'minute']];
  const found = units.find((/** @type {any} */ [scale]) => Math.abs(seconds) >= scale);
  const [scale, unit] = /** @type {[number, Intl.RelativeTimeFormatUnit]} */ (found ?? units[units.length - 1]);
  return relative.format(Math.trunc(seconds / scale), unit);
}
