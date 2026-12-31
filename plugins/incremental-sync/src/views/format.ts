// Server snapshots use ISO strings; the plugin's local fallback stores epoch ms.
/** 统一远端 ISO 日期与本地毫秒时间戳。 */
export const toTimestamp = (value?: string | number) => {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  const parsed = Date.parse(typeof value === 'string' ? value : '');
  return Number.isFinite(parsed) ? parsed : Date.now();
};
// Older editor builds only read label/meta; keep them in sync so the list
// still shows a readable time and size there.
/** 将最近版本时间按本地时区显示，省略当天日期。 */
export const formatPluginTime = (value?: string | number) => {
  const date = new Date(toTimestamp(value));
  const now = new Date();
  const time = date.toLocaleTimeString(undefined, {
    hour: '2-digit',
    minute: '2-digit',
  });
  if (date.toDateString() === now.toDateString()) return time;
  const sameYear = date.getFullYear() === now.getFullYear();
  const day = date.toLocaleDateString(
    undefined,
    sameYear
      ? { month: '2-digit', day: '2-digit' }
      : { year: 'numeric', month: '2-digit', day: '2-digit' },
  );
  return `${day} ${time}`;
};
/** 按字节数选择便于版本列表阅读的单位。 */
export const formatPluginBytes = (bytes?: number) => {
  if (bytes === undefined || !Number.isFinite(bytes) || bytes < 0) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
};
