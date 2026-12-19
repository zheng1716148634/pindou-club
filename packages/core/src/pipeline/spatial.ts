/**
 * 空间连续性整理。
 *
 * 颜色匹配是逐格独立做的，格子之间没有约束，于是会出现：
 * 大色块里零星几格跳到近似色、连续区域的边缘被磨出毛刺、
 * 小色块内部断裂。这里在「颜色匹配 + 分区合并」之后补一道空间收敛。
 *
 * 关键约束：不是多数投票。只有当「本格颜色与邻域主色本来就足够接近」
 * 时才允许收敛，因此五官、高光、轮廓这些真正不同的颜色永远不会被投票吃掉；
 * 关键区域与纹理区域整格跳过，交由细节保护机制处理。
 */

import type { PaletteColor } from '@aipindou/registry';
import { deltaE2000 } from '../color/ciede2000.js';
import type { Lab } from '../color/convert.js';
import { collectProtectedColors, type DetailMasks } from './detail.js';
import { EMPTY_CELL } from './match.js';

export interface SpatialOptions {
  /** 允许收敛的最大色差：只合并「本来就几乎同色」的格子 */
  maxDeltaE?: number;
  /** 迭代轮数：边缘毛刺往往要两轮才收干净 */
  passes?: number;
}

export interface SpatialResult {
  /** 被收敛到邻域主色的格子数 */
  replacedCells: number;
  /** 检测到的孤立异常格（含被保护保留的） */
  isolatedCells: number;
  /** 其中因为承载细节而保留的孤立格 */
  keptIsolatedCells: number;
}

const DEFAULT_MAX_DELTA_E = 10;
const DEFAULT_PASSES = 2;
/** 邻域主色至少占这么多票才允许收敛，避免小色块边缘被蚕食 */
const MIN_MAJORITY = 4;

export function refillIsolatedCells(
  grid: Uint16Array,
  cols: number,
  rows: number,
  colors: PaletteColor[],
  masks?: DetailMasks,
  options: SpatialOptions = {},
): SpatialResult {
  const maxDeltaE = options.maxDeltaE ?? DEFAULT_MAX_DELTA_E;
  const passes = options.passes ?? DEFAULT_PASSES;
  const n = cols * rows;

  // 关键细节与纹理区域不参与收敛
  const protectedCells = new Uint8Array(n);
  if (masks) {
    for (let i = 0; i < n; i++) {
      if (masks.critical[i] === 1 || masks.texture[i] === 1) protectedCells[i] = 1;
    }
  }

  const deltaCache = new Map<number, number>();
  const deltaOf = (a: number, b: number): number => {
    const key = a < b ? a * 65536 + b : b * 65536 + a;
    let d = deltaCache.get(key);
    if (d === undefined) {
      d = deltaE2000(colors[a - 1]!.lab as Lab, colors[b - 1]!.lab as Lab);
      deltaCache.set(key, d);
    }
    return d;
  };

  let replacedCells = 0;
  let isolatedCells = 0;
  let keptIsolatedCells = 0;

  const tally = new Map<number, number>();
  for (let pass = 0; pass < passes; pass++) {
    const snapshot = grid.slice();
    let changed = 0;

    for (let y = 0; y < rows; y++) {
      for (let x = 0; x < cols; x++) {
        const i = y * cols + x;
        const own = snapshot[i]!;
        if (own === EMPTY_CELL) continue;

        tally.clear();
        let neighborTotal = 0;
        for (let dy = -1; dy <= 1; dy++) {
          for (let dx = -1; dx <= 1; dx++) {
            if (dx === 0 && dy === 0) continue;
            const nx = x + dx;
            const ny = y + dy;
            if (nx < 0 || nx >= cols || ny < 0 || ny >= rows) continue;
            const v = snapshot[ny * cols + nx]!;
            if (v === EMPTY_CELL) continue;
            neighborTotal++;
            tally.set(v, (tally.get(v) ?? 0) + 1);
          }
        }
        if (neighborTotal === 0) continue;

        let majority = EMPTY_CELL;
        let majorityCount = 0;
        for (const [v, count] of tally) {
          if (count > majorityCount) {
            majorityCount = count;
            majority = v;
          }
        }

        const sameNeighbors = tally.get(own) ?? 0;
        // 已有两格同色邻居，说明它属于某个连续色块，不动
        if (sameNeighbors >= 2) continue;

        if (pass === 0) {
          isolatedCells++;
          if (protectedCells[i] === 1) {
            keptIsolatedCells++;
            continue;
          }
        }

        if (protectedCells[i] === 1) continue;
        if (majority === EMPTY_CELL || majority === own) continue;
        // 邻域主色必须足够强势，且与本格本来就接近——不做多数投票替换
        if (majorityCount < MIN_MAJORITY) continue;
        if (deltaOf(own, majority) > maxDeltaE) continue;

        grid[i] = majority;
        changed++;
      }
    }

    replacedCells += changed;
    if (changed === 0) break;
  }

  return { replacedCells, isolatedCells, keptIsolatedCells };
}

/** 统计当前用色中出现在关键区域上的色号，供报告说明细节保护范围 */
export function protectedColorCount(
  grid: Uint16Array,
  masks: DetailMasks,
  colorCount: number,
): number {
  const flags = collectProtectedColors(grid, masks, colorCount, 'critical');
  let count = 0;
  for (let i = 1; i < flags.length; i++) if (flags[i] === 1) count++;
  return count;
}
