/**
 * 降噪与碎色治理。
 *
 * 这两件事解决的是同一类抱怨的两个侧面——「一格一个色号、脸上全是碎色」
 * 是拼豆用户对自动生成图纸最集中的吐槽，其价值高于多支持一个品牌色卡：
 *
 * - removeSmallRegions：空间上孤立的一两格噪点，摆起来极其费事且看不出效果
 * - mergeRareColors：全图只用到两三颗的色号，逼用户为此单独买一整袋豆
 *
 * 两者都设了「替代色必须足够接近」的闸门。无差别合并会毁掉有意为之的细节
 * ——眼睛高光可能本来就只有两格，深色脸上的那一点纯白是不能省的。
 */

import { deltaE2000 } from '../color/ciede2000.js';
import type { Lab } from '../color/convert.js';
import type { PaletteColor } from '@aipindou/registry';
import { EMPTY_CELL } from './match.js';

export interface DenoiseOptions {
  /** 连通域小于等于此格数视为噪点。0 表示关闭。 */
  minRegionSize?: number;
  /** 全图用量小于此颗数的色号视为碎色。0 表示关闭。 */
  minColorCount?: number;
  /**
   * 允许的最大替代色差。
   * 超过这个色差说明该颜色不可替代（例如深色区域里唯一的高光），
   * 宁可保留碎色也不能把它抹掉。
   */
  maxMergeDeltaE?: number;
}

export const DEFAULT_DENOISE: Required<DenoiseOptions> = {
  minRegionSize: 2,
  minColorCount: 4,
  maxMergeDeltaE: 12,
};

/**
 * 消除孤立小连通域，合并到边界上出现最多的邻色。
 *
 * 用显式栈做 BFS 而非递归：大面积同色区域的连通域可达数千格，
 * 递归会直接爆栈。
 */
export function removeSmallRegions(
  grid: Uint16Array,
  cols: number,
  rows: number,
  colors: PaletteColor[],
  options: DenoiseOptions = {},
  protectedCells?: Uint8Array,
): number {
  const minSize = options.minRegionSize ?? DEFAULT_DENOISE.minRegionSize;
  const maxDelta = options.maxMergeDeltaE ?? DEFAULT_DENOISE.maxMergeDeltaE;
  if (minSize <= 0) return 0;

  const n = cols * rows;
  const visited = new Uint8Array(n);
  const stack: number[] = [];
  const region: number[] = [];
  const replacements: { cells: number[]; to: number }[] = [];

  for (let start = 0; start < n; start++) {
    if (visited[start] || grid[start] === EMPTY_CELL) continue;

    const value = grid[start]!;
    region.length = 0;
    stack.length = 0;
    stack.push(start);
    visited[start] = 1;

    // 边界上各邻色出现的次数，用于决定合并目标
    const borderCounts = new Map<number, number>();

    while (stack.length > 0) {
      const cur = stack.pop()!;
      region.push(cur);
      const x = cur % cols;
      const y = (cur / cols) | 0;

      const visit = (nx: number, ny: number) => {
        if (nx < 0 || nx >= cols || ny < 0 || ny >= rows) return;
        const ni = ny * cols + nx;
        const nv = grid[ni]!;
        if (nv === value) {
          if (!visited[ni]) {
            visited[ni] = 1;
            stack.push(ni);
          }
        } else if (nv !== EMPTY_CELL) {
          borderCounts.set(nv, (borderCounts.get(nv) ?? 0) + 1);
        }
      };
      visit(x + 1, y);
      visit(x - 1, y);
      visit(x, y + 1);
      visit(x, y - 1);
    }

    if (region.length > minSize || borderCounts.size === 0) continue;
    // 关键区域里的小块（眼睛高光、嘴角、装饰）不是噪点，原样保留
    if (protectedCells && region.some((cell) => protectedCells[cell] === 1)) continue;

    // 在边界邻色中选出现次数最多的；并列时取色差最小的
    const from = colors[value - 1]!.lab as Lab;
    let bestValue = -1;
    let bestCount = -1;
    let bestDelta = Number.POSITIVE_INFINITY;
    for (const [candidate, count] of borderCounts) {
      const delta = deltaE2000(from, colors[candidate - 1]!.lab as Lab);
      if (count > bestCount || (count === bestCount && delta < bestDelta)) {
        bestValue = candidate;
        bestCount = count;
        bestDelta = delta;
      }
    }

    if (bestValue > 0 && bestDelta <= maxDelta) {
      replacements.push({ cells: [...region], to: bestValue });
    }
  }

  let changed = 0;
  for (const { cells, to } of replacements) {
    for (const cell of cells) {
      grid[cell] = to;
      changed++;
    }
  }
  return changed;
}

/**
 * 合并肉眼几乎分不出的近似色。
 *
 * MARD 色卡里存在大量 ΔE 只有 4~6 的邻近色号（如多种灰白、两种米色）。
 * 逐格独立匹配时，同一块平涂区域会因抗锯齿/压缩噪点在这几个色号间来回跳，
 * 图纸上就是一片「雪花点」与满屏相近色号。这里把全图用量排序后，
 * 凡与已保留色号色差 ≤ maxSimilarDeltaE 的都并过去，颜色观感几乎不变，
 * 但色块干净、色号列表也不再冗长。
 */
export function mergeSimilarColors(
  grid: Uint16Array,
  colors: PaletteColor[],
  maxSimilarDeltaE = 6,
  protectedColors?: Uint8Array,
): { mergedColors: number; removed: string[] } {
  if (maxSimilarDeltaE <= 0) return { mergedColors: 0, removed: [] };

  const counts = new Uint32Array(colors.length + 1);
  for (let i = 0; i < grid.length; i++) {
    const v = grid[i]!;
    if (v !== EMPTY_CELL) counts[v] = (counts[v] ?? 0) + 1;
  }

  const used: number[] = [];
  for (let v = 1; v <= colors.length; v++) {
    if (counts[v]! > 0) used.push(v);
  }
  // 用量大的颜色优先保留，小面积的近似色向它靠拢
  used.sort((a, b) => counts[b]! - counts[a]! || a - b);

  const kept: number[] = [];
  const remap = new Map<number, number>();
  for (const v of used) {
    // 关键区域用到的色号一律保留，避免五官/纹理被全局近似色合并抹平
    if (protectedColors?.[v] === 1) {
      kept.push(v);
      continue;
    }
    const from = colors[v - 1]!.lab as Lab;
    let nearest = -1;
    let nearestDelta = Number.POSITIVE_INFINITY;
    for (const k of kept) {
      const d = deltaE2000(from, colors[k - 1]!.lab as Lab);
      if (d < nearestDelta) {
        nearestDelta = d;
        nearest = k;
      }
    }
    if (nearest > 0 && nearestDelta <= maxSimilarDeltaE) {
      remap.set(v, nearest);
    } else {
      kept.push(v);
    }
  }

  if (remap.size > 0) {
    for (let i = 0; i < grid.length; i++) {
      const to = remap.get(grid[i]!);
      if (to !== undefined) grid[i] = to;
    }
  }

  return {
    mergedColors: remap.size,
    removed: [...remap.keys()].map((v) => colors[v - 1]!.code),
  };
}

/**
 * 相邻近似色区域合并。
 *
 * 抗锯齿与图片压缩会让同一块平涂区域在不同格子间落到几个色差很小的色号上，
 * 图纸上表现为「边缘颜色跳变」和一格一格的杂色。全局近似色合并（
 * mergeSimilarColors）只能按整张图的用量取舍，这里补上空间维度：
 *
 * - 只在**相邻**且色差 ≤ maxDeltaE 的区域之间合并；
 * - 只把**小区域**并入相邻大区域，两块大面积近似色各自保留，
 *   避免整张图被过度平滑、丢掉本来有意区分的主次色；
 * - 多轮合并，让细碎边缘逐层收敛。
 */
export interface AdjacentMergeResult {
  /** 被并入邻色的区域个数 */
  mergedRegions: number;
  /** 因此改变颜色的格数 */
  changedCells: number;
}

/** 允许被吸收的区域上限（格数）。超过这个面积说明是主体色块，不参与吸收。 */
const ADJACENT_SMALL_REGION = 16;

function chroma(lab: Lab): number {
  return Math.hypot(lab[1], lab[2]);
}

/**
 * 判断小色块是不是「点缀色」，是则不允许被相邻大色块吞掉。
 *
 * 拼豆图纸的眼神、腮红、亮色配饰往往只有一两格，色差又刚好落在合并阈值内；
 * 只按面积和色差判断会把它们一起抹平，图纸立刻显得木讷。
 * 高光（暗底上更亮）与高彩度点缀一律保护，其余按面积/色差正常吸收。
 */
function isAccentDetail(small: Lab, large: Lab): boolean {
  if (large[0] < 45 && small[0] > 70) return true;
  return chroma(small) - chroma(large) >= 10;
}

export function mergeAdjacentSimilarColors(
  grid: Uint16Array,
  cols: number,
  rows: number,
  colors: PaletteColor[],
  maxDeltaE = 10,
  protectedCells?: Uint8Array,
): AdjacentMergeResult {
  if (maxDeltaE <= 0) return { mergedRegions: 0, changedCells: 0 };

  const n = cols * rows;
  const label = new Int32Array(n).fill(-1);
  const queue = new Int32Array(n);
  let mergedRegions = 0;
  let changedCells = 0;

  // 区域对 → ΔE，同一对色号只算一次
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

  // 多轮：每一轮重新做连通域标记，上一轮并掉的边缘格子不会阻碍下一层收敛
  for (let round = 0; round < 3; round++) {
    label.fill(-1);
    const sizes: number[] = [];
    const values: number[] = [];
    // 含关键细节的区域不参与吸收，保住五官与纹理
    const locked: boolean[] = [];
    let regionCount = 0;

    for (let start = 0; start < n; start++) {
      const value = grid[start]!;
      if (value === EMPTY_CELL || label[start] !== -1) continue;
      const id = regionCount++;
      let head = 0;
      let tail = 0;
      queue[tail++] = start;
      label[start] = id;
      let size = 0;
      let isLocked = protectedCells?.[start] === 1;
      while (head < tail) {
        const cur = queue[head++]!;
        size++;
        if (protectedCells?.[cur] === 1) isLocked = true;
        const x = cur % cols;
        const y = (cur / cols) | 0;
        const visit = (nx: number, ny: number) => {
          if (nx < 0 || nx >= cols || ny < 0 || ny >= rows) return;
          const ni = ny * cols + nx;
          if (label[ni] !== -1 || grid[ni] !== value) return;
          label[ni] = id;
          queue[tail++] = ni;
        };
        visit(x + 1, y);
        visit(x - 1, y);
        visit(x, y + 1);
        visit(x, y - 1);
      }
      sizes.push(size);
      values.push(value);
      locked.push(isLocked);
    }

    // 并查集：小区域挂到相邻大区域
    const parent = new Int32Array(regionCount);
    for (let i = 0; i < regionCount; i++) parent[i] = i;
    const rootSize = Int32Array.from(sizes);
    const find = (i: number): number => {
      let root = i;
      while (parent[root] !== root) root = parent[root]!;
      while (parent[i] !== root) {
        const next = parent[i]!;
        parent[i] = root;
        i = next;
      }
      return root;
    };

    const tryMerge = (a: number, b: number) => {
      const ra = find(a);
      const rb = find(b);
      if (ra === rb) return;
      const va = values[ra]!;
      const vb = values[rb]!;
      if (va === vb) return;
      if (deltaOf(va, vb) > maxDeltaE) return;
      const sa = rootSize[ra]!;
      const sb = rootSize[rb]!;
      const small = sa <= sb ? ra : rb;
      const large = sa <= sb ? rb : ra;
      // 关键区域任何一侧都不参与吸收
      if (locked[small] || locked[large]) return;
      if (rootSize[small]! > ADJACENT_SMALL_REGION) return;
      // 高光 / 高彩度点缀不参与吸收，哪怕面积很小
      if (
        isAccentDetail(
          colors[values[small]! - 1]!.lab as Lab,
          colors[values[large]! - 1]!.lab as Lab,
        )
      ) {
        return;
      }
      // 并到大区域：保留大区域的色号
      parent[small] = large;
      rootSize[large] = rootSize[large]! + rootSize[small]!;
      rootSize[small] = 0;
      mergedRegions++;
    };

    // 先收集所有相邻区域对，再按「小区域优先」处理，避免贪心顺序影响结果
    const pairs: { a: number; b: number }[] = [];
    for (let y = 0; y < rows; y++) {
      for (let x = 0; x < cols; x++) {
        const i = y * cols + x;
        const la = label[i]!;
        if (la < 0) continue;
        if (x + 1 < cols) {
          const lb = label[i + 1]!;
          if (lb >= 0 && lb !== la) pairs.push({ a: la, b: lb });
        }
        if (y + 1 < rows) {
          const lb = label[i + cols]!;
          if (lb >= 0 && lb !== la) pairs.push({ a: la, b: lb });
        }
      }
    }
    pairs.sort((p, q) => {
      const sp = Math.min(sizes[p.a]!, sizes[p.b]!);
      const sq = Math.min(sizes[q.a]!, sizes[q.b]!);
      return sp - sq;
    });
    for (const { a, b } of pairs) tryMerge(a, b);

    let changed = 0;
    for (let i = 0; i < n; i++) {
      const id = label[i]!;
      if (id < 0) continue;
      const root = find(id);
      if (root === id) continue;
      const next = values[root]!;
      if (grid[i] !== next) {
        grid[i] = next;
        changed++;
      }
    }
    changedCells += changed;
    if (changed === 0) break;
  }

  return { mergedRegions, changedCells };
}

/**
 * 绝对下限：少于这个颗数的色号无条件并掉。
 *
 * 一颗豆的色号在图纸上完全看不出作用，却要用户为此单独拿一袋、换一次色，
 * 是「拼起来很烦」最直接的来源。所以这一档不受色差上限、细节档位与保真开关
 * 影响——它不表达任何取舍，只清理显然没有意义的色号。
 */
export const ABSOLUTE_MIN_USAGE = 5;

/**
 * 兜底：把用量仍然偏少的色号并入最接近的常用色。
 *
 * 前面几道合并都带「替代色必须足够接近」的闸门，讲究形状的图里总会剩下
 * 几个只用两三颗、又找不到近似色的色号（渐变的最后一档、装饰的高光）。
 * 拼豆按整袋买，这些色号的存在感极低、成本却不低，因此这里放宽色差上限
 * 做最后一次清理；真正的特征色（过半点落在关键区域的色号）与色差过大的
 * 点缀仍会保留，避免把眼神抹掉。
 *
 * 但用量 < ABSOLUTE_MIN_USAGE 的色号不受色差上限约束：一颗豆连「点缀」
 * 都算不上，留着的唯一效果是让成品多出一颗孤豆和一次换色。
 *
 * @returns 被合并掉的色号数
 */
export function enforceMinUsage(
  grid: Uint16Array,
  colors: PaletteColor[],
  minCount: number,
  maxDeltaE = 60,
  cols = 0,
): { mergedColors: number; maxDeltaE: number } {
  const threshold = Math.max(minCount, ABSOLUTE_MIN_USAGE);

  const counts = new Uint32Array(colors.length + 1);
  for (let i = 0; i < grid.length; i++) {
    const v = grid[i]!;
    counts[v] = (counts[v] ?? 0) + 1;
  }

  const used: number[] = [];
  for (let v = 1; v <= colors.length; v++) if (counts[v]! > 0) used.push(v);
  // 全是稀有色时（极简像素画）不做清理，否则会把整张图合没
  if (used.length <= 1) return { mergedColors: 0, maxDeltaE: 0 };
  const common = used.filter((v) => counts[v]! >= threshold);
  if (common.length === 0) return { mergedColors: 0, maxDeltaE: 0 };

  const remap = new Map<number, number>();
  let worstDelta = 0;
  const rare = used
    .filter((v) => counts[v]! < threshold)
    .sort((a, b) => counts[a]! - counts[b]!);

  // 用量不足 5 颗的色号优先并到「挨得最多」的邻色：那颗孤豆在物理上
  // 就是贴着它长的，换成邻色后形状不变，只是不再需要单独换色。
  const neighborTally = (target: number): Map<number, number> | null => {
    if (cols <= 0) return null;
    const tally = new Map<number, number>();
    for (let i = 0; i < grid.length; i++) {
      if (grid[i] !== target) continue;
      const x = i % cols;
      const y = (i / cols) | 0;
      const visit = (nx: number, ny: number) => {
        if (nx < 0 || ny < 0 || nx >= cols || ny * cols + nx >= grid.length) return;
        const nv = grid[ny * cols + nx]!;
        if (nv === 0 || nv === target) return;
        tally.set(nv, (tally.get(nv) ?? 0) + 1);
      };
      visit(x - 1, y);
      visit(x + 1, y);
      visit(x, y - 1);
      visit(x, y + 1);
    }
    return tally;
  };

  for (const v of rare) {
    const from = colors[v - 1]!.lab as Lab;
    let best = -1;
    let bestDelta = Number.POSITIVE_INFINITY;

    if (counts[v]! < ABSOLUTE_MIN_USAGE) {
      const tally = neighborTally(v);
      if (tally) {
        let bestCount = 0;
        for (const [nv, count] of tally) {
          if (!common.includes(nv)) continue;
          if (count > bestCount) {
            bestCount = count;
            best = nv;
          }
        }
      }
    }

    if (best <= 0) {
      for (const c of common) {
        const d = deltaE2000(from, colors[c - 1]!.lab as Lab);
        if (d < bestDelta) {
          bestDelta = d;
          best = c;
        }
      }
    } else {
      bestDelta = deltaE2000(from, colors[best - 1]!.lab as Lab);
    }

    // 1–4 颗的色号无条件并掉；其余仍受色差上限保护
    const allowed = counts[v]! < ABSOLUTE_MIN_USAGE || bestDelta <= maxDeltaE;
    if (best > 0 && allowed) {
      remap.set(v, best);
      if (bestDelta > worstDelta) worstDelta = bestDelta;
    }
  }

  if (remap.size === 0) return { mergedColors: 0, maxDeltaE: 0 };
  for (let i = 0; i < grid.length; i++) {
    const to = remap.get(grid[i]!);
    if (to !== undefined) grid[i] = to;
  }
  return { mergedColors: remap.size, maxDeltaE: worstDelta };
}

export interface ScatteredMergeResult {
  /** 被并掉的「零散色号」个数 */
  mergedColors: number;
  /** 因此改变颜色的格数 */
  changedCells: number;
  /** 被并掉的色号编码 */
  removed: string[];
}

/**
 * 合并「从未成块」的色号。
 *
 * 照片类素材的典型噪声形态：某个色号用量不算少（几十颗，躲得过 minColorCount
 * 门槛），却全是零散的小碎块——毛发、阴影渐变、压缩噪点都长这样。它既不是
 * 可辨认的结构，又让整张图纸布满换色的孤豆，就是用户口中的「零散色块」。
 *
 * 判据是空间形态而非用量：一个色号的最大连通域仍然只有几格，说明它从未形成
 * 真正的色块，只是铺在别的颜色上的一层「噪点」。这类色号并入「四周出现最多
 * 的颜色」，色差上限比常规合并宽（默认 35），因为暗部/亮部内部的细微色差
 * 在拼豆尺度下肉眼分不出。
 *
 * 两道保险：
 * - 高彩度色号（chroma > 30）不参与，腮红、装饰、眼神这类点缀是靠色彩本身
 *   表达信息的，不能因为面积小就被当成噪声；
 * - 目标色必须是「已经成块」的色号，因此不会出现几个碎色互相合并、
 *   把整张图越并越糊的情况。
 */
export function mergeScatteredColors(
  grid: Uint16Array,
  cols: number,
  rows: number,
  colors: PaletteColor[],
  maxDeltaE = 35,
  maxBlobSize = 8,
  accentChroma = 30,
  protectedColors?: Uint8Array,
): ScatteredMergeResult {
  const n = cols * rows;
  const removed: string[] = [];
  const label = new Int32Array(n);
  const stack: number[] = [];
  let changedTotal = 0;

  for (let round = 0; round < 2; round++) {
    label.fill(-1);
    const maxRegion = new Uint32Array(colors.length + 1);
    const totalCells = new Uint32Array(colors.length + 1);

    for (let start = 0; start < n; start++) {
      if (label[start] !== -1) continue;
      const value = grid[start]!;
      if (value === EMPTY_CELL) continue;
      const tag = start + 1;
      let size = 0;
      stack.length = 0;
      stack.push(start);
      label[start] = tag;
      while (stack.length > 0) {
        const cur = stack.pop()!;
        size++;
        const x = cur % cols;
        const y = (cur / cols) | 0;
        const visit = (nx: number, ny: number) => {
          if (nx < 0 || nx >= cols || ny < 0 || ny >= rows) return;
          const ni = ny * cols + nx;
          if (label[ni] !== -1 || grid[ni] !== value) return;
          label[ni] = tag;
          stack.push(ni);
        };
        visit(x + 1, y);
        visit(x - 1, y);
        visit(x, y + 1);
        visit(x, y - 1);
      }
      totalCells[value] = (totalCells[value] ?? 0) + size;
      if (size > maxRegion[value]!) maxRegion[value] = size;
    }

    // 候选：最大色块也不超过 maxBlobSize，且不是高彩度点缀
    const candidates = new Set<number>();
    for (let v = 1; v <= colors.length; v++) {
      if (totalCells[v] === 0) continue;
      if (maxRegion[v]! > maxBlobSize) continue;
      if (chroma(colors[v - 1]!.lab as Lab) > accentChroma) continue;
      // 细线、五官之类「只在关键结构上出现」的色号不参与：
      // 一条细线被格子切碎后，本色号的最大连通域也很小，但它不是噪点
      if (protectedColors?.[v] === 1) continue;
      candidates.add(v);
    }
    if (candidates.size === 0 || candidates.size >= colors.length) break;

    // 每个候选色号按「四周出现最多的颜色」决定去向
    const tally = new Map<number, number>();
    const target = new Map<number, number>();
    for (let i = 0; i < n; i++) {
      const v = grid[i]!;
      if (!candidates.has(v)) continue;
      const x = i % cols;
      const y = (i / cols) | 0;
      for (const [nx, ny] of [
        [x - 1, y],
        [x + 1, y],
        [x, y - 1],
        [x, y + 1],
      ] as const) {
        if (nx < 0 || nx >= cols || ny < 0 || ny >= rows) continue;
        const nv = grid[ny * cols + nx]!;
        if (nv === EMPTY_CELL || nv === v || candidates.has(nv)) continue;
        const key = v * 65536 + nv;
        tally.set(key, (tally.get(key) ?? 0) + 1);
      }
    }

    let bestChanged = 0;
    for (const v of candidates) {
      const from = colors[v - 1]!.lab as Lab;
      let best = -1;
      let bestCount = 0;
      let bestDelta = Number.POSITIVE_INFINITY;
      for (const [key, count] of tally) {
        const own = Math.floor(key / 65536);
        if (own !== v) continue;
        const nv = key % 65536;
        if (nv <= 0) continue;
        const delta = deltaE2000(from, colors[nv - 1]!.lab as Lab);
        if (delta > maxDeltaE) continue;
        if (count > bestCount || (count === bestCount && delta < bestDelta)) {
          best = nv;
          bestCount = count;
          bestDelta = delta;
        }
      }
      if (best > 0) target.set(v, best);
    }

    for (let i = 0; i < n; i++) {
      const to = target.get(grid[i]!);
      if (to !== undefined) {
        grid[i] = to;
        bestChanged++;
      }
    }
    for (const v of target.keys()) removed.push(colors[v - 1]!.code);
    changedTotal += bestChanged;
    if (bestChanged === 0) break;
  }

  return { mergedColors: removed.length, changedCells: changedTotal, removed };
}

export interface MergeRareResult {
  /** 被合并掉的色号数 */
  mergedColors: number;
  /** 因不可替代而保留的碎色号 */
  keptRare: string[];
}

/**
 * 碎色治理：把全图只用到几颗的色号并入最接近的常用色。
 *
 * 实体拼豆的最小采购单位是一整袋（约 1000 粒），为两颗豆单独买一袋
 * 是真实的钱和物流等待，所以这一步的收益是直接的。
 */
export function mergeRareColors(
  grid: Uint16Array,
  colors: PaletteColor[],
  options: DenoiseOptions = {},
  protectedColors?: Uint8Array,
): MergeRareResult {
  const minCount = options.minColorCount ?? DEFAULT_DENOISE.minColorCount;
  const maxDelta = options.maxMergeDeltaE ?? DEFAULT_DENOISE.maxMergeDeltaE;
  if (minCount <= 0) return { mergedColors: 0, keptRare: [] };

  const counts = new Uint32Array(colors.length + 1);
  for (let i = 0; i < grid.length; i++) {
    const v = grid[i]!;
    counts[v] = (counts[v] ?? 0) + 1;
  }

  const rare: number[] = [];
  const common: number[] = [];
  for (let v = 1; v <= colors.length; v++) {
    if (counts[v] === 0) continue;
    if (counts[v]! < minCount) rare.push(v);
    else common.push(v);
  }

  // 全图都是稀有色（极简像素画）时不做任何合并，否则会把整张图合没了
  if (common.length === 0) {
    return { mergedColors: 0, keptRare: rare.map((v) => colors[v - 1]!.code) };
  }

  const remap = new Map<number, number>();
  const keptRare: string[] = [];

  for (const v of rare) {
    const from = colors[v - 1]!.lab as Lab;
    let best = -1;
    let bestDelta = Number.POSITIVE_INFINITY;
    for (const c of common) {
      const d = deltaE2000(from, colors[c - 1]!.lab as Lab);
      if (d < bestDelta) {
        bestDelta = d;
        best = c;
      }
    }
    if (
      best > 0 &&
      bestDelta <= maxDelta &&
      protectedColors?.[v] !== 1 &&
      // 一两颗就承担神态的色号（眼睛高光、腮红）不并入常用色
      !isAccentDetail(from, colors[best - 1]!.lab as Lab)
    ) {
      remap.set(v, best);
    } else {
      // 找不到足够接近的替代，说明这个碎色承担着不可替代的作用，保留
      keptRare.push(colors[v - 1]!.code);
    }
  }

  if (remap.size > 0) {
    for (let i = 0; i < grid.length; i++) {
      const to = remap.get(grid[i]!);
      if (to !== undefined) grid[i] = to;
    }
  }

  return { mergedColors: remap.size, keptRare };
}
