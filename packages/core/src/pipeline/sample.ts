/**
 * 格内采样：把图像变成「每格一个颜色」。
 *
 * 提供三种策略，因为拼豆的题材分布跨度很大，单一策略必然有一半场景做不好：
 *
 * - smooth：格内代表色。按最终格数直接做格子级统计，主色簇占优时输出主色簇
 *   均值，否则输出整格 alpha 加权均值。渐变过渡自然，又不会把平涂边缘的
 *   抗锯齿像素平均成灰边（这是「图纸整体发灰」的主要来源）。
 * - dominant：格内取主色（众数）。轮廓锐利、纯色块不串色，适合像素画、
 *   卡通线稿、表情包这类拼豆最主流的题材。代价是边缘有锯齿。
 * - lines：线稿优先。先按 dominant 取格内主色，但只要格内有足够占比的
 *   深色描边像素，就整格输出描边色。AI 生成的 Q 版 / 卡通图自带抗锯齿
 *   黑线，smooth 的均值分支会把黑线稀释成灰色格子，lines 专门治这个问题。
 *
 * 所有策略都是「一格一个代表色」，统计范围严格限制在格子内部：
 * 跨格卷积（Lanczos）会让相邻格的背景色渗进来，边缘因此发脏、颜色跳变。
 *
 * 默认走 auto：像素画类素材（颜色数少、色块整齐）用 dominant，
 * 有黑描边的平涂插画用 lines，其余用 smooth。
 * 把选择权也留给用户，因为「这张图该锐还是该柔」最终是审美判断。
 */

import { deltaE2000 } from '../color/ciede2000.js';
import {
  linearToSrgb,
  rgbToLab,
  SRGB_TO_LINEAR_LUT,
  type Lab,
} from '../color/convert.js';
import type { DetailMasks } from './detail.js';
import type { SourceImage } from './resample.js';

export type SampleMode = 'smooth' | 'dominant' | 'lines' | 'auto';

export interface CellSamples {
  cols: number;
  rows: number;
  /** 每格的线性 RGB（未预乘），长度 cols * rows * 3 */
  rgb: Float32Array;
  /** 每格的不透明度覆盖率 0-1 */
  alpha: Float32Array;
}

/** 低于此覆盖率的格子视为空格，不摆豆 */
export const ALPHA_THRESHOLD = 0.5;

/**
 * 判断素材是否属于「像素画类」。
 *
 * 依据是去重后的颜色数：像素画、卡通线稿的调色板通常在几十色以内，
 * 而照片轻易上万色。阈值取 256 是经验值，宁可把边界情况判成 smooth，
 * 因为把照片当像素画处理的后果（大片色块断层）比反过来更难看。
 */
export function looksLikePixelArt(src: SourceImage): boolean {
  const seen = new Set<number>();
  const { data } = src;
  const total = src.width * src.height;
  // 大图全量统计没必要，等距抽样即可
  const step = Math.max(1, Math.floor(total / 20000));
  for (let i = 0; i < total; i += step) {
    const p = i * 4;
    if (data[p + 3]! < 128) continue;
    seen.add((data[p]! << 16) | (data[p + 1]! << 8) | data[p + 2]!);
    if (seen.size > 256) return false;
  }
  return true;
}

/**
 * 格内主色簇占比达到此值时，smooth 直接输出主色簇均值。
 *
 * 平涂插画的格子被描边、抗锯齿过渡压到时，整格均值会退化成「脏灰」；
 * 主色簇占一半以上说明这一格在视觉上就是那块平涂色，取簇均值等于把
 * 边缘过渡像素直接丢掉，颜色和原图一致。
 */
const CLUSTER_SHARE_MIN = 0.5;

/** 大格子/大图的抽样上限：单轴最多统计这么多像素，避免 4K 素材在 Worker 里跑十几秒 */
const SAMPLE_AXIS_MAX = 64;

/** 主色簇与小色簇的最小色差：达到这个差距说明格内是两种明确颜色，而非渐变 */
const DETAIL_CONTRAST_MIN = 25;

interface Bucket {
  n: number;
  r: number;
  g: number;
  b: number;
}

/** 色桶均值（线性空间）转 Lab，用于判断主色与细节色的关系 */
function bucketLab(bucket: Bucket): Lab {
  return rgbToLab([
    linearToSrgb(bucket.r / bucket.n),
    linearToSrgb(bucket.g / bucket.n),
    linearToSrgb(bucket.b / bucket.n),
  ]);
}

/**
 * 判断混合格是不是「两种明确颜色的交界」，而不是渐变。
 *
 * 深色眼睛压着白色高光、描边扫过浅色脸颊，这类格子的主色往往不到半数。
 * 此时用均值会凭空插出原图没有的灰边——眼睛周围一圈脏灰就是这么来的。
 * 高对比（ΔE ≥ 25）直接取主色簇，颜色落到真实存在的那两种之一；
 * 低对比（同一色系的渐变、抗锯齿过渡）继续取均值，照片的过渡才自然。
 */
function isHardEdgeCell(main: Bucket, minor: Bucket): boolean {
  return deltaE2000(bucketLab(main), bucketLab(minor)) >= DETAIL_CONTRAST_MIN;
}

/** 深色/亮色簇至少占这么多面积，才允许抢走整格的颜色（避免一粒噪声染黑/提亮整格） */
const BUCKET_DETAIL_SHARE_MIN = 0.15;

/** 色桶亮度（0-255） */
function bucketLuma(bucket: Bucket): number {
  const r = linearToSrgb(bucket.r / bucket.n);
  const g = linearToSrgb(bucket.g / bucket.n);
  const b = linearToSrgb(bucket.b / bucket.n);
  return 0.299 * r + 0.587 * g + 0.114 * b;
}

/**
 * 关键区域里的深色小特征取色：眼睛、鼻子、嘴巴、眉毛、睫毛这类特征
 * 常常只占格子的一小部分，按主色或均值取色都会被浅色底吞掉，
 * 图纸上就是「五官糊掉、轮廓断线」。
 *
 * 只要格内存在占比达标的深色簇，就整格落到该深色——拼豆只有一整颗豆，
 * 保住特征的形状比保住面积占比更重要。
 */
function darkestDetailBucket(
  buckets: Map<number, Bucket>,
  weightSum: number,
  main: Bucket,
): Bucket | null {
  const mainLab = bucketLab(main);
  // 主色本身已经偏暗，说明深色特征已经占了主导，无需干预
  if (mainLab[0] < 55) return null;

  let pick: Bucket | null = null;
  let pickLuma = Number.POSITIVE_INFINITY;
  for (const bucket of buckets.values()) {
    if (bucket.n / weightSum < BUCKET_DETAIL_SHARE_MIN) continue;
    const luma = bucketLuma(bucket);
    if (luma >= 50 || luma >= pickLuma) continue;
    pickLuma = luma;
    pick = bucket;
  }
  if (!pick) return null;
  return deltaE2000(mainLab, bucketLab(pick)) >= DETAIL_CONTRAST_MIN ? pick : null;
}

/**
 * 亮色小特征取色：暗底上的眼睛高光、金属反光。
 * 与深色特征对称处理，否则高光会被暗色主簇整格吞掉，眼神直接消失。
 */
function brightestDetailBucket(
  buckets: Map<number, Bucket>,
  weightSum: number,
  main: Bucket,
  minShare: number,
): Bucket | null {
  const mainLab = bucketLab(main);
  // 主色本身已经够亮，说明这不是「暗底上的高光」，无需干预
  if (mainLab[0] > 160) return null;

  let pick: Bucket | null = null;
  let pickLuma = -1;
  for (const bucket of buckets.values()) {
    if (bucket.n / weightSum < minShare) continue;
    const luma = bucketLuma(bucket);
    if (luma <= 150 || luma <= pickLuma) continue;
    pickLuma = luma;
    pick = bucket;
  }
  if (!pick) return null;
  return deltaE2000(mainLab, bucketLab(pick)) >= DETAIL_CONTRAST_MIN ? pick : null;
}

/**
 * 格内代表色统计（smooth / dominant 共用）。
 *
 * 只统计格子自身覆盖的像素，同时累积两套数据：
 * - 整格 alpha 加权均值（线性空间），代表格子的真实平均色；
 * - 按 sRGB 粗桶聚合的主色簇，代表格内占主导的平涂色。
 *
 * clusterShare 为 0 时永远取主色簇（dominant）；大于 0 时只有主色簇占比
 * 达标才取簇均值，否则退回整格均值（smooth），渐变因此不会被硬切成色块。
 */
function sampleCluster(
  src: SourceImage,
  cols: number,
  rows: number,
  clusterShare: number,
  masks?: DetailMasks,
): CellSamples {
  const { data, width, height } = src;
  const n = cols * rows;
  const rgb = new Float32Array(n * 3);
  const alpha = new Float32Array(n);

  // 每通道 32 级（右移 3 位），共 32768 个桶
  const bucketOf = (r: number, g: number, b: number) =>
    ((r >> 3) << 10) | ((g >> 3) << 5) | (b >> 3);

  const buckets = new Map<
    number,
    { n: number; r: number; g: number; b: number }
  >();

  for (let gy = 0; gy < rows; gy++) {
    const y0 = Math.floor((gy * height) / rows);
    const y1 = Math.max(y0 + 1, Math.floor(((gy + 1) * height) / rows));
    for (let gx = 0; gx < cols; gx++) {
      const x0 = Math.floor((gx * width) / cols);
      const x1 = Math.max(x0 + 1, Math.floor(((gx + 1) * width) / cols));

      // 等距抽样：格子很大时不必逐像素统计，主色判断不受影响
      const stepX = Math.max(1, Math.ceil((x1 - x0) / SAMPLE_AXIS_MAX));
      const stepY = Math.max(1, Math.ceil((y1 - y0) / SAMPLE_AXIS_MAX));

      buckets.clear();
      let count = 0;
      let weightSum = 0;
      let sumR = 0;
      let sumG = 0;
      let sumB = 0;

      for (let y = y0; y < y1 && y < height; y += stepY) {
        for (let x = x0; x < x1 && x < width; x += stepX) {
          const p = (y * width + x) * 4;
          count++;
          const a = data[p + 3]! / 255;
          // 透明像素不携带有效颜色，参与统计会把背景垃圾色混进主体
          if (a <= 0) continue;
          const r8 = data[p]!;
          const g8 = data[p + 1]!;
          const b8 = data[p + 2]!;
          const lr = SRGB_TO_LINEAR_LUT[r8]! * a;
          const lg = SRGB_TO_LINEAR_LUT[g8]! * a;
          const lb = SRGB_TO_LINEAR_LUT[b8]! * a;

          weightSum += a;
          sumR += lr;
          sumG += lg;
          sumB += lb;

          const key = bucketOf(r8, g8, b8);
          const bucket = buckets.get(key);
          if (bucket) {
            bucket.n += a;
            bucket.r += lr;
            bucket.g += lg;
            bucket.b += lb;
          } else {
            buckets.set(key, { n: a, r: lr, g: lg, b: lb });
          }
        }
      }

      const idx = gy * cols + gx;
      // 覆盖率取平均 alpha：半透明的边缘格按真实覆盖比例计，
      // 比「alpha ≥128 的像素计数」更贴近视觉面积
      alpha[idx] = count > 0 ? weightSum / count : 0;
      if (weightSum <= 0) continue;

      let best: { n: number; r: number; g: number; b: number } | null = null;
      let second: { n: number; r: number; g: number; b: number } | null = null;
      for (const bucket of buckets.values()) {
        if (!best || bucket.n > best.n) {
          second = best;
          best = bucket;
        } else if (!second || bucket.n > second.n) {
          second = bucket;
        }
      }

      const q = idx * 3;
      let chosen: Bucket | null = null;
      // 主色簇过半，或格内是两种明确颜色的硬边：都输出主色簇。
      // 后者避免「深色眼睛 + 白色高光」被插值成灰边。
      if (
        best &&
        (best.n / weightSum >= clusterShare ||
          (clusterShare > 0 && second && isHardEdgeCell(best, second)))
      ) {
        chosen = best;
      }
      // 关键区域里的深色小特征（眼睛/嘴/眉/轮廓）优先保住
      if (masks?.dark[idx] === 1 && best) {
        const darkPick = darkestDetailBucket(buckets, weightSum, best);
        if (darkPick) chosen = darkPick;
      }
      // 暗底上的高光同样要保住：关键区域里的暗格只要含足够面积的亮色簇，
      // 就整格落到亮色（眼睛高光通常正好吃掉半格）
      if (masks && (masks.light[idx] === 1 || masks.critical[idx] === 1) && best) {
        const lightPick = brightestDetailBucket(
          buckets,
          weightSum,
          best,
          masks.light[idx] === 1 ? BUCKET_DETAIL_SHARE_MIN : 0.3,
        );
        if (lightPick) chosen = lightPick;
      }

      if (chosen) {
        rgb[q] = chosen.r / chosen.n;
        rgb[q + 1] = chosen.g / chosen.n;
        rgb[q + 2] = chosen.b / chosen.n;
      } else {
        rgb[q] = sumR / weightSum;
        rgb[q + 1] = sumG / weightSum;
        rgb[q + 2] = sumB / weightSum;
      }
    }
  }

  return { cols, rows, rgb, alpha };
}

/** smooth：格内代表色，主色簇占优时丢弃抗锯齿过渡像素 */
function sampleSmooth(
  src: SourceImage,
  cols: number,
  rows: number,
  masks?: DetailMasks,
): CellSamples {
  return sampleCluster(src, cols, rows, CLUSTER_SHARE_MIN, masks);
}

/** dominant：格内主色簇均值，永远取众数 */
function sampleDominant(
  src: SourceImage,
  cols: number,
  rows: number,
): CellSamples {
  return sampleCluster(src, cols, rows, 0);
}

/** sRGB 亮度低于此值的像素视为「描边墨线」 */
const INK_LUMA_MAX = 110;

/**
 * 格内墨线像素占比达到此值时，才考虑整格输出描边色。
 * 旧值 0.08 会把描边外侧仅沾到一点抗锯齿灰的格子也染成墨色，
 * 视觉上描边凭空粗一圈、还带毛边；提高到 0.22 只保留真正压到线的格子。
 */
const INK_COVERAGE_MIN = 0.22;

/**
 * 墨线「核心像素」的亮度上限。
 *
 * 描边色若取全部墨线像素均值，抗锯齿过渡会随格子位置忽深忽浅，
 * 同一圈轮廓会被匹配成好几个深色号，看着发花。只取最暗的一层
 * 像素代表线芯颜色，整张图的描边才能落在同一个色号上。
 */
const INK_CORE_LUMA_MAX = 65;

/**
 * 墨线覆盖主色的最小亮度差。
 *
 * 关键闸门：只有「浅色背景上的深色线条」才需要保线。头发、深色裤子这类
 * 区域本身就暗，主色和墨线亮度接近，若照样输出墨线均值，会把区域内的
 * 暖色层次平均成中性灰块——正是「图纸上出现大片灰色」的成因。
 */
const INK_CONTRAST_MIN = 50;

function luma(r: number, g: number, b: number): number {
  return 0.299 * r + 0.587 * g + 0.114 * b;
}

/**
 * 判断素材是否是「黑描边平涂」类插画（AI Q 版 / 卡通、线稿上色等）。
 *
 * 两个特征缺一不可：
 * - 有真正的描边：深色中性像素紧邻大面积亮色（或透明背景）。
 *   照片里的暗部（阴影、深色头发）很少直接与亮区相邻，这个比例极低；
 *   用「暗部占比」判断则会误杀穿深色衣服的 Q 版角色（本图暗部接近一半）。
 * - 色块平整：粗量化后前 6 个色桶覆盖 ≥ 45% 的像素（照片颜色弥散，达不到）。
 */
export function looksLikeLineArt(src: SourceImage): boolean {
  const seen = new Map<number, number>();
  let opaque = 0;
  let inkEdge = 0;
  const { data, width, height } = src;
  const total = width * height;
  const step = Math.max(1, Math.floor(total / 20000));

  for (let i = 0; i < total; i += step) {
    const p = i * 4;
    if (data[p + 3]! < 128) continue;
    const r = data[p]!;
    const g = data[p + 1]!;
    const b = data[p + 2]!;
    opaque++;
    // 每通道 12 级的粗桶，统计平涂色块的集中度
    const key = ((r >> 4) << 8) | ((g >> 4) << 4) | (b >> 4);
    seen.set(key, (seen.get(key) ?? 0) + 1);

    if (luma(r, g, b) < INK_LUMA_MAX && Math.max(r, g, b) - Math.min(r, g, b) <= 36) {
      const x = i % width;
      const y = (i / width) | 0;
      let touchesBright = false;
      for (let dy = -2; dy <= 2 && !touchesBright; dy++) {
        for (let dx = -2; dx <= 2; dx++) {
          const nx = x + dx;
          const ny = y + dy;
          if (nx < 0 || nx >= width || ny < 0 || ny >= height) continue;
          const np = (ny * width + nx) * 4;
          // 透明背景视同亮色：抠图素材的描边就是贴着透明边界的
          const na = data[np + 3]!;
          if (na < 128 || luma(data[np]!, data[np + 1]!, data[np + 2]!) > 160) {
            touchesBright = true;
            break;
          }
        }
      }
      if (touchesBright) inkEdge++;
    }
  }
  if (opaque === 0) return false;
  if (inkEdge / opaque < 0.008) return false;

  const top = [...seen.values()].sort((a, b) => b - a).slice(0, 6);
  const coverage = top.reduce((s, c) => s + c, 0) / opaque;
  return coverage >= 0.45;
}

/**
 * lines：线稿优先。
 *
 * 每格统计：深色墨线像素的均值（ink），以及按 32 级粗桶统计的主色（dominant）。
 * 只有「浅底上的深线」——墨线占比达标、且主色明显亮于 ink——才整格输出 ink，
 * 把抗锯齿稀释掉的描边重新压回纯黑。
 *
 * 其余格子输出格内主色桶的均值而不是整格均值：整格均值会把边缘抗锯齿像素
 * 和底色混在一起，凭空造出大量原图没有的灰调/浅调中间色，既让色号数膨胀
 * （一张图多出几十个单颗色号），又让整张图发灰发白显脏。取主色则直接落回
 * 平涂色块本身的饱和色，边缘的过渡像素被自然丢弃。
 *
 * 墨线候选格最后统一做一次骨架细化（Zhang-Suen）：原图黑线宽度常常不足一格，
 * 跨在格边界上时相邻两格都沾到墨线，直接二值化会让描边胀成 2 格粗；
 * 细化保留连通性的同时把描边收回 1 格宽，轮廓才细得起来。
 */
/** 在线稿模式里按关键区域掩码补充取色：深色小特征 / 暗底高光 */
function pickDetailBucket(
  counts: Map<number, number>,
  sums: Map<number, [number, number, number]>,
  opaque: number,
  wantDark: boolean,
  wantLight: boolean,
  baseLab: Lab,
): [number, number, number] | null {
  if (!wantDark && !wantLight) return null;
  let pick: [number, number, number] | null = null;
  let pickCount = 0;
  let pickLuma = wantDark ? Number.POSITIVE_INFINITY : -1;

  for (const [key, count] of counts) {
    if (count / opaque < BUCKET_DETAIL_SHARE_MIN) continue;
    const s = sums.get(key)!;
    const r = s[0] / count;
    const g = s[1] / count;
    const b = s[2] / count;
    const l = luma(r, g, b);
    if (wantDark) {
      if (l >= 50 || l >= pickLuma) continue;
    } else if (l <= 150 || l <= pickLuma) continue;
    pickLuma = l;
    pickCount = count;
    pick = [r, g, b];
  }

  if (!pick || pickCount === 0) return null;
  const lab = rgbToLab([Math.round(pick[0]), Math.round(pick[1]), Math.round(pick[2])]);
  if (deltaE2000(baseLab, lab) < DETAIL_CONTRAST_MIN) return null;
  return pick;
}

function sampleLines(
  src: SourceImage,
  cols: number,
  rows: number,
  masks?: DetailMasks,
): CellSamples {
  const n = cols * rows;
  const rgb = new Float32Array(n * 3);
  const inkRgb = new Float32Array(n * 3);
  const inkMask = new Uint8Array(n);
  const detailRgb = new Float32Array(n * 3);
  const detailMask = new Uint8Array(n);
  const alpha = new Float32Array(n);
  const { data, width, height } = src;

  // 每通道 32 级（右移 3 位），与 sampleDominant 一致
  const bucketOf = (r: number, g: number, b: number) =>
    ((r >> 3) << 10) | ((g >> 3) << 5) | (b >> 3);
  const counts = new Map<number, number>();
  const sums = new Map<number, [number, number, number]>();

  for (let gy = 0; gy < rows; gy++) {
    const y0 = Math.floor((gy * height) / rows);
    const y1 = Math.max(y0 + 1, Math.floor(((gy + 1) * height) / rows));
    for (let gx = 0; gx < cols; gx++) {
      const x0 = Math.floor((gx * width) / cols);
      const x1 = Math.max(x0 + 1, Math.floor(((gx + 1) * width) / cols));

      counts.clear();
      sums.clear();
      let opaque = 0;
      let total = 0;
      let sumR = 0;
      let sumG = 0;
      let sumB = 0;
      let inkCount = 0;
      let inkR = 0;
      let inkG = 0;
      let inkB = 0;
      let coreCount = 0;
      let coreR = 0;
      let coreG = 0;
      let coreB = 0;

      for (let y = y0; y < y1 && y < height; y++) {
        for (let x = x0; x < x1 && x < width; x++) {
          const p = (y * width + x) * 4;
          total++;
          const a = data[p + 3]!;
          // 透明像素不参与颜色统计，否则会把背景色混进主体
          if (a < 128) continue;
          opaque++;
          const r = data[p]!;
          const g = data[p + 1]!;
          const b = data[p + 2]!;
          sumR += r;
          sumG += g;
          sumB += b;
          const key = bucketOf(r, g, b);
          counts.set(key, (counts.get(key) ?? 0) + 1);
          const s = sums.get(key);
          if (s) {
            s[0] += r;
            s[1] += g;
            s[2] += b;
          } else {
            sums.set(key, [r, g, b]);
          }
          const pixelLuma = luma(r, g, b);
          if (pixelLuma < INK_LUMA_MAX) {
            inkCount++;
            inkR += r;
            inkG += g;
            inkB += b;
            if (pixelLuma < INK_CORE_LUMA_MAX) {
              coreCount++;
              coreR += r;
              coreG += g;
              coreB += b;
            }
          }
        }
      }

      const idx = gy * cols + gx;
      alpha[idx] = total > 0 ? opaque / total : 0;
      if (opaque === 0) continue;

      const baseR = sumR / opaque;
      const baseG = sumG / opaque;
      const baseB = sumB / opaque;
      const q = idx * 3;

      // 先落主色（平涂色块本身的饱和色），墨线格之后由细化后的掩码覆盖
      let bestKey = -1;
      let bestCount = -1;
      for (const [key, count] of counts) {
        if (count > bestCount) {
          bestCount = count;
          bestKey = key;
        }
      }
      const sum = sums.get(bestKey)!;
      rgb[q] = SRGB_TO_LINEAR_LUT[Math.round(sum[0] / bestCount)]!;
      rgb[q + 1] = SRGB_TO_LINEAR_LUT[Math.round(sum[1] / bestCount)]!;
      rgb[q + 2] = SRGB_TO_LINEAR_LUT[Math.round(sum[2] / bestCount)]!;

      const inkWins =
        inkCount > 0 &&
        inkCount / opaque >= INK_COVERAGE_MIN &&
        luma(baseR, baseG, baseB) - luma(inkR / inkCount, inkG / inkCount, inkB / inkCount) >=
          INK_CONTRAST_MIN;

      if (inkWins) {
        inkMask[idx] = 1;
        // 优先取线芯（最暗层）均值，没有线芯像素再退回全部墨线均值
        const pick = coreCount > 0 ? coreCount : inkCount;
        const srcR = coreCount > 0 ? coreR : inkR;
        const srcG = coreCount > 0 ? coreG : inkG;
        const srcB = coreCount > 0 ? coreB : inkB;
        inkRgb[q] = SRGB_TO_LINEAR_LUT[Math.round(srcR / pick)]!;
        inkRgb[q + 1] = SRGB_TO_LINEAR_LUT[Math.round(srcG / pick)]!;
        inkRgb[q + 2] = SRGB_TO_LINEAR_LUT[Math.round(srcB / pick)]!;
      }

      // 关键区域的深色小特征 / 暗底高光：线稿模式也要按掩码补回来，
      // 否则眼睛高光会被墨线规则整格压成黑色。
      if (masks && (masks.dark[idx] === 1 || masks.light[idx] === 1)) {
        const pick = pickDetailBucket(
          counts,
          sums,
          opaque,
          masks.dark[idx] === 1,
          masks.light[idx] === 1,
          rgbToLab([Math.round(baseR), Math.round(baseG), Math.round(baseB)]),
        );
        if (pick) {
          detailMask[idx] = 1;
          detailRgb[q] = SRGB_TO_LINEAR_LUT[Math.round(pick[0])]!;
          detailRgb[q + 1] = SRGB_TO_LINEAR_LUT[Math.round(pick[1])]!;
          detailRgb[q + 2] = SRGB_TO_LINEAR_LUT[Math.round(pick[2])]!;
        }
      }
    }
  }

  thinInkMask(inkMask, cols, rows);
  pruneInkSpurs(inkMask, cols, rows);
  for (let i = 0; i < n; i++) {
    if (inkMask[i] === 0) continue;
    const q = i * 3;
    rgb[q] = inkRgb[q]!;
    rgb[q + 1] = inkRgb[q + 1]!;
    rgb[q + 2] = inkRgb[q + 2]!;
  }
  // 细节色最后覆盖：高光/深色特征优先于墨线规则
  for (let i = 0; i < n; i++) {
    if (detailMask[i] === 0) continue;
    const q = i * 3;
    rgb[q] = detailRgb[q]!;
    rgb[q + 1] = detailRgb[q + 1]!;
    rgb[q + 2] = detailRgb[q + 2]!;
  }

  return { cols, rows, rgb, alpha };
}

/**
 * 剪掉骨架上的短毛刺（长度 ≤ maxLength 的 1 邻域分支）。
 *
 * 原图描边略有抖动时，细化会在主轮廓旁留下一两格长的「小刺」，
 * 拼豆图纸上就是看着毛躁的来源。只剪连着分叉点（三岔及以上）的短支，
 * 不碰独立短线，也不动贴边的线头。
 */
function pruneInkSpurs(
  mask: Uint8Array,
  cols: number,
  rows: number,
  maxLength = 2,
): void {
  const n = cols * rows;
  const neighbors = (idx: number): number[] => {
    const x = idx % cols;
    const y = (idx / cols) | 0;
    const out: number[] = [];
    for (let dy = -1; dy <= 1; dy++) {
      for (let dx = -1; dx <= 1; dx++) {
        if (dx === 0 && dy === 0) continue;
        const nx = x + dx;
        const ny = y + dy;
        if (nx < 0 || nx >= cols || ny < 0 || ny >= rows) continue;
        const ni = ny * cols + nx;
        if (mask[ni] === 1) out.push(ni);
      }
    }
    return out;
  };
  const onBorder = (idx: number): boolean => {
    const x = idx % cols;
    const y = (idx / cols) | 0;
    return x === 0 || x === cols - 1 || y === 0 || y === rows - 1;
  };

  let changed = true;
  while (changed) {
    changed = false;
    const remove = new Set<number>();
    for (let idx = 0; idx < n; idx++) {
      if (mask[idx] === 0 || remove.has(idx)) continue;
      const first = neighbors(idx);
      if (first.length !== 1) continue;

      // 沿度为 2 的格子向内走，直到遇到分叉点或另一个端点
      const path = [idx];
      let prev = idx;
      let cur = first[0]!;
      while (path.length <= maxLength) {
        const around = neighbors(cur);
        if (around.length !== 2) break;
        path.push(cur);
        const next = around[0] === prev ? around[1]! : around[0]!;
        prev = cur;
        cur = next;
      }
      const junction = neighbors(cur);
      if (
        junction.length >= 3 &&
        path.length <= maxLength &&
        !path.some(onBorder)
      ) {
        for (const cell of path) remove.add(cell);
      }
    }
    if (remove.size > 0) {
      for (const cell of remove) mask[cell] = 0;
      changed = true;
    }
  }
}

/**
 * Zhang-Suen 二值骨架细化（8 邻域连通）。
 *
 * 墨线掩码里常出现 2 格并排的「粗描边」，去掉其中一侧的冗余格后
 * 轮廓回到 1 格宽，同时保持连线不断、环不开口。
 */
function thinInkMask(mask: Uint8Array, cols: number, rows: number): void {
  const at = (x: number, y: number): number =>
    x >= 0 && x < cols && y >= 0 && y < rows && mask[y * cols + x] === 1 ? 1 : 0;

  let changed = true;
  while (changed) {
    changed = false;
    for (let step = 0; step < 2; step++) {
      const remove: number[] = [];
      for (let y = 0; y < rows; y++) {
        for (let x = 0; x < cols; x++) {
          const idx = y * cols + x;
          if (mask[idx] === 0) continue;

          // 顺时针 p2..p9：北、东北、东、东南、南、西南、西、西北
          const p2 = at(x, y - 1);
          const p3 = at(x + 1, y - 1);
          const p4 = at(x + 1, y);
          const p5 = at(x + 1, y + 1);
          const p6 = at(x, y + 1);
          const p7 = at(x - 1, y + 1);
          const p8 = at(x - 1, y);
          const p9 = at(x - 1, y - 1);

          const neighbors = p2 + p3 + p4 + p5 + p6 + p7 + p8 + p9;
          if (neighbors < 2 || neighbors > 6) continue;

          const ring = [p2, p3, p4, p5, p6, p7, p8, p9, p2];
          let transitions = 0;
          for (let i = 0; i < 8; i++) {
            if (ring[i] === 0 && ring[i + 1] === 1) transitions++;
          }
          if (transitions !== 1) continue;

          const cornerOk =
            step === 0
              ? p2 * p4 * p6 === 0 && p4 * p6 * p8 === 0
              : p2 * p4 * p8 === 0 && p2 * p6 * p8 === 0;
          if (cornerOk) remove.push(idx);
        }
      }
      if (remove.length > 0) {
        for (const idx of remove) mask[idx] = 0;
        changed = true;
      }
    }
  }
}

export function sampleCells(
  src: SourceImage,
  cols: number,
  rows: number,
  mode: SampleMode = 'auto',
  masks?: DetailMasks,
): CellSamples {
  let resolved = mode;
  if (resolved === 'auto') {
    // Q 版插画也可能只有几十种主色；先识别黑描边，避免 dominant 把
    // 描边与肤色/背景一起取众数，导致人物轮廓变成灰褐色。
    resolved = looksLikeLineArt(src)
      ? 'lines'
      : looksLikePixelArt(src)
        ? 'dominant'
        : 'smooth';
  }
  if (resolved === 'dominant') return sampleDominant(src, cols, rows);
  if (resolved === 'lines') return sampleLines(src, cols, rows, masks);
  return sampleSmooth(src, cols, rows, masks);
}
