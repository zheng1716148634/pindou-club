/**
 * 图纸统一样式：画布预览与 PNG / PDF 导出共用同一套配色，
 * 保证屏幕所见与导出结果一致。
 *
 * 设计取向：浅灰细网格 + 粉色 5/10 格辅助线 + 金色系色号，
 * 整体缩小观看时页面更干净，不会出现大片高对比噪点。
 */
import { relativeLuminance, type RGB } from '@aipindou/core';

/** 细网格：比原来更浅，避免把色块压脏 */
export const GRID_THIN_COLOR = 'rgba(0, 0, 0, 0.10)';

/** 主网格（每 10 格）粉色实线；辅助线（每 5 格）粉色虚线 */
export const GRID_PINK_MAJOR = '#e0859c';
export const GRID_PINK_HALF = '#eab3c2';
export const GRID_MAJOR_STEP = 10;
export const GRID_HALF_STEP = 5;

/** 色号字色：深色豆用柔亮金，浅色豆用暖深金，克制一点更耐看 */
export const CODE_GOLD_LIGHT = '#FFF7DB';
export const CODE_GOLD_DARK = '#8E7C4A';

/**
 * 根据豆子底色选择色号文字颜色。
 * 0.29 是两个候选色的对比度平衡点（WCAG 相对亮度）。
 */
export function codeTextColor(rgb: RGB): string {
  return relativeLuminance(rgb) > 0.29 ? CODE_GOLD_DARK : CODE_GOLD_LIGHT;
}
