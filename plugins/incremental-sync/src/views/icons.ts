/** 绘制文件列表和状态栏共用的云朵轮廓。 */
const cloud = (color: string) =>
  `<svg viewBox="0 0 24 24" fill="none" stroke="${color}" stroke-width="2"><path d="M7 18h10a4 4 0 0 0 .6-7.96A6 6 0 0 0 6.2 9.2 4.5 4.5 0 0 0 7 18Z"/></svg>`;
/** 绘制同步完成时的对勾。 */
const check = (color: string) =>
  `<svg viewBox="0 0 24 24" fill="none" stroke="${color}" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg>`;
/** 绘制出现冲突时的警示标识。 */
const warningTriangle = (color: string) =>
  `<svg viewBox="0 0 24 24" fill="none" stroke="${color}" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M10.29 3.86 1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0Z"/><line x1="12" y1="9" x2="12" y2="13"/><line x1="12" y1="17" x2="12.01" y2="17"/></svg>`;
// Status icons are the plugin's choice: check = synced, triangle = conflicts, cross = failure.
export const ICONS = {
  success: check('#3fb950'),
  warning: warningTriangle('#d29922'),
  error: cloud('#f85149'),
  info: cloud('currentColor'),
};
// File-list badges keep the cloud, colored by state.
export const BADGES = {
  success: cloud('#3fb950'),
  warning: cloud('#d29922'),
  error: cloud('#f85149'),
};
