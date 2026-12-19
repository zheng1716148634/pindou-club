/**
 * 生成管线编排。
 *
 * 全流程零 DOM 依赖，输入是裸的 RGBA 缓冲，输出是 Pattern。
 * 这样引擎可以在 Node 下直接跑端到端测试，不必启动浏览器；
 * 也能原样放进 Web Worker。
 */

import type { Palette, PaletteColor, Pattern } from '@aipindou/registry';
import { computeBom, type Bom } from './bom.js';
import {
  removeBackgroundPixels,
  DEFAULT_BG_TOLERANCE,
} from './pipeline/background.js';
import {
  DEFAULT_DENOISE,
  enforceMinUsage,
  mergeAdjacentSimilarColors,
  mergeRareColors,
  mergeScatteredColors,
  mergeSimilarColors,
  removeSmallRegions,
  type DenoiseOptions,
} from './pipeline/denoise.js';
import { limitColors } from './pipeline/limit.js';
import { EMPTY_CELL, matchToPalette, type MatchOptions } from './pipeline/match.js';
import {
  collectFeatureColors,
  detectDetails,
  detectThinStructures,
  smallFeatureCells,
} from './pipeline/detail.js';
import { refillIsolatedCells } from './pipeline/spatial.js';
import { unifyPattern } from './pipeline/unify.js';
import { validateLayout } from './pipeline/validate.js';
import { ALPHA_THRESHOLD, sampleCells, type SampleMode } from './pipeline/sample.js';
import type { SourceImage } from './pipeline/resample.js';

export interface GenerateOptions {
  cols: number;
  rows: number;

  /**
   * 可用色集合，即匹配阶段的输入域。
   *
   * 这是架构约束而非便利参数：必须在量化前就把候选集限定为用户真正拥有的
   * 颜色，一次成型。事后把缺的颜色逐个替换掉会导致色块碎裂、图纸结构重排。
   * 不传则使用整个色板。
   */
  availableColors?: PaletteColor[];

  sampleMode?: SampleMode;
  dither?: boolean;
  ditherAmount?: number;

  /** 上限色号数。0 表示不限。 */
  maxColors?: number;

  /**
   * 近似色合并的最大 ΔE。0 表示关闭，未传时沿用默认值 6。
   *
   * 高细节图纸需要保留色卡中的相近色号，调用方可以传 0 禁用这一步。
   */
  maxSimilarDeltaE?: number;

  /**
   * 相邻区域近似色合并的最大 ΔE。0 表示关闭，未传时沿用默认值 10。
   *
   * 只把「小面积」的近似色区域并入相邻大区域：边缘抗锯齿造成的色号跳变
   * 会被收干净，而两块大面积相近色块仍各自保留。
   */
  maxAdjacentDeltaE?: number;

  denoise?: DenoiseOptions;

  /**
   * 修补被豆子围住的小块空白。默认开。
   *
   * 拼豆成品中间不能有洞：边缘抗锯齿、去背景误伤都会留下零星空格，
   * 而面积大或由多色围成的镂空造型会被原样保留。
   */
  fillHoles?: boolean;

  /** 去背景。含 alpha 的素材通常不需要。 */
  removeBackground?: boolean;
  backgroundTolerance?: number;

  specId?: string;
}

export interface GenerateResult {
  pattern: Pattern;
  bom: Bom;
  /** 生成过程的量化反馈，用于向用户如实交代画面被改动了多少 */
  report: GenerateReport;
}

export interface GenerateReport {
  /** 平均匹配色差。数值越高说明当前色板越还原不了这张图。 */
  averageDeltaE: number;
  /** 最差的匹配色差 */
  maxDeltaE: number;
  /** 降噪改动的格数 */
  denoisedCells: number;
  /** 被并掉的碎色号数 */
  mergedRareColors: number;
  /** 兜底清理合并掉的碎色号数（放宽色差后的最后一轮） */
  enforcedRareColors: number;
  /** 并入邻色的「从未成块」色号数（零散豆子的主要来源） */
  scatteredMergedColors: number;
  /** 兜底清理引入的最大色差 */
  enforceMaxDeltaE: number;
  /** 被并掉的近似色号数（ΔE ≤ 阈值，肉眼几乎相同） */
  mergedSimilarColors: number;
  /** 因不可替代而保留的碎色号 */
  keptRareColors: string[];
  /** 限色移除的色号 */
  limitRemoved: string[];
  /** 限色合并造成的最大色差 */
  limitMaxDeltaE: number;
  /** 去背景清掉的格数 */
  backgroundCleared: number;
  /** 低覆盖率边缘格被回填成豆子的数量（修补「缺失格」） */
  filledCells: number;
  /** 相邻近似色合并改动的格数 */
  adjacentMergedCells: number;
  /** 识别出的关键细节格数（五官/轮廓/纹理） */
  detailCells: number;
  /** 检测到的孤立异常格数量 */
  isolatedCells: number;
  /** 其中因承载细节而保留的孤立格 */
  keptIsolatedCells: number;
  /** 空间连续性整理收敛掉的格子数 */
  spatialReplacedCells: number;
  /** 补洞回填的空白格数 */
  filledHoleCells: number;
  /** 被邻色吸附的杂色格数 */
  absorbedSpeckleCells: number;
  /** 近似色花斑被磨平的格数 */
  smoothedShadeCells: number;
  /** 轮廓磨光改动的格数（去掉单格毛刺、补齐单格凹口） */
  smoothedContourCells: number;
  /** 描边破口修补的格数（浅色格戳破深色描边） */
  repairedOutlineCells: number;
  /** 因面积大或包围色不统一而保留的镂空区域数 */
  keptHoles: number;
  /** 排布检查是否通过 */
  layoutOk: boolean;
  /** 异常格（既不透明也没有合法色号）数量，正常应恒为 0 */
  layoutErrorCells: number;
  /** 排布检查发现的问题 */
  layoutIssues: string[];
  /** 有豆的有效格数 */
  effectiveCells: number;
  /** 空白格数 */
  emptyCells: number;
  /** 实际用到的色号数 */
  colorCount: number;
}

export function generate(
  src: SourceImage,
  palette: Palette,
  options: GenerateOptions,
): GenerateResult {
  const { cols, rows } = options;
  if (cols <= 0 || rows <= 0) {
    throw new Error(`非法尺寸：${cols}×${rows}`);
  }

  const available = options.availableColors ?? palette.colors;
  if (available.length === 0) {
    throw new Error('可用色板为空。请至少选择一种颜色，或关闭「仅用我有的颜色」。');
  }

  // 1. 先在原图分辨率清除边缘背景，再采样到格子。
  //    这样不会因为细线在降采样后只剩半格，就把背景噪声困在主体内部。
  //
  //    去背景只在像素级做一次：`removeBackgroundPixels` 已经把所有与边缘连通的
  //    背景像素置为透明，采样时这些格子天然是空格。切到格子级再从边缘推断一次
  //    背景是危险的——主体若贴着图片边缘（例如顶到画面底边的衣服），它会是边缘
  //    上剩下的唯一颜色，被误判成背景整块清掉。这正是「图纸缺一块」的成因。
  const sourceForSampling = options.removeBackground
    ? removeBackgroundPixels(
        src,
        options.backgroundTolerance ?? DEFAULT_BG_TOLERANCE,
      )
    : src;
  // 关键细节检测：先判断哪里是五官、轮廓、明暗纹理，
  // 采样与后续清理都按区域重要度区别对待，而不是全图一个强度。
  const details = detectDetails(sourceForSampling, cols, rows);
  const samples = sampleCells(
    sourceForSampling,
    cols,
    rows,
    options.sampleMode ?? 'auto',
    details,
  );

  // 2. 匹配：在可用色这个输入域内量化
  const matchOptions: MatchOptions = {
    dither: options.dither ?? false,
    ditherAmount: options.ditherAmount ?? 1,
  };
  const matched = matchToPalette(samples, available, matchOptions);
  const { grid } = matched;
  let colors = matched.usedColors;

  // 匹配质量统计要在后续改动之前算，反映的是「色板对这张图的还原能力」
  let sumDelta = 0;
  let maxDelta = 0;
  let counted = 0;
  for (let i = 0; i < grid.length; i++) {
    if (grid[i] === EMPTY_CELL) continue;
    const d = matched.deltaE[i]!;
    sumDelta += d;
    counted++;
    if (d > maxDelta) maxDelta = d;
  }

  // 3. 去背景的统计口径：像素级去背景后未能成格的格子数
  const backgroundCleared =
    options.removeBackground && sourceForSampling !== src
      ? grid.length - countOpaqueCells(samples.alpha)
      : 0;

  // 细线结构（描边、纹理线）在格子上是「少数格子的异色」，与噪点形态相同，
  // 区别只在是否连成一条。按连通长度区分后，降噪就不会把细线抹成虚线。
  const thinStructures = detectThinStructures(grid, cols, rows, colors);
  // 保护色号按「主要落点」判定：只有过半格子位于关键区域的色号才不参与合并。
  // 若按「碰到就保护」，平涂插画的描边会把整张图所有颜色都保护起来，
  // 碎色与近似色永远合并不掉（用户会看到十几个只用到几颗的色号）。
  const criticalColors = collectFeatureColors(grid, details, colors.length, 'critical');
  {
    const total = new Uint32Array(colors.length + 1);
    const onLine = new Uint32Array(colors.length + 1);
    for (let i = 0; i < grid.length; i++) {
      const v = grid[i]!;
      if (v === EMPTY_CELL) continue;
      total[v] = (total[v] ?? 0) + 1;
      if (thinStructures[i] === 1) onLine[v] = (onLine[v] ?? 0) + 1;
    }
    for (let v = 1; v <= colors.length; v++) {
      if (total[v]! > 0 && onLine[v]! / total[v]! >= 0.5) criticalColors[v] = 1;
    }
  }
  const lockedCells = new Uint8Array(grid.length);
  const structureCells = new Uint8Array(grid.length);
  for (let i = 0; i < lockedCells.length; i++) {
    const structure = details.critical[i] === 1 || thinStructures[i] === 1;
    if (structure) structureCells[i] = 1;
    if (structure || details.texture[i] === 1) lockedCells[i] = 1;
  }
  // 只在细线上出现的色号（描边色、纹理线色）同样要保护：
  // 它们用量不大，限色与碎色治理会优先拿它们开刀，一合并整圈细线就没了。
  {
    const total = new Uint32Array(colors.length + 1);
    const onLine = new Uint32Array(colors.length + 1);
    for (let i = 0; i < grid.length; i++) {
      const v = grid[i]!;
      if (v === EMPTY_CELL) continue;
      total[v] = (total[v] ?? 0) + 1;
      if (thinStructures[i] === 1) onLine[v] = (onLine[v] ?? 0) + 1;
    }
    for (let v = 1; v <= colors.length; v++) {
      if (total[v]! > 0 && onLine[v]! / total[v]! >= 0.5) criticalColors[v] = 1;
    }
  }

  // 5. 降噪：消除孤立的一两格噪点（关键区域与纹理格的小块不是噪点）
  const denoiseOptions = { ...DEFAULT_DENOISE, ...options.denoise };
  const denoisedCells = removeSmallRegions(
    grid,
    cols,
    rows,
    colors,
    denoiseOptions,
    // 只保护真正的结构（五官 + 细线）：纹理格在照片里往往就是噪点本身，
    // 把它们一起保护起来，脸上的麻点就再也清不掉了。
    structureCells,
  );

  // 5. 碎色治理：并掉只用几颗的色号（关键区域用的色号不并）
  const rare = mergeRareColors(grid, colors, denoiseOptions, criticalColors);

  // 6. 限色
  const limit = options.maxColors
    ? limitColors(grid, colors, options.maxColors, criticalColors)
    : { removed: [], maxDeltaE: 0 };

  // 7. 相邻近似色合并：先按空间关系收掉边缘的色号跳变与小面积杂色，
  //    大面积的相近色块保持各自独立；五官与纹理所在的区域不参与吸收
  const maxAdjacentDeltaE = options.maxAdjacentDeltaE ?? 10;
  const adjacent =
    maxAdjacentDeltaE > 0
      ? mergeAdjacentSimilarColors(
          grid,
          cols,
          rows,
          colors,
          maxAdjacentDeltaE,
          lockedCells,
        )
      : { mergedRegions: 0, changedCells: 0 };

  // 8. 近似色合并：只清理普通区域，关键区域与纹理用到的色号保留层次。
  //    注意这里只保护「关键细节色号」（五官/轮廓），不再保护纹理色号：
  //    ΔE ≤ 6 的差别肉眼分不出，平涂区域的轻微明暗不该拆成几个色号。
  const maxSimilarDeltaE = options.maxSimilarDeltaE ?? 6;
  const similar =
    maxSimilarDeltaE > 0
      ? mergeSimilarColors(grid, colors, maxSimilarDeltaE, criticalColors)
      : { mergedColors: 0, removed: [] };

  // 9. 空间连续性整理：收敛大色块里零星的近似色格、修补单格断裂。
  //    只合并「本来就几乎同色」的格子，关键/纹理区域整格跳过，
  //    因此不会把五官和纹理投票吃掉。
  const spatial = refillIsolatedCells(grid, cols, rows, colors, details, {
    maxDeltaE: maxSimilarDeltaE > 0 ? Math.max(8, maxSimilarDeltaE + 2) : 8,
  });

  // 9.5 兜底清理：前面几道合并都要求替代色足够接近，形状复杂的图里
  //     仍会剩下只用两三颗的色号。这里放宽色差做最后一次合并：
  //     拼豆按整袋买，两三颗的色号几乎必然被用户跳过，留着只是负担。
  //     色差超过 60 的（真正的点缀色，如暗底上的高光）仍然保留。
  //
  //     放在「统一化」之前：整色号的替换会在空间上留下新的孤立小块，
  //     紧接着的统一化正好把它们收掉；反过来则会在最后一步凭空造出零散豆子。
  const enforced = enforceMinUsage(
    grid,
    colors,
    denoiseOptions.minColorCount ?? 0,
    60,
    cols,
  );

  // 9.55 零散色号清理：有些色号用量不小、却全部是一格一格散落（照片的毛发、
  //      阴影、压缩噪点），靠用量门槛抓不住，靠空间噪点清理又因为色差太大抓不住。
  //      只要它从未形成真正的色块，就按「周围最多的颜色」并掉——这才是把图纸
  //      从「一盘乱豆」变成「色块清晰」的最后一步。保真模式（不并近似色）下跳过。
  const scattered =
    maxSimilarDeltaE > 0
      ? mergeScatteredColors(grid, cols, rows, colors, 35, 8, 30, criticalColors)
      : { mergedColors: 0, changedCells: 0, removed: [] };

  // 9.6 统一化：吸附零星的异色孤点，再补上被包围的小块空白。
  //     吸附力度跟随降噪档位（保真模式下关闭）。
  //     补洞上限：开了去背景时放宽到整图 3%——去背景的 flood-fill 可能顺着
  //     轮廓缺口漏进主体，留下大面积空洞；关闭去背景（透明素材）时只补小洞，
  //     避免把镂空造型当成漏点填死。
  const holeMaxSize =
    options.fillHoles === false
      ? 0
      : options.removeBackground
        ? Math.max(12, Math.round(cols * rows * 0.03))
        : undefined;
  // 扫尾阶段的保护区：五官等小特征 + 细线结构。
  // 细线必须带上——扫尾会把 1–2 格的孤点吸进邻色，一条细线在格子尺度上
  // 正好就是一串孤点，漏掉它整圈描边都会被吸平。
  const scatterLock = smallFeatureCells(details);
  for (let i = 0; i < scatterLock.length; i++) {
    if (thinStructures[i] === 1) scatterLock[i] = 1;
  }
  const unify = unifyPattern(
    grid,
    cols,
    rows,
    colors,
    {
      holeMaxSize,
      speckleMaxSize: Math.min(3, denoiseOptions.minRegionSize ?? 0),
      // 近似色斑块平滑跟随「近似色合并」开关：保真模式下一并关闭
      shadeMaxDeltaE: maxSimilarDeltaE > 0 ? 8 : 0,
    },
    lockedCells,
    // 扫尾只避让真正的五官/小特征（面积有限的深浅特征）与细线结构，
    // 大色块的边缘与纹理格都不再保护：它们是零散豆子的主要来源
    scatterLock,
  );

  // 10. 收尾复检：统一化会逐格替换，极端情况下会把某个色号啃到只剩一两颗。
  //     这里再跑一次用量清理，保证最终图纸里不存在「少于 5 颗」的色号。
  const reEnforced = enforceMinUsage(
    grid,
    colors,
    denoiseOptions.minColorCount ?? 0,
    60,
    cols,
  );

  // 11. 重新压缩调色板。前面几步会让部分色号彻底消失，
  //    不重压的话图例里会出现用量为 0 的行。
  colors = compact(grid, colors);

  const pattern: Pattern = {
    version: 1,
    specId: options.specId ?? `fuse-bead/${palette.id}`,
    size: { cols, rows },
    grid,
    palette: colors,
  };

  // 11. 排布检查：每个坐标必须有明确状态，有效格必须有合法色号
  const layout = validateLayout(pattern);
  let effectiveCells = layout.filled;
  let emptyCells = layout.transparent;

  return {
    pattern,
    bom: computeBom(grid, colors),
    report: {
      averageDeltaE: counted > 0 ? Number((sumDelta / counted).toFixed(2)) : 0,
      maxDeltaE: Number(maxDelta.toFixed(2)),
      denoisedCells,
      mergedRareColors: rare.mergedColors,
      enforcedRareColors: enforced.mergedColors + reEnforced.mergedColors,
      scatteredMergedColors: scattered.mergedColors,
      enforceMaxDeltaE: Number(
        Math.max(enforced.maxDeltaE, reEnforced.maxDeltaE).toFixed(2),
      ),
      mergedSimilarColors: similar.mergedColors,
      keptRareColors: rare.keptRare,
      limitRemoved: limit.removed,
      limitMaxDeltaE: Number(limit.maxDeltaE.toFixed(2)),
      backgroundCleared,
      filledCells: matched.filledCells,
      adjacentMergedCells: adjacent.changedCells,
      detailCells: countMask(details.critical),
      isolatedCells: spatial.isolatedCells,
      keptIsolatedCells: spatial.keptIsolatedCells,
      spatialReplacedCells: spatial.replacedCells,
      filledHoleCells: unify.filledHoleCells,
      absorbedSpeckleCells: unify.absorbedSpeckleCells,
      smoothedShadeCells: unify.smoothedShadeCells,
      smoothedContourCells: unify.smoothedContourCells,
      repairedOutlineCells: unify.repairedOutlineCells,
      keptHoles: unify.keptHoles,
      layoutOk: layout.ok,
      layoutErrorCells: layout.error,
      layoutIssues: layout.issues,
      effectiveCells,
      emptyCells,
      colorCount: colors.length,
    },
  };
}

/** 覆盖率达标、能摆豆的格子数 */
function countOpaqueCells(alpha: Float32Array): number {
  let count = 0;
  for (let i = 0; i < alpha.length; i++) {
    if (alpha[i]! >= ALPHA_THRESHOLD) count++;
  }
  return count;
}

/** 掩码中标记为 1 的格子数 */
function countMask(mask: Uint8Array): number {
  let count = 0;
  for (let i = 0; i < mask.length; i++) {
    if (mask[i] === 1) count++;
  }
  return count;
}

/** 就地重编号，剔除不再使用的颜色 */
function compact(grid: Uint16Array, colors: PaletteColor[]): PaletteColor[] {
  const remap = new Map<number, number>();
  const out: PaletteColor[] = [];
  for (let i = 0; i < grid.length; i++) {
    const v = grid[i]!;
    if (v === EMPTY_CELL) continue;
    let next = remap.get(v);
    if (next === undefined) {
      out.push(colors[v - 1]!);
      next = out.length;
      remap.set(v, next);
    }
    grid[i] = next;
  }
  return out;
}
