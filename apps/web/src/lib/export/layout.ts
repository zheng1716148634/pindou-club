/**
 * 导出图纸的格子与标注尺寸。
 *
 * 抽成纯函数是因为画布渲染依赖 DOM，而这些规则必须能在 Node 里单测：
 * 用户照着图纸摆豆，色号看不清 = 导出失败。
 */

/** 带色号时每格至少这么宽，三字符（如 F16）才站得住 */
const MIN_CODE_CELL_PX = 16;

export function pickExportCellPx(longest: number, showCodes: boolean): number {
  if (!showCodes) {
    if (longest <= 29) return 18;
    if (longest <= 58) return 14;
    if (longest <= 87) return 10;
    return 8;
  }
  if (longest <= 29) return 28;
  if (longest <= 58) return 22;
  if (longest <= 87) return 18;
  return MIN_CODE_CELL_PX;
}

/** 模式要求画色号时一律画。格宽不够是 pickExportCellPx 的事，不能静默丢掉。 */
export function shouldDrawCellCodes(showCodes: boolean, _cellPx: number): boolean {
  return showCodes;
}

export function codeFontPx(cellPx: number, codeLength = 3): number {
  // 与画布预览一致：字号占格宽约四成；四字符缩小以免溢出
  const ratio = codeLength >= 4 ? 0.32 : 0.4;
  return Math.max(6, Math.floor(cellPx * ratio));
}

/**
 * 坐标轴步长。市面图纸（四边 1..N）在大格上每格都标；
 * 格子变密后改逢 5 / 10，否则数字互相覆盖。
 */
export function axisLabelStep(cellPx: number): number {
  if (cellPx >= 18) return 1;
  if (cellPx >= 14) return 5;
  return 10;
}

/** 四边轴号边距。按最大行/列的位数留空，避免 "116" 被裁切。 */
export function axisGutterPx(cellPx: number, maxIndex: number): number {
  const digits = String(Math.max(1, maxIndex)).length;
  const glyph = Math.max(8, Math.floor(cellPx * 0.4));
  return Math.max(cellPx, 10 + digits * glyph);
}

export function shouldLabelAxis(index1: number, last: number, step: number): boolean {
  if (index1 === 1 || index1 === last) return true;
  return index1 % step === 0;
}

/**
 * 图例文案。市面图纸习惯 `H7(332)`：括号里是该色号的颗数。
 * 袋数仍要并列，否则用户还得自己换算采购量。
 */
export function legendEntryLabel(code: string, beads: number, bags: number): string {
  return `${code} (${beads})  · ${bags}袋`;
}

/**
 * 底部流式色卡条中单个条目的宽度（彩色 chip + 颗数）。
 * 宽度用固定估算而非 measureText，保证排版高度可在创建画布前算完。
 */
export function legendItemWidth(code: string, beads: number): number {
  const chipW = Math.max(24, code.length * 7 + 12);
  const countW = Math.max(16, String(beads).length * 7 + 4);
  return chipW + 5 + countW;
}

/** 流式色卡条按可用宽度换行，返回行数与该行条目分布 */
export function flowLegendRows(
  entries: { color: { code: string }; beads: number }[],
  maxWidth: number,
  gap: number,
): number {
  if (entries.length === 0) return 0;
  let rows = 1;
  let x = 0;
  for (const entry of entries) {
    const w = legendItemWidth(entry.color.code, entry.beads);
    if (x > 0 && x + w > maxWidth) {
      rows++;
      x = 0;
    }
    x += w + gap;
  }
  return rows;
}

/** 图纸页眉的品牌名（不是水印，只在页眉出现一次） */
export const BRAND_TEXT = '豆豆，豆豆飞';
