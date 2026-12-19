/**
 * 最终排布检查。
 *
 * 图纸在导出前必须是一张「完整矩阵」：每个坐标要么有豆（FILLED），
 * 要么明确是透明背景（TRANSPARENT），不允许出现既没色号又不透明的
 * 第三态。理论上颜色匹配永远有解，所以 ERROR 恒为 0；一旦不为 0
 * 说明管线里有环节跳过了格子，必须暴露出来而不是静默导出。
 */

import type { Pattern } from '@aipindou/registry';
import { EMPTY_CELL } from './match.js';

/** 有豆的有效格 */
export const CELL_FILLED = 1;
/** 透明背景格 */
export const CELL_TRANSPARENT = 0;
/** 异常格：既不透明也没有有效色号（管线 bug 信号） */
export const CELL_ERROR = 2;

export interface LayoutCheck {
  ok: boolean;
  filled: number;
  transparent: number;
  error: number;
  /** 周围 8 格没有同色的有效格数量（空间连续性指标） */
  isolated: number;
  issues: string[];
}

export function validateLayout(pattern: Pattern): LayoutCheck {
  const { cols, rows } = pattern.size;
  const { grid, palette } = pattern;
  const total = cols * rows;
  const issues: string[] = [];

  if (grid.length !== total) {
    issues.push(`格子数量 ${grid.length} 与规格 ${cols}×${rows} 不一致`);
  }

  let filled = 0;
  let transparent = 0;
  let error = 0;
  let isolated = 0;
  let outOfRange = 0;

  const limit = Math.min(grid.length, total);
  for (let y = 0; y < rows; y++) {
    for (let x = 0; x < cols; x++) {
      const i = y * cols + x;
      const v = grid[i]!;
      if (v === EMPTY_CELL) {
        transparent++;
        continue;
      }
      if (v > palette.length) {
        error++;
        outOfRange++;
        continue;
      }
      filled++;

      let same = 0;
      for (let dy = -1; dy <= 1 && same === 0; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          if (dx === 0 && dy === 0) continue;
          const nx = x + dx;
          const ny = y + dy;
          if (nx < 0 || nx >= cols || ny < 0 || ny >= rows) continue;
          if (grid[ny * cols + nx] === v) {
            same = 1;
            break;
          }
        }
      }
      if (same === 0) isolated++;
    }
  }

  if (outOfRange > 0) {
    issues.push(`${outOfRange} 个格子引用了不存在的色号`);
  }
  if (filled + transparent + error !== limit) {
    issues.push('格子状态统计不完整，存在未归类坐标');
  }

  return { ok: issues.length === 0, filled, transparent, error, isolated, issues };
}
