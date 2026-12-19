/**
 * 图纸统一化：补洞与杂色吸附。
 *
 * 拼豆是手工活，落子成本远高于屏幕上的像素：一两颗跳色的豆子既看不出效果，
 * 又要在分拣盘里反复换色；成品中间漏一个空格更是无法接受。
 * 这里只处理两种「一眼就能判定是算法噪声」的结构：
 *
 * - 补洞：被豆子完全包围的小块空白。边缘抗锯齿、去背景误伤都会造成这种洞。
 *   只补「小且被单一颜色包围」的洞：镂空造型（字母 O、甜甜圈、四肢间的空隙）
 *   面积大或由多种颜色围成，原样保留。
 * - 吸附：1–3 格的杂色小块，四周绝大多数是同一个颜色。与降噪不同，
 *   这里允许较大的色差——一片纯色里孤零零一颗异色豆，无论色差多大都是噪声；
 *   但这些格子若落在五官/轮廓等关键区域则跳过。
 */

import { deltaE2000 } from '../color/ciede2000.js';
import type { Lab } from '../color/convert.js';
import type { PaletteColor } from '@aipindou/registry';
import { EMPTY_CELL } from './match.js';

export interface UnifyOptions {
  /** 封闭空白区域的最大面积（格）。0 表示不补洞。 */
  holeMaxSize?: number;
  /** 允许被吸附的杂色连通域最大格数。0 表示关闭吸附。 */
  speckleMaxSize?: number;
  /** 吸附允许的最大色差。四周完全统一时色差可以放得很宽。 */
  speckleMaxDeltaE?: number;
  /**
   * 近似色斑块平滑的最大色差。0 表示关闭。
   *
   * 专门处理「多个几乎一样的色号交替出现」造成的花斑：这类差异肉眼几乎
   * 看不出来，但拼豆时要为此多开几袋豆。阈值必须很小，才不会动到真正的层次。
   */
  shadeMaxDeltaE?: number;
  /**
   * 描边破口修补时，浅色格到背景的最大搜索距离（格）。0 表示关闭。
   *
   * 只有靠近轮廓的格子才可能是「描边被浅色戳破」；眼睛高光这类藏在主体
   * 内部的浅色格离背景很远，靠这个距离天然得到保护。
   */
  outlineGapRadius?: number;
}

export const DEFAULT_UNIFY: Required<UnifyOptions> = {
  holeMaxSize: 12,
  speckleMaxSize: 2,
  speckleMaxDeltaE: 35,
  shadeMaxDeltaE: 8,
  outlineGapRadius: 3,
};

export interface UnifyResult {
  /** 补上的空白格数 */
  filledHoleCells: number;
  /** 被邻色吸附的杂色格数 */
  absorbedSpeckleCells: number;
  /** 近似色斑块被磨平的格数 */
  smoothedShadeCells: number;
  /** 因面积过大或颜色不统一而保留的镂空区域数 */
  keptHoles: number;
  /** 轮廓磨光改动的格数（去凸起 + 补凹口） */
  smoothedContourCells: number;
  /** 描边破口修补的格数（浅色戳破深色描边） */
  repairedOutlineCells: number;
}

/** 补洞要求包围色占邻色的比例，避免把多色夹缝抹成单色 */
const HOLE_RING_RATIO = 0.85;
/** 吸附要求邻域主导色占比，越高越安全 */
const SPECKLE_RING_RATIO = 0.75;
/** 单格被 8 邻域完全同色包围时的放宽上限 */
const FULL_RING_DELTA_E = 45;
/** 兜底扫尾：邻域主导色只要过半即可，色差上限放宽到深色区也认的程度 */
const SCATTER_RING_RATIO = 0.5;
const SCATTER_MAX_DELTA_E = 75;
/** 兜底扫尾处理的区域上限（格） */
const SCATTER_MAX_SIZE = 2;
/** 斑块平滑要求主导邻色至少占这么多票，避免把真正的分界线推走 */
const SHADE_MAJORITY = 5;
/** 描边色判定：Lab 亮度低于此值视为深色描边（黑边、瞳孔） */
const OUTLINE_L_MAX = 38;
/** 描边破口需要至少这么多深色四邻 */
const OUTLINE_RING_MIN = 3;
/** 修补轮数：一轮后新形成的深色邻格继续收敛 */
const OUTLINE_REPAIR_PASSES = 2;

/**
 * 补洞：把被豆子围住的小块空白填成周围的颜色。
 *
 * 只从图纸边界之外向内判断空洞：与边界连通的空白是真正的背景，一律不动。
 */
function fillHoles(
  grid: Uint16Array,
  cols: number,
  rows: number,
  colors: PaletteColor[],
  maxSize: number,
): { filled: number; kept: number } {
  const n = cols * rows;
  const visited = new Uint8Array(n);
  const stack: number[] = [];
  const region: number[] = [];
  let filled = 0;
  let kept = 0;

  // 先封缝：主体内部的空白常常通过一两格宽的缺口与外部连通（描边断点、
  // 去背景顺着柔边漏进来的通道）。这种缺口在成品上就是「缺了一块的洞」，
  // 却因为「与边界连通」被后面当成背景保留下来。
  // 用 8 邻域 7 格以上非空的判定做两轮闭运算，把缝隙补上，
  // 内部空白随后就会变成真正的封闭区域，再交给「面积 / 包围色」规则处理。
  for (let round = 0; round < 2; round++) {
    const pending: { cell: number; value: number }[] = [];
    for (let i = 0; i < n; i++) {
      if (grid[i] !== EMPTY_CELL) continue;
      const x = i % cols;
      const y = (i / cols) | 0;
      const tally = new Map<number, number>();
      let occupied = 0;
      for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          if (dx === 0 && dy === 0) continue;
          const nx = x + dx;
          const ny = y + dy;
          if (nx < 0 || nx >= cols || ny < 0 || ny >= rows) continue;
          const v = grid[ny * cols + nx]!;
          if (v === EMPTY_CELL) continue;
          occupied++;
          tally.set(v, (tally.get(v) ?? 0) + 1);
        }
      }
      if (occupied < 7) continue;
      let dominant = EMPTY_CELL;
      let dominantCount = 0;
      for (const [value, count] of tally) {
        if (count > dominantCount) {
          dominantCount = count;
          dominant = value;
        }
      }
      // 包围色要足够统一，否则可能是真实轮廓的拐角，不该填
      if (dominant === EMPTY_CELL || dominantCount / occupied < 0.75) continue;
      pending.push({ cell: i, value: dominant });
    }
    if (pending.length === 0) break;
    for (const { cell, value } of pending) {
      grid[cell] = value;
      filled++;
    }
  }

  for (let start = 0; start < n; start++) {
    if (visited[start] || grid[start] !== EMPTY_CELL) continue;

    region.length = 0;
    stack.length = 0;
    stack.push(start);
    visited[start] = 1;
    let touchesBorder = false;
    const ring = new Map<number, number>();

    while (stack.length > 0) {
      const cur = stack.pop()!;
      region.push(cur);
      const x = cur % cols;
      const y = (cur / cols) | 0;
      if (x === 0 || y === 0 || x === cols - 1 || y === rows - 1) touchesBorder = true;

      const visit = (nx: number, ny: number) => {
        if (nx < 0 || nx >= cols || ny < 0 || ny >= rows) return;
        const ni = ny * cols + nx;
        const v = grid[ni]!;
        if (v === EMPTY_CELL) {
          if (!visited[ni]) {
            visited[ni] = 1;
            stack.push(ni);
          }
        } else {
          ring.set(v, (ring.get(v) ?? 0) + 1);
        }
      };
      visit(x + 1, y);
      visit(x - 1, y);
      visit(x, y + 1);
      visit(x, y - 1);
    }

    // 与边界连通的空白是背景；面积大的或包围色杂的是有意为之的镂空
    if (touchesBorder) continue;
    if (region.length > maxSize || ring.size === 0) {
      if (region.length > maxSize) kept++;
      continue;
    }

    let dominant = EMPTY_CELL;
    let dominantCount = 0;
    let total = 0;
    for (const [value, count] of ring) {
      total += count;
      if (count > dominantCount) {
        dominantCount = count;
        dominant = value;
      }
    }
    if (dominant === EMPTY_CELL || dominantCount / total < HOLE_RING_RATIO) {
      kept++;
      continue;
    }
    // 洞太小反而不该补：单格洞常是轮廓拐角的自然留白，补上会糊掉形状
    if (region.length === 1 && dominantCount < 3) {
      kept++;
      continue;
    }

    for (const cell of region) grid[cell] = dominant;
    filled += region.length;
  }

  return { filled, kept };
}

interface SpeckleOptions {
  /** 邻域主导色需占的比例。默认 0.75，越低越激进。 */
  ringRatio?: number;
  /** 允许的色差上限。 */
  cap?: number;
}

/**
 * 杂色吸附：把 1–3 格的孤色块并进四周的主色。
 *
 * 与 removeSmallRegions 的差别：那里要求替代色足够接近（保护高光），
 * 这里要求「周围足够统一」，因此可以吸收色差较大但明显是噪声的孤点。
 */
function absorbSpeckles(
  grid: Uint16Array,
  cols: number,
  rows: number,
  colors: PaletteColor[],
  maxSize: number,
  maxDeltaE: number,
  protectedCells?: Uint8Array,
  options: SpeckleOptions = {},
): number {
  const ringRatio = options.ringRatio ?? SPECKLE_RING_RATIO;
  const capLimit = options.cap ?? maxDeltaE;
  const n = cols * rows;
  const visited = new Uint8Array(n);
  const stack: number[] = [];
  const region: number[] = [];
  const replacements: { cells: number[]; to: number }[] = [];

  for (let start = 0; start < n; start++) {
    if (visited[start]) continue;
    const own = grid[start]!;
    if (own === EMPTY_CELL) continue;

    region.length = 0;
    stack.length = 0;
    stack.push(start);
    visited[start] = 1;

    const ring = new Map<number, number>();
    let protectedHit = false;

    while (stack.length > 0) {
      const cur = stack.pop()!;
      region.push(cur);
      if (protectedCells?.[cur] === 1) protectedHit = true;
      const x = cur % cols;
      const y = (cur / cols) | 0;

      const visit = (nx: number, ny: number) => {
        if (nx < 0 || nx >= cols || ny < 0 || ny >= rows) return;
        const ni = ny * cols + nx;
        const v = grid[ni]!;
        if (v === own) {
          if (!visited[ni]) {
            visited[ni] = 1;
            stack.push(ni);
          }
        } else if (v !== EMPTY_CELL) {
          ring.set(v, (ring.get(v) ?? 0) + 1);
        }
      };
      visit(x + 1, y);
      visit(x - 1, y);
      visit(x, y + 1);
      visit(x, y - 1);
    }

    if (region.length > maxSize || region.length === 0) continue;
    // 保护区里的格子整块跳过：五官、细线在格子尺度上就是「孤点」，
    // 只要允许替换，任何色差阈值都会慢慢把它们啃掉。
    if (protectedHit || ring.size === 0) continue;

    let dominant = EMPTY_CELL;
    let dominantCount = 0;
    let total = 0;
    for (const [value, count] of ring) {
      total += count;
      if (count > dominantCount) {
        dominantCount = count;
        dominant = value;
      }
    }
    if (dominant === EMPTY_CELL || dominant === own) continue;
    if (dominantCount / total < ringRatio) continue;

    const delta = deltaE2000(
      colors[own - 1]!.lab as Lab,
      colors[dominant - 1]!.lab as Lab,
    );
    // 单格且四周 8 邻域完全同色时，无论色差多大都只可能是一个孤点：
    // 这种格子留着最费工，直接吸收；放宽到 45 仍不足以吞掉正常轮廓。
    const cap =
      region.length === 1 && dominantCount === total
        ? Math.max(capLimit, FULL_RING_DELTA_E)
        : capLimit;
    if (delta > cap) continue;

    replacements.push({ cells: [...region], to: dominant });
  }

  let absorbed = 0;
  for (const { cells, to } of replacements) {
    for (const cell of cells) grid[cell] = to;
    absorbed += cells.length;
  }
  return absorbed;
}

/**
 * 近似色斑块平滑：把夹在大色块里的、几乎同色的零星格子磨平。
 *
 * AI 图（以及照片压缩）会在同一块颜色里抖出几个几乎一样的色号，
 * 肉眼分不出来，但拼豆时每换一次色就要重新分拣。这里不设细节保护区，
 * 因为门槛只有 ΔE 8——真正的五官、描边与层次远大于这个距离，
 * 只有「本来就是同一个颜色」的格子才可能被替换。
 */
function smoothShades(
  grid: Uint16Array,
  cols: number,
  rows: number,
  colors: PaletteColor[],
  maxDeltaE: number,
  passes: number,
): number {
  const n = cols * rows;
  let replaced = 0;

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
        for (let dy = -1; dy <= 1; dy++) {
          for (let dx = -1; dx <= 1; dx++) {
            if (dx === 0 && dy === 0) continue;
            const nx = x + dx;
            const ny = y + dy;
            if (nx < 0 || nx >= cols || ny < 0 || ny >= rows) continue;
            const v = snapshot[ny * cols + nx]!;
            if (v === EMPTY_CELL) continue;
            tally.set(v, (tally.get(v) ?? 0) + 1);
          }
        }

        // 已有两格同色邻居，说明它属于一块连续的色斑，保留
        if ((tally.get(own) ?? 0) >= 2) continue;

        let dominant = EMPTY_CELL;
        let dominantCount = 0;
        for (const [value, count] of tally) {
          if (count > dominantCount) {
            dominantCount = count;
            dominant = value;
          }
        }
        if (dominant === EMPTY_CELL || dominant === own) continue;
        if (dominantCount < SHADE_MAJORITY) continue;
        if (deltaOf(own, dominant) > maxDeltaE) continue;

        grid[i] = dominant;
        changed++;
      }
    }

    replaced += changed;
    if (changed === 0) break;
  }

  return replaced;
}

/**
 * 描边破口修补：把「浅色格戳破深色描边」的孤点并回描边色。
 *
 * AI 平涂插画自带一圈深色描边，采样与色号匹配经常让描边里混进一两颗
 * 浅色豆，远看就是黑边上扎出来的毛刺。判定条件刻意收紧到两条：
 *
 * - 四邻里至少三格是深色描边色——浅格本身只是过渡，不是独立色块；
 * - 离最近的背景空格不超过 radius 格。眼睛高光、腮红这类浅色格藏在主体
 *   内部，距背景远，天然得到保护，不会被这条规则吃掉。
 *
 * 透明素材没有背景空格，距离恒为无穷，这一步自动跳过。
 */
function repairOutlineGaps(
  grid: Uint16Array,
  cols: number,
  rows: number,
  colors: PaletteColor[],
  radius: number,
): number {
  const n = cols * rows;
  if (radius <= 0) return 0;

  const dark = new Uint8Array(colors.length + 1);
  for (let v = 1; v <= colors.length; v++) {
    dark[v] = (colors[v - 1]!.lab[0] ?? 100) <= OUTLINE_L_MAX ? 1 : 0;
  }

  // 八邻域 BFS 算出每格到背景的切比雪夫距离，超过 radius 就当作无穷远。
  const dist = new Uint8Array(n).fill(255);
  const queue = new Int32Array(n);
  let head = 0;
  let tail = 0;
  for (let i = 0; i < n; i++) {
    if (grid[i] === EMPTY_CELL) {
      dist[i] = 0;
      queue[tail++] = i;
    }
  }
  while (head < tail) {
    const cur = queue[head++]!;
    const d = dist[cur]!;
    if (d >= radius) continue;
    const x = cur % cols;
    const y = (cur / cols) | 0;
    for (let dy = -1; dy <= 1; dy++) {
      for (let dx = -1; dx <= 1; dx++) {
        if (dx === 0 && dy === 0) continue;
        const nx = x + dx;
        const ny = y + dy;
        if (nx < 0 || nx >= cols || ny < 0 || ny >= rows) continue;
        const ni = ny * cols + nx;
        if (dist[ni]! > d + 1) {
          dist[ni] = d + 1;
          queue[tail++] = ni;
        }
      }
    }
  }

  let repaired = 0;
  for (let pass = 0; pass < OUTLINE_REPAIR_PASSES; pass++) {
    const snapshot = grid.slice();
    const pending: { cell: number; to: number }[] = [];
    for (let i = 0; i < n; i++) {
      const own = snapshot[i]!;
      if (own === EMPTY_CELL || dark[own] === 1) continue;
      if (dist[i]! > radius) continue;

      const x = i % cols;
      const y = (i / cols) | 0;
      const tally = new Map<number, number>();
      const visit = (nx: number, ny: number) => {
        if (nx < 0 || nx >= cols || ny < 0 || ny >= rows) return;
        const v = snapshot[ny * cols + nx]!;
        if (v !== EMPTY_CELL && dark[v] === 1) {
          tally.set(v, (tally.get(v) ?? 0) + 1);
        }
      };
      visit(x + 1, y);
      visit(x - 1, y);
      visit(x, y + 1);
      visit(x, y - 1);

      let darkest = 0;
      let darkestCount = 0;
      let total = 0;
      for (const [value, count] of tally) {
        total += count;
        // 多个深色描边色号并存时取亮度最低的，描边保持统一
        if (
          count > darkestCount ||
          (count === darkestCount &&
            darkest > 0 &&
            colors[value - 1]!.lab[0]! < colors[darkest - 1]!.lab[0]!)
        ) {
          darkest = value;
          darkestCount = count;
        }
      }
      if (total < OUTLINE_RING_MIN) continue;
      // 四邻至少三格是描边色，且主导描边色过半：避免把双色交界抹平
      if (darkestCount / total < 0.6) continue;
      pending.push({ cell: i, to: darkest });
    }
    if (pending.length === 0) break;
    for (const { cell, to } of pending) {
      grid[cell] = to;
      repaired++;
    }
  }
  return repaired;
}

export function unifyPattern(
  grid: Uint16Array,
  cols: number,
  rows: number,
  colors: PaletteColor[],
  options: UnifyOptions = {},
  protectedCells?: Uint8Array,
  /**
   * 兜底扫尾的保护区。
   *
   * 与 protectedCells 分开：纹理格（毛发、布褶、AI 噪点）在「吸附」阶段仍受保护，
   * 但那类格子恰恰是零散豆子的主要来源；扫尾阶段只避让真正的五官/描边，
   * 否则整张照片一半格子都是「纹理」，零散小块永远清不掉。
   */
  scatterProtectedCells?: Uint8Array,
): UnifyResult {
  const holeMaxSize = options.holeMaxSize ?? DEFAULT_UNIFY.holeMaxSize;
  const speckleMaxSize = options.speckleMaxSize ?? DEFAULT_UNIFY.speckleMaxSize;
  const speckleMaxDeltaE = options.speckleMaxDeltaE ?? DEFAULT_UNIFY.speckleMaxDeltaE;
  const shadeMaxDeltaE = options.shadeMaxDeltaE ?? DEFAULT_UNIFY.shadeMaxDeltaE;
  const outlineGapRadius = options.outlineGapRadius ?? DEFAULT_UNIFY.outlineGapRadius;

  // 顺序：先吸附异色孤点，再磨平近似色花斑，然后兜底扫尾零散小块，最后补洞。
  // 前几步只把豆子并进邻色，不会制造新的空白，因此补洞放在最后一次成型。
  const absorbedSpeckleCells =
    speckleMaxSize > 0
      ? absorbSpeckles(grid, cols, rows, colors, speckleMaxSize, speckleMaxDeltaE, protectedCells)
      : 0;
  const smoothedShadeCells =
    shadeMaxDeltaE > 0 ? smoothShades(grid, cols, rows, colors, shadeMaxDeltaE, 2) : 0;
  // 兜底扫尾：前面两步都要求「四周高度统一」或「色差极小」，照片纹理（毛发、
  // 阴影、压缩噪点）里仍会剩下一格一格的深浅跳变，看起来就是一盘乱豆。
  // 这里把邻域主导色只要过半、色差 ≤ 60 的 1–2 格小块并掉——
  // 已经属于「同一块暗部/亮部」的范围，肉眼分不出，却要为此反复换色。
  // 关键区域（五官、描边）仍整块跳过；重复两轮让并掉后新出现的孤点继续收敛。
  let scatteredSpeckleCells = 0;
  if (speckleMaxSize > 0) {
    const scatterMaxSize = Math.min(SCATTER_MAX_SIZE, Math.max(1, speckleMaxSize));
    for (let pass = 0; pass < 2; pass++) {
      const changed = absorbSpeckles(
        grid,
        cols,
        rows,
        colors,
        scatterMaxSize,
        SCATTER_MAX_DELTA_E,
        scatterProtectedCells ?? protectedCells,
        { ringRatio: SCATTER_RING_RATIO, cap: SCATTER_MAX_DELTA_E },
      );
      scatteredSpeckleCells += changed;
      if (changed === 0) break;
    }
  }
  const holes =
    holeMaxSize > 0
      ? fillHoles(grid, cols, rows, colors, holeMaxSize)
      : { filled: 0, kept: 0 };

  // 最后一道：磨平轮廓上的单格毛刺与单格凹口。
  // 放在补洞之后，因为补洞会改变谁与空白相邻。
  const contour = smoothContour(grid, cols, rows);
  // 再修描边破口：这一步会改变格子颜色但不改变占用，放在轮廓磨光之后，
  // 避免刚补上的格子又被当作毛刺削掉。
  const repairedOutlineCells = repairOutlineGaps(
    grid,
    cols,
    rows,
    colors,
    outlineGapRadius,
  );

  return {
    filledHoleCells: holes.filled,
    absorbedSpeckleCells: absorbedSpeckleCells + scatteredSpeckleCells,
    smoothedShadeCells,
    keptHoles: holes.kept,
    smoothedContourCells: contour.removed + contour.filled,
    repairedOutlineCells,
  };
}

/**
 * 轮廓磨光：去掉单格凸起、补上单格凹口。
 *
 * 拼豆图纸的轮廓由格子拼出来，本身一定是阶梯状的；但阶梯之外还会出现
 * 「一颗豆孤零零探出去」和「轮廓上缺了一个凹口」——那才是肉眼看到的毛刺。
 * 这两类结构在几何上很好判定：
 *
 * - 凸起：自己有豆，四邻域只有 0–1 个邻居有豆（一根 1 格宽的小尾巴）；
 * - 凹口：自己是空白，四邻域有 3 个及以上有豆。
 *
 * 这一步刻意不设保护区。深色描边本身就是 1 格宽的「细线结构」，如果让它
 * 享受保护，描边上那些探出来的单颗黑豆就永远磨不掉——而它们正是最显眼的毛刺。
 * 受影响的只有线头：一根细线每轮最多被削掉两端的各一格，主体形状不变。
 */
export function smoothContour(
  grid: Uint16Array,
  cols: number,
  rows: number,
  rounds = 3,
): { removed: number; filled: number } {
  const n = cols * rows;
  let removed = 0;
  let filled = 0;

  const occupiedAt = (x: number, y: number): boolean =>
    x >= 0 && x < cols && y >= 0 && y < rows && grid[y * cols + x] !== EMPTY_CELL;
  const occupancy4 = (x: number, y: number): number => {
    let count = 0;
    if (occupiedAt(x + 1, y)) count++;
    if (occupiedAt(x - 1, y)) count++;
    if (occupiedAt(x, y + 1)) count++;
    if (occupiedAt(x, y - 1)) count++;
    return count;
  };

  for (let round = 0; round < rounds; round++) {
    const drop: number[] = [];
    const add: { cell: number; value: number }[] = [];

    for (let i = 0; i < n; i++) {
      const x = i % cols;
      const y = (i / cols) | 0;
      const occupied = occupancy4(x, y);

      if (grid[i] !== EMPTY_CELL) {
        if (occupied === 0) {
          // 完全孤立的单颗豆：留着只是让用户多分拣一次
          drop.push(i);
        } else if (occupied === 1) {
          // 只连着一个邻居，要看那个邻居是「大片主体」还是「一根细线」：
          // - 邻居本身有 3 个以上邻居 → 这是一颗挂在大色块上的凸起，削掉；
          // - 邻居只有 1–2 个邻居 → 这是一根细线的线头（胡须、天线、头发尖），保留。
          let nx = -1;
          let ny = -1;
          if (occupiedAt(x + 1, y)) {
            nx = x + 1;
            ny = y;
          } else if (occupiedAt(x - 1, y)) {
            nx = x - 1;
            ny = y;
          } else if (occupiedAt(x, y + 1)) {
            nx = x;
            ny = y + 1;
          } else if (occupiedAt(x, y - 1)) {
            nx = x;
            ny = y - 1;
          }
          if (nx >= 0 && occupancy4(nx, ny) >= 3) drop.push(i);
        }
      } else if (occupied >= 3) {
        // 凹口：三面被豆围住的空格，用出现最多的邻色补齐
        const tally = new Map<number, number>();
        const count = (nx: number, ny: number) => {
          if (!occupiedAt(nx, ny)) return;
          const v = grid[ny * cols + nx]!;
          tally.set(v, (tally.get(v) ?? 0) + 1);
        };
        count(x + 1, y);
        count(x - 1, y);
        count(x, y + 1);
        count(x, y - 1);
        let dominant = EMPTY_CELL;
        let best = 0;
        for (const [value, hits] of tally) {
          if (hits > best) {
            best = hits;
            dominant = value;
          }
        }
        if (dominant !== EMPTY_CELL) add.push({ cell: i, value: dominant });
      }
    }

    if (drop.length === 0 && add.length === 0) break;
    for (const i of drop) {
      grid[i] = EMPTY_CELL;
      removed++;
    }
    for (const { cell, value } of add) {
      grid[cell] = value;
      filled++;
    }
  }

  return { removed, filled };
}
