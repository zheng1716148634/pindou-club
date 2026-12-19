/**
 * 限色：把图纸的色号数压到指定上限。
 *
 * 用户限色的动机通常不是审美而是成本与工序——每多一个色号就多一袋豆、
 * 多一次找豆分拣。因此合并顺序按「代价」而非单纯按色差：
 * 优先牺牲那些用量本来就少、且有接近替代的颜色。
 */

import { deltaE2000 } from '../color/ciede2000.js';
import type { Lab } from '../color/convert.js';
import type { PaletteColor } from '@aipindou/registry';
import { EMPTY_CELL } from './match.js';

export interface LimitResult {
  /** 被合并掉的色号 */
  removed: string[];
  /** 合并造成的最大色差，用于提示用户限色是否损伤了画面 */
  maxDeltaE: number;
}

/** 单次合并允许的最大色差：再大就不是「近似色替代」，而是换了一个颜色 */
const MAX_LIMIT_DELTA_E = 25;
/** 受保护色号的代价惩罚系数：便宜的特征色合并优先于昂贵的普通色合并 */
const PROTECTED_PENALTY = 3;

export function limitColors(
  grid: Uint16Array,
  colors: PaletteColor[],
  maxColors: number,
  protectedColors?: Uint8Array,
): LimitResult {
  const removed: string[] = [];
  let maxDeltaE = 0;
  if (maxColors <= 0) return { removed, maxDeltaE };

  const counts = new Map<number, number>();
  for (let i = 0; i < grid.length; i++) {
    const v = grid[i]!;
    if (v === EMPTY_CELL) continue;
    counts.set(v, (counts.get(v) ?? 0) + 1);
  }
  if (counts.size <= maxColors) return { removed, maxDeltaE };

  const remap = new Map<number, number>();

  while (counts.size > maxColors) {
    let victim = -1;
    let target = -1;
    let bestCost = Number.POSITIVE_INFINITY;
    let bestDelta = 0;

    // 只允许「小面积并入大面积」：否则代价函数可能为了凑数把整张图的主色
    // 换成一个相近的替代色（例如把主体的正红换成偏粉的玫瑰红），
    // 画面整体失真，而省下的只是一个色号。
    //
    // 保护色号不再「无差别推迟到最后一轮」：那样只要还有一个未保护的大色块
    // （例如衬衫的蓝 900 格），算法就会反复拿它开刀（ΔE 50 也照并），
    // 而真正该并的那些十几格的碎色因为是特征色反而全部留下。
    // 改为代价乘以惩罚系数，让「便宜的受保护合并」先于「昂贵的未保护合并」。
    for (const [v] of counts) {
      const countV = counts.get(v)!;
      const from = colors[v - 1]!.lab as Lab;
      for (const [other] of counts) {
        if (other === v) continue;
        const countOther = counts.get(other)!;
        if (countV > countOther) continue;
        if (countV === countOther && v > other) continue;
        const delta = deltaE2000(from, colors[other - 1]!.lab as Lab);
        // 超过硬上限的合并，观感损失大于省一个色号的收益，宁可不并
        if (delta > MAX_LIMIT_DELTA_E) continue;
        const penalty = protectedColors?.[v] === 1 ? PROTECTED_PENALTY : 1;
        // 代价 = 影响格数 × 色差。小面积且有近似替代的颜色最先被牺牲。
        const cost = countV * delta * penalty;
        if (cost < bestCost) {
          bestCost = cost;
          victim = v;
          target = other;
          bestDelta = delta;
        }
      }
    }

    if (victim < 0 || target < 0) break;

    counts.set(target, (counts.get(target) ?? 0) + (counts.get(victim) ?? 0));
    counts.delete(victim);
    remap.set(victim, target);
    removed.push(colors[victim - 1]!.code);
    if (bestDelta > maxDeltaE) maxDeltaE = bestDelta;
  }

  if (remap.size > 0) {
    for (let i = 0; i < grid.length; i++) {
      const v = grid[i]!;
      if (v === EMPTY_CELL) continue;
      // 合并可能形成链（A→B，B→C），需要一路跟到终点
      let to = v;
      const guard = new Set<number>();
      while (remap.has(to) && !guard.has(to)) {
        guard.add(to);
        to = remap.get(to)!;
      }
      if (to !== v) grid[i] = to;
    }
  }

  return { removed, maxDeltaE };
}
