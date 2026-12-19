/**
 * 去背景。
 *
 * 从四条边界向内做 flood-fill，把与边缘连通的背景像素置为透明。
 * 只从边界出发是关键：若按颜色全局清除，主体内部与背景同色的区域
 * （白衣服、白色高光）会被一并挖空。
 *
 * 背景不必是白色。插画/商品图常见渐变底、双色底、浅灰底，这里先统计
 * 边缘像素的颜色簇（最多 3 个锚点），再让 flood-fill 在「贴着任一锚点」
 * 或「沿着渐变缓慢漂移」两种条件下向内推进。真实照片式的杂乱背景只会有
 * 局部被清除——宁可在后续降噪里收掉，也不要把主体边缘挖穿。
 *
 * 只对不含 alpha 通道的素材有意义（JPG、截图）。PNG 抠图素材的透明区域
 * 在采样阶段就已经是空格了。
 */

import type { SourceImage } from './resample.js';

/** 与边缘色的容差。默认值偏保守，宁可留下背景也不要挖穿主体。 */
export const DEFAULT_BG_TOLERANCE = 6;

interface Anchor {
  r: number;
  g: number;
  b: number;
  share: number;
}

/**
 * 统计边缘颜色簇。
 *
 * 4bit 量化既能吃掉 JPG 噪声，又不会把相近的两档底色合并成一档。
 *
 * 光看「边缘出现得多」是不够的：人物/形象常常在画面底部被裁切，主体颜色
 * 本身就会占满底边一大段，被误当成背景锚点后，flood-fill 会把整个主体
 * 那块颜色清空（图纸上表现为身体变成一片空格）。因此这里要求候选色
 * **至少在两个角落同时出现**——背景通常包围主体，主体最多占据一两个角。
 * 若没有任何候选满足（例如主体铺满四角），退回按边缘占比的老规则。
 */
function estimateAnchors(
  data: Uint8ClampedArray | Uint8Array,
  width: number,
  height: number,
): Anchor[] {
  const buckets = new Map<
    number,
    { count: number; r: number; g: number; b: number; corners: number }
  >();
  const keyOf = (index: number) => {
    const p = index * 4;
    const r = data[p]!;
    const g = data[p + 1]!;
    const b = data[p + 2]!;
    return { key: ((r >> 4) << 8) | ((g >> 4) << 4) | (b >> 4), r, g, b };
  };
  const add = (index: number) => {
    const { key, r, g, b } = keyOf(index);
    const bucket = buckets.get(key);
    if (bucket) {
      bucket.count++;
      bucket.r += r;
      bucket.g += g;
      bucket.b += b;
    } else {
      buckets.set(key, { count: 1, r, g, b, corners: 0 });
    }
  };
  for (let x = 0; x < width; x++) {
    add(x);
    if (height > 1) add((height - 1) * width + x);
  }
  for (let y = 1; y < height - 1; y++) {
    add(y * width);
    if (width > 1) add(y * width + width - 1);
  }

  // 四个角落各自统计一次，记录哪些色簇「同时出现在多个角落」
  const side = Math.max(4, Math.round(Math.min(width, height) * 0.08));
  const corners: [number, number][] = [
    [0, 0],
    [width - side, 0],
    [0, height - side],
    [width - side, height - side],
  ];
  for (const [ox, oy] of corners) {
    const local = new Map<number, number>();
    for (let y = oy; y < Math.min(height, oy + side); y++) {
      for (let x = ox; x < Math.min(width, ox + side); x++) {
        const { key } = keyOf(y * width + x);
        local.set(key, (local.get(key) ?? 0) + 1);
      }
    }
    const patchArea = side * side;
    for (const [key, count] of local) {
      if (count / patchArea < 0.05) continue;
      const bucket = buckets.get(key);
      if (bucket) bucket.corners++;
    }
  }

  let total = 0;
  for (const bucket of buckets.values()) total += bucket.count;
  if (total === 0) return [];

  const sorted = [...buckets.values()].sort((a, b) => b.count - a.count);
  const pick = (requireCorners: boolean): Anchor[] => {
    const anchors: Anchor[] = [];
    let covered = 0;
    for (const bucket of sorted) {
      const share = bucket.count / total;
      if (share < 0.06) break;
      if (requireCorners && bucket.corners < 2) continue;
      anchors.push({
        r: bucket.r / bucket.count,
        g: bucket.g / bucket.count,
        b: bucket.b / bucket.count,
        share,
      });
      covered += share;
      if (anchors.length >= 3 || covered >= 0.92) break;
    }
    return anchors;
  };

  const strict = pick(true);
  return strict.length > 0 ? strict : pick(false);
}

/**
 * 在采样前按像素清除边缘连通的背景。
 *
 * 颜色容差用两条闸门：
 * - 与某个背景锚点的差距 ≤ tolerance × 3（覆盖 JPG 压缩噪声）；
 * - 与相邻背景像素的差距很小且累计漂移有限（吃掉渐变背景）。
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

  const anchors = estimateAnchors(data, width, height);
  if (anchors.length === 0) return src;

  // tolerance 的单位沿用格子级 ΔE 的配置口径；原图像素用 RGB 距离做快速闸门。
  // 默认值 6 对应约 18 的 RGB 半径，足够覆盖背景微噪声，但不会穿过深色描边。
  const radius = Math.max(10, Math.min(36, tolerance * 3));
  const radiusSq = radius * radius;
  // 渐变背景允许逐像素缓慢漂移，但累计偏离自己的锚点不能太远。
  // 这个上限必须收得比「主体与背景的色差」更小：浅色主体（米白、淡粉、奶油色）
  // 与白底只差 25–40 的 RGB 距离，一旦漂移上限放到 45 以上，flood-fill 会顺着
  // 柔边越过描边漏进主体内部，把整块浅色区域清成空洞。
  const driftSq = Math.max(20, radius * 1.45) ** 2;
  const stepSq = 12 * 12;

  const colorSq = (index: number, a: Anchor): number => {
    const p = index * 4;
    const dr = data[p]! - a.r;
    const dg = data[p + 1]! - a.g;
    const db = data[p + 2]! - a.b;
    return dr * dr + dg * dg + db * db;
  };

  const visited = new Uint8Array(total);
  const queue = new Int32Array(total);
  // 每个像素记录推进到它时所属的锚点，用于判断漂移距离
  const reachedAnchor = new Int32Array(total).fill(-1);
  let head = 0;
  let tail = 0;

  const nearestAnchor = (index: number): number => {
    let best = -1;
    let bestDist = radiusSq;
    for (let k = 0; k < anchors.length; k++) {
      const d = colorSq(index, anchors[k]!);
      if (d <= bestDist) {
        bestDist = d;
        best = k;
      }
    }
    return best;
  };

  const enqueueIfBackground = (index: number) => {
    if (visited[index]) return;
    const anchor = nearestAnchor(index);
    if (anchor < 0) return;
    visited[index] = 1;
    reachedAnchor[index] = anchor;
    queue[tail++] = index;
  };

  for (let x = 0; x < width; x++) {
    enqueueIfBackground(x);
    if (height > 1) enqueueIfBackground((height - 1) * width + x);
  }
  for (let y = 1; y < height - 1; y++) {
    enqueueIfBackground(y * width);
    if (width > 1) enqueueIfBackground(y * width + width - 1);
  }

  const out = new Uint8ClampedArray(data);
  while (head < tail) {
    const index = queue[head++]!;
    const p = index * 4;
    const pr = data[p]!;
    const pg = data[p + 1]!;
    const pb = data[p + 2]!;
    const anchor = anchors[reachedAnchor[index]!]!;

    out[p + 3] = 0;
    const x = index % width;
    const y = (index / width) | 0;
    const spread = (nx: number, ny: number) => {
      if (nx < 0 || nx >= width || ny < 0 || ny >= height) return;
      const ni = ny * width + nx;
      if (visited[ni]) return;
      const np = ni * 4;
      const dr = data[np]! - pr;
      const dg = data[np + 1]! - pg;
      const db = data[np + 2]! - pb;
      const stepSqValue = dr * dr + dg * dg + db * db;
      const anchorSq = colorSq(ni, anchor);
      // 两种情况算背景：
      // 1) 自身就落在锚点的容差半径内。必须只看「到锚点的距离」而不是「与
      //    相邻像素的差」，否则 JPEG 噪声或极轻的渐晕（十几个色阶）会把它挡在
      //    外面，主体轮廓上就留下一圈洗不掉的浅色描边；
      // 2) 颜色虽然在半径外，但相对相邻背景像素只是一小步、累计偏移也有限，
      //    用来吃掉真正的渐变底。
      if (anchorSq > radiusSq && !(stepSqValue <= stepSq && anchorSq <= driftSq)) {
        return;
      }
      visited[ni] = 1;
      reachedAnchor[ni] = reachedAnchor[index]!;
      queue[tail++] = ni;
    };
    spread(x - 1, y);
    spread(x + 1, y);
    spread(x, y - 1);
    spread(x, y + 1);
  }

  dropIsolatedIslands(out, width, height);

  return { width, height, data: out };
}

/** 与主体分离的孤岛面积下限：主体面积的这个比例以下视为残留 */
const ISLAND_AREA_RATIO = 0.005;
/** 孤岛的绝对面积下限（像素），避免小图上误删主体细节 */
const ISLAND_MIN_PIXELS = 16;

/**
 * 去掉与主体分离的细小孤岛。
 *
 * 去背景只能按颜色清掉背景，可背景上的水印、印章、日期、抖音号这类「异色小块」
 * 颜色与背景无关，会原样留在图纸里，变成右下角一坨毫无意义的豆子。
 * 它们在空间上有一个共同特征：与主体不连通，且面积远小于主体。
 *
 * 只删「远小于主体」的孤岛，正常的分体装饰（周围的星星、花朵）只要不太小就
 * 会保留；主体本身是最大连通域，永远不会被删。
 */
function dropIsolatedIslands(
  data: Uint8ClampedArray | Uint8Array,
  width: number,
  height: number,
): void {
  const total = width * height;
  const visited = new Uint8Array(total);
  const stack = new Int32Array(total);
  const regions: { cells: number[]; area: number }[] = [];
  let largest = 0;

  for (let start = 0; start < total; start++) {
    if (visited[start] || data[start * 4 + 3]! < 128) continue;
    let head = 0;
    let tail = 0;
    let area = 0;
    const cells: number[] = [];
    stack[tail++] = start;
    visited[start] = 1;
    while (head < tail) {
      const cur = stack[head++]!;
      area++;
      cells.push(cur);
      const x = cur % width;
      const y = (cur / width) | 0;
      const visit = (nx: number, ny: number) => {
        if (nx < 0 || nx >= width || ny < 0 || ny >= height) return;
        const ni = ny * width + nx;
        if (visited[ni] || data[ni * 4 + 3]! < 128) return;
        visited[ni] = 1;
        stack[tail++] = ni;
      };
      visit(x + 1, y);
      visit(x - 1, y);
      visit(x, y + 1);
      visit(x, y - 1);
    }
    if (area > largest) largest = area;
    regions.push({ cells, area });
  }

  if (regions.length <= 1 || largest === 0) return;
  const threshold = Math.max(ISLAND_MIN_PIXELS, largest * ISLAND_AREA_RATIO);
  for (const region of regions) {
    if (region.area >= threshold) continue;
    for (const cell of region.cells) data[cell * 4 + 3] = 0;
  }
}
