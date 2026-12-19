/**
 * 关键细节区域检测。
 *
 * 拼豆图纸的「像不像」几乎全落在小面积特征上：眼睛、鼻子、嘴巴、眉毛、
 * 外轮廓、装饰纹理。它们面积只有几格，却是统一降噪/合并策略最先牺牲的对象。
 *
 * 这里做的是纯像素 + 邻域统计，不依赖任何在线模型：
 * - 深色小特征：整格明显暗于周围一圈（浅底上的眼睛/眉笔/嘴/描边）；
 *   大面积暗部（头发、深色衣服）四周也暗，因此不会被误判；
 * - 明暗纹理：格内亮度跨度大但又不是主导暗块（毛发、蛋糕纹理、衣褶）；
 * - 关键度：两者取高者，深色特征再向外扩一圈，把睫毛与抗锯齿过渡带上。
 *
 * 输出的是一格一份的掩码/权重，供采样与聚类阶段差异化处理。
 * 只判断「哪里重要」，不生成任何色号——色号仍由 CIEDE2000 匹配决定。
 *
 * 另外提供 detectThinStructures：在**已匹配**的格子上找连成一条的细线，
 * 让降噪不去一格一格地抹掉描边与纹理线。
 */

import type { Lab } from '../color/convert.js';
import type { PaletteColor } from '@aipindou/registry';
import { EMPTY_CELL } from './match.js';
import type { SourceImage } from './resample.js';

export interface DetailMasks {
  cols: number;
  rows: number;
  /** 每格关键度 0-1，越高越不允许被简化 */
  importance: Float32Array;
  /** 深色小特征格（眼睛、嘴、描边、深色纹样） */
  dark: Uint8Array;
  /** 亮色小特征格（眼睛高光、金属反光） */
  light: Uint8Array;
  /** 明暗纹理格（需要保留深浅层次） */
  texture: Uint8Array;
  /** 受强保护的格子：关键特征及其外扩一圈 */
  critical: Uint8Array;
}

/** 判定「深色像素」的亮度上限；眼睛/描边远低于此，唇色、深红也够得着 */
const DARK_PIXEL_LUMA = 100;
/** 深色像素的最小面积占比，低于这个量不足以构成可辨认特征 */
const DARK_SHARE_MIN = 0.15;
/** 比周围一圈暗这么多（亮度差）才算「浅底上的深色特征」 */
const DARK_CONTRAST_MIN = 30;
/** 深色特征的整格亮度上限，避免把整张暗图的内部纹理误判成特征 */
const DARK_MEAN_MAX = 190;
/** 亮色特征的最小整格亮度 */
const LIGHT_MEAN_MIN = 120;
/** 明暗纹理的最小格内亮度跨度 */
const TEXTURE_CONTRAST_MIN = 40;
/** 纹理格与周围一圈的平均亮度差上限：超过说明是边缘格，不按纹理保护 */
const TEXTURE_MEAN_TOLERANCE = 25;
/** 单轴最多统计的像素数，控制大图开销 */
const AXIS_SAMPLE_MAX = 96;
/** 判为「小特征」要求四周有多少比例的邻格明显更亮/更暗 */
const SURROUND_MAJORITY = 0.6;

/** 收集受保护色号：出现在关键格上的色号不允许被清理步骤合并 */
export function collectProtectedColors(
  grid: Uint16Array,
  masks: DetailMasks,
  colorCount: number,
  source: 'critical' | 'texture' | 'both' = 'both',
): Uint8Array {
  const flags = new Uint8Array(colorCount + 1);
  for (let i = 0; i < grid.length; i++) {
    const v = grid[i]!;
    if (v === 0) continue;
    const hit =
      (source !== 'texture' && masks.critical[i] === 1) ||
      (source !== 'critical' && masks.texture[i] === 1);
    if (hit) flags[v] = 1;
  }
  return flags;
}

/**
 * 按「色号的主要落点」判定保护色号。
 *
 * collectProtectedColors 只要某个色号有一格落在关键区域就保护它，
 * 对平涂插画过于宽松：描边会把整张图的每种颜色都「蹭」成受保护色，
 * 于是碎色与近似色永远合并不掉。这里改成占比判定——只有过半格子都在
 * 关键区域的色号（真正的特征色，如眼睛、描边主色）才不允许合并。
 */
export function collectFeatureColors(
  grid: Uint16Array,
  masks: DetailMasks,
  colorCount: number,
  source: 'critical' | 'both' = 'critical',
  minShare = 0.5,
): Uint8Array {
  const total = new Uint32Array(colorCount + 1);
  const hit = new Uint32Array(colorCount + 1);
  for (let i = 0; i < grid.length; i++) {
    const v = grid[i]!;
    if (v === 0) continue;
    total[v] = (total[v] ?? 0) + 1;
    const onDetail =
      masks.critical[i] === 1 || (source === 'both' && masks.texture[i] === 1);
    if (onDetail) hit[v] = (hit[v] ?? 0) + 1;
  }
  const flags = new Uint8Array(colorCount + 1);
  for (let v = 1; v <= colorCount; v++) {
    if (total[v]! > 0 && hit[v]! / total[v]! >= minShare) flags[v] = 1;
  }
  return flags;
}

export function detectDetails(  src: SourceImage,
  cols: number,
  rows: number,
): DetailMasks {
  const { data, width, height } = src;
  const n = cols * rows;
  const importance = new Float32Array(n);
  const dark = new Uint8Array(n);
  const light = new Uint8Array(n);
  const texture = new Uint8Array(n);
  const meanL = new Float32Array(n);
  const valid = new Uint8Array(n);
  const contrast = new Float32Array(n);
  const stddev = new Float32Array(n);
  const darkShare = new Float32Array(n);

  // 第一遍：每格的亮度均值、极差、标准差
  for (let gy = 0; gy < rows; gy++) {
    const y0 = Math.floor((gy * height) / rows);
    const y1 = Math.max(y0 + 1, Math.floor(((gy + 1) * height) / rows));
    for (let gx = 0; gx < cols; gx++) {
      const x0 = Math.floor((gx * width) / cols);
      const x1 = Math.max(x0 + 1, Math.floor(((gx + 1) * width) / cols));
      const stepX = Math.max(1, Math.ceil((x1 - x0) / AXIS_SAMPLE_MAX));
      const stepY = Math.max(1, Math.ceil((y1 - y0) / AXIS_SAMPLE_MAX));

      let weight = 0;
      let sum = 0;
      let sumSq = 0;
      let minL = 255;
      let maxL = 0;
      let darkWeight = 0;

      for (let y = y0; y < y1 && y < height; y += stepY) {
        for (let x = x0; x < x1 && x < width; x += stepX) {
          const p = (y * width + x) * 4;
          const a = data[p + 3]! / 255;
          if (a <= 0) continue;
          const l =
            0.299 * data[p]! + 0.587 * data[p + 1]! + 0.114 * data[p + 2]!;
          weight += a;
          sum += l * a;
          sumSq += l * l * a;
          if (l < DARK_PIXEL_LUMA) darkWeight += a;
          if (a >= 0.5) {
            if (l < minL) minL = l;
            if (l > maxL) maxL = l;
          }
        }
      }

      const i = gy * cols + gx;
      if (weight <= 0 || minL > maxL) continue;
      valid[i] = 1;
      const mean = sum / weight;
      meanL[i] = mean;
      contrast[i] = maxL - minL;
      stddev[i] = Math.sqrt(Math.max(0, sumSq / weight - mean * mean));
      darkShare[i] = darkWeight / weight;
    }
  }

  // 第二遍：与周围一圈比较，找出「浅底上的深色小特征」与纹理格
  for (let y = 0; y < rows; y++) {
    for (let x = 0; x < cols; x++) {
      const i = y * cols + x;
      if (!valid[i]) continue;

      let neighborSum = 0;
      let neighborCount = 0;
      for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          if (dx === 0 && dy === 0) continue;
          const nx = x + dx;
          const ny = y + dy;
          if (nx < 0 || nx >= cols || ny < 0 || ny >= rows) continue;
          const ni = ny * cols + nx;
          if (!valid[ni]) continue;
          neighborSum += meanL[ni]!;
          neighborCount++;
        }
      }
      if (neighborCount === 0) continue;

      const surround = neighborSum / neighborCount;
      // 「小特征」与「大色块的边缘」要靠周围亮度分布区分：
      // 眼睛、鼻尖这类特征的四周几乎全是浅色，而黑白分区线两侧一半亮一半暗。
      // 只比较平均亮度会把所有边缘都当成特征，保护掩码一旦铺满全图，
      // 后续的碎色合并就再也做不动了（照片尤其严重）。
      let brighter = 0;
      let darker = 0;
      for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          if (dx === 0 && dy === 0) continue;
          const nx = x + dx;
          const ny = y + dy;
          if (nx < 0 || nx >= cols || ny < 0 || ny >= rows) continue;
          const ni = ny * cols + nx;
          if (!valid[ni]) continue;
          const diff = meanL[ni]! - meanL[i]!;
          if (diff >= DARK_CONTRAST_MIN) brighter++;
          else if (diff <= -DARK_CONTRAST_MIN) darker++;
        }
      }
      const majority = Math.ceil(neighborCount * SURROUND_MAJORITY);

      const isDark =
        darkShare[i]! >= DARK_SHARE_MIN &&
        meanL[i]! < DARK_MEAN_MAX &&
        surround - meanL[i]! >= DARK_CONTRAST_MIN &&
        brighter >= majority;
      // 反向情形：暗底上的小亮点（眼睛高光、金属反光）。
      // 这类格子一旦被主色取走，眼神就没了，同样需要单独标记。
      const isLight =
        !isDark &&
        meanL[i]! > LIGHT_MEAN_MIN &&
        meanL[i]! - surround >= DARK_CONTRAST_MIN &&
        darker >= majority;
      // 纹理指「格内本身有明暗变化、但与周围整体亮度一致」的区域；
      // 抗锯齿描边格虽然跨度也大，却和邻格亮度差明显，留给边缘清理处理。
      const isTexture =
        !isDark &&
        !isLight &&
        contrast[i]! >= TEXTURE_CONTRAST_MIN &&
        Math.abs(meanL[i]! - surround) < TEXTURE_MEAN_TOLERANCE;

      dark[i] = isDark ? 1 : 0;
      light[i] = isLight ? 1 : 0;
      texture[i] = isTexture ? 1 : 0;
      if (isDark || isLight) {
        importance[i] = 1;
      } else if (isTexture) {
        // 纹理越强，越要保住它的深浅层次
        importance[i] = Math.min(0.95, 0.5 + contrast[i]! / 200);
      } else {
        importance[i] = Math.min(0.45, stddev[i]! / 90);
      }
    }
  }

  // 深色特征外扩一圈：睫毛、描边的抗锯齿通常落在相邻格，
  // 它们和特征本体是同一个视觉单元，必须一起保护。
  const critical = new Uint8Array(dark);
  for (let y = 0; y < rows; y++) {
    for (let x = 0; x < cols; x++) {
      const i = y * cols + x;
      if (dark[i] !== 1 && light[i] !== 1) continue;
      for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          const nx = x + dx;
          const ny = y + dy;
          if (nx < 0 || nx >= cols || ny < 0 || ny >= rows) continue;
          critical[ny * cols + nx] = 1;
        }
      }
    }
  }

  return { cols, rows, importance, dark, light, texture, critical };
}

/** 小特征连通域的面积上限（格）。超过它说明是大色块的边缘，不是五官。 */
const FEATURE_MAX_CELLS = 8;

/** 细线：长度超过这么多格才算结构，否则是噪点 */
const THIN_STRUCTURE_MIN_CELLS = 6;
/** 细线与周围亮度差的最小值（Lab L*），用来区分「线」和「同一块颜色的抖动」 */
const THIN_STRUCTURE_DELTA_L = 6;

/**
 * 检出「细线结构」（线稿的描边、发丝、帽子上的一圈圈纹理线）。
 *
 * 这类结构在拼豆尺寸下只有一格宽，是画面辨识度的重要来源，却和噪点一样
 * 表现为「少数格子的异色」。两者的区别在形状：线是**连成一条**的，
 * 噪点是一两格的孤立点。
 *
 * 判据：本格比周围一圈明显更暗（或更亮），且同向格的连通域长度达到
 * THIN_STRUCTURE_MIN_CELLS。输出的掩码用于让降噪/吸附跳过这些格子——
 * 否则细线会被一格一格地抹掉，图纸上留下一串断断续续的棕色虚线。
 */
export function detectThinStructures(
  grid: Uint16Array,
  cols: number,
  rows: number,
  colors: PaletteColor[],
): Uint8Array {
  const n = cols * rows;
  const lightness = new Float32Array(colors.length + 1);
  for (let v = 1; v <= colors.length; v++) {
    lightness[v] = (colors[v - 1]!.lab as Lab)[0];
  }

  const dark = new Uint8Array(n);
  const light = new Uint8Array(n);
  for (let y = 0; y < rows; y++) {
    for (let x = 0; x < cols; x++) {
      const i = y * cols + x;
      const own = grid[i]!;
      if (own === EMPTY_CELL) continue;
      let sum = 0;
      let count = 0;
      for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          if (dx === 0 && dy === 0) continue;
          const nx = x + dx;
          const ny = y + dy;
          if (nx < 0 || nx >= cols || ny < 0 || ny >= rows) continue;
          const nv = grid[ny * cols + nx]!;
          if (nv === EMPTY_CELL) continue;
          sum += lightness[nv]!;
          count++;
        }
      }
      if (count === 0) continue;
      const diff = lightness[own]! - sum / count;
      if (diff <= -THIN_STRUCTURE_DELTA_L) dark[i] = 1;
      else if (diff >= THIN_STRUCTURE_DELTA_L) light[i] = 1;
    }
  }

  const out = new Uint8Array(n);
  for (const seed of [dark, light]) {
    const visited = new Uint8Array(n);
    const stack: number[] = [];
    const component: number[] = [];
    for (let start = 0; start < n; start++) {
      if (seed[start] !== 1 || visited[start] === 1) continue;
      component.length = 0;
      stack.length = 0;
      stack.push(start);
      visited[start] = 1;
      while (stack.length > 0) {
        const cur = stack.pop()!;
        component.push(cur);
        const x = cur % cols;
        const y = (cur / cols) | 0;
        for (let dy = -1; dy <= 1; dy++) {
          for (let dx = -1; dx <= 1; dx++) {
            if (dx === 0 && dy === 0) continue;
            const nx = x + dx;
            const ny = y + dy;
            if (nx < 0 || nx >= cols || ny < 0 || ny >= rows) continue;
            const ni = ny * cols + nx;
            if (seed[ni] !== 1 || visited[ni] === 1) continue;
            visited[ni] = 1;
            stack.push(ni);
          }
        }
      }
      if (component.length < THIN_STRUCTURE_MIN_CELLS) continue;
      for (const cell of component) out[cell] = 1;
    }
  }
  return out;
}

/**
 * 只保留「小面积」的深浅特征。
 *
 * 亮度对比度分不清「眼睛」和「黑白分界线的拐角」——两者都是一颗深色豆被浅色包围。
 * 真正的区别在尺度：眼睛只有一两格，拐角属于一片连续的大暗块。这里按连通域面积
 * 过滤，再向外扩一圈（抗锯齿过渡格与本体是同一视觉单元）。
 *
 * 用于碎色扫尾阶段的保护区：那一阶段会吸收 1–2 格的孤点，若保护掩码把大色块边缘
 * 也算进去，照片类素材几乎半张图都是「受保护」，零散豆子就永远清不掉。
 */
export function smallFeatureCells(masks: DetailMasks): Uint8Array {
  const { cols, rows, dark, light } = masks;
  const n = cols * rows;
  const seed = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    if (dark[i] === 1 || light[i] === 1) seed[i] = 1;
  }

  const out = new Uint8Array(n);
  const visited = new Uint8Array(n);
  const stack: number[] = [];
  const component: number[] = [];

  for (let start = 0; start < n; start++) {
    if (seed[start] !== 1 || visited[start] === 1) continue;
    component.length = 0;
    stack.length = 0;
    stack.push(start);
    visited[start] = 1;
    while (stack.length > 0) {
      const cur = stack.pop()!;
      component.push(cur);
      const x = cur % cols;
      const y = (cur / cols) | 0;
      const visit = (nx: number, ny: number) => {
        if (nx < 0 || nx >= cols || ny < 0 || ny >= rows) return;
        const ni = ny * cols + nx;
        if (seed[ni] !== 1 || visited[ni] === 1) return;
        visited[ni] = 1;
        stack.push(ni);
      };
      visit(x + 1, y);
      visit(x - 1, y);
      visit(x, y + 1);
      visit(x, y - 1);
    }
    if (component.length > FEATURE_MAX_CELLS) continue;
    for (const cell of component) out[cell] = 1;
  }

  // 外扩一圈，覆盖特征的抗锯齿过渡带
  const dilated = new Uint8Array(out);
  for (let y = 0; y < rows; y++) {
    for (let x = 0; x < cols; x++) {
      if (out[y * cols + x] !== 1) continue;
      for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          const nx = x + dx;
          const ny = y + dy;
          if (nx < 0 || nx >= cols || ny < 0 || ny >= rows) continue;
          dilated[ny * cols + nx] = 1;
        }
      }
    }
  }
  return dilated;
}
