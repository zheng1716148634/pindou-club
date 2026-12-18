/**
 * 去背景。
 *
 * 从四条边界向内做 flood-fill，把与边缘同色的连通区域清成空格。
 * 只从边界出发是关键：若按颜色全局清除，主体内部与背景同色的区域
 * （白衣服、白色高光）会被一并挖空。
 *
 * 只对不含 alpha 通道的素材有意义（JPG、截图）。PNG 抠图素材的透明区域
 * 在采样阶段就已经是空格了。
 */

import { deltaE2000 } from '../color/ciede2000.js';
import type { Lab } from '../color/convert.js';
import type { PaletteColor } from '@aipindou/registry';
import { EMPTY_CELL } from './match.js';
import type { SourceImage } from './resample.js';

/** 与边缘色的容差。默认值偏保守，宁可留下背景也不要挖穿主体。 */
export const DEFAULT_BG_TOLERANCE = 6;

/**
 * 在采样前按像素清除边缘连通的背景。
 *
 * 仅在格子级别清背景会丢失细线：降到 52 格以后，人物轮廓可能只剩半格，
 * 颜色匹配会把背景的轻微压缩噪声变成另一种蓝色，随后它无法再从边缘连通到
 * 原背景色。先在原图分辨率做 flood-fill，可以同时保留被细线隔开的气球、衣服
 * 和脚部细节，再把透明度交给后续采样处理。
 */
export function removeBackgroundPixels(
  src: SourceImage,
  tolerance = DEFAULT_BG_TOLERANCE,
): SourceImage {
  const { width, height, data } = src;
  const total = width * height;
  if (width <= 0 || height <= 0 || total === 0) return src;

  // 抠图 PNG 已经提供了透明度，跳过颜色背景推断，避免重新擦掉主体边缘。
  for (let i = 0; i < total; i++) {
    if (data[i * 4 + 3]! < 250) return src;
  }

  // 从边缘最常见的 16 级颜色桶估计背景，避免某个角落的压缩噪声影响基准色。
  const buckets = new Map<number, { count: number; r: number; g: number; b: number }>();
  const addBorderPixel = (index: number) => {
    const p = index * 4;
    const r = data[p]!;
    const g = data[p + 1]!;
    const b = data[p + 2]!;
    const key = ((r >> 4) << 8) | ((g >> 4) << 4) | (b >> 4);
    const bucket = buckets.get(key);
    if (bucket) {
      bucket.count++;
      bucket.r += r;
      bucket.g += g;
      bucket.b += b;
    } else {
      buckets.set(key, { count: 1, r, g, b });
    }
  };
  for (let x = 0; x < width; x++) {
    addBorderPixel(x);
    if (height > 1) addBorderPixel((height - 1) * width + x);
  }
  for (let y = 1; y < height - 1; y++) {
    addBorderPixel(y * width);
    if (width > 1) addBorderPixel(y * width + width - 1);
  }

  let background = { count: 0, r: 0, g: 0, b: 0 };
  for (const bucket of buckets.values()) {
    if (bucket.count > background.count) background = bucket;
  }
  if (background.count === 0) return src;
  const bgR = background.r / background.count;
  const bgG = background.g / background.count;
  const bgB = background.b / background.count;

  // tolerance 的单位沿用格子级 ΔE 的配置口径；原图像素用 RGB 距离做快速闸门。
  // 默认值 6 对应约 18 的 RGB 半径，足够覆盖 JPG/截图的背景微噪声，
  // 但不会穿过深色描边。
  const radius = Math.max(10, Math.min(36, tolerance * 3));
  const radiusSq = radius * radius;
  const isBackground = (index: number) => {
    const p = index * 4;
    const dr = data[p]! - bgR;
    const dg = data[p + 1]! - bgG;
    const db = data[p + 2]! - bgB;
    return dr * dr + dg * dg + db * db <= radiusSq;
  };

  const visited = new Uint8Array(total);
  const queue = new Int32Array(total);
  let head = 0;
  let tail = 0;
  const enqueue = (index: number) => {
    if (visited[index]) return;
    visited[index] = 1;
    queue[tail++] = index;
  };
  for (let x = 0; x < width; x++) {
    enqueue(x);
    if (height > 1) enqueue((height - 1) * width + x);
  }
  for (let y = 1; y < height - 1; y++) {
    enqueue(y * width);
    if (width > 1) enqueue(y * width + width - 1);
  }

  const out = new Uint8ClampedArray(data);
  while (head < tail) {
    const index = queue[head++]!;
    if (!isBackground(index)) continue;
    out[index * 4 + 3] = 0;
    const x = index % width;
    const y = (index / width) | 0;
    if (x > 0) enqueue(index - 1);
    if (x + 1 < width) enqueue(index + 1);
    if (y > 0) enqueue(index - width);
    if (y + 1 < height) enqueue(index + width);
  }

  return { width, height, data: out };
}

export function removeBackground(
  grid: Uint16Array,
  cols: number,
  rows: number,
  colors: PaletteColor[],
  tolerance = DEFAULT_BG_TOLERANCE,
): number {
  const n = cols * rows;
  const visited = new Uint8Array(n);
  const stack: number[] = [];

  const seed = (i: number) => {
    if (!visited[i] && grid[i] !== EMPTY_CELL) {
      visited[i] = 1;
      stack.push(i);
    }
  };

  // 以四角与四边的多数色作为背景色基准，比只取左上角一格稳健
  const edgeCounts = new Map<number, number>();
  const tally = (i: number) => {
    const v = grid[i]!;
    if (v !== EMPTY_CELL) edgeCounts.set(v, (edgeCounts.get(v) ?? 0) + 1);
  };
  for (let x = 0; x < cols; x++) {
    tally(x);
    tally((rows - 1) * cols + x);
  }
  for (let y = 0; y < rows; y++) {
    tally(y * cols);
    tally(y * cols + cols - 1);
  }
  if (edgeCounts.size === 0) return 0;

  let bgValue = -1;
  let bgCount = -1;
  for (const [v, c] of edgeCounts) {
    if (c > bgCount) {
      bgCount = c;
      bgValue = v;
    }
  }
  const bgLab = colors[bgValue - 1]!.lab as Lab;

  for (let x = 0; x < cols; x++) {
    seed(x);
    seed((rows - 1) * cols + x);
  }
  for (let y = 0; y < rows; y++) {
    seed(y * cols);
    seed(y * cols + cols - 1);
  }

  let cleared = 0;
  while (stack.length > 0) {
    const cur = stack.pop()!;
    const v = grid[cur]!;
    if (v === EMPTY_CELL) continue;
    if (deltaE2000(bgLab, colors[v - 1]!.lab as Lab) > tolerance) continue;

    grid[cur] = EMPTY_CELL;
    cleared++;

    const x = cur % cols;
    const y = (cur / cols) | 0;
    const push = (nx: number, ny: number) => {
      if (nx < 0 || nx >= cols || ny < 0 || ny >= rows) return;
      const ni = ny * cols + nx;
      if (!visited[ni]) {
        visited[ni] = 1;
        stack.push(ni);
      }
    };
    push(x + 1, y);
    push(x - 1, y);
    push(x, y + 1);
    push(x, y - 1);
  }

  return cleared;
}
