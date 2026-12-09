export function formatAnnotationTime(value, now = new Date()) {
  if (!value) return '';
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return '';
  const year = date.getFullYear() === now.getFullYear() ? '' : date.getFullYear() + '/';
  return year + (date.getMonth() + 1) + '/' + date.getDate() + ' ' +
    String(date.getHours()).padStart(2, '0') + ':' + String(date.getMinutes()).padStart(2, '0');
}
