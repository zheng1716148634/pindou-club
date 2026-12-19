import { describe, expect, it } from 'vitest';
import { removeBackgroundPixels } from './background.js';
import type { SourceImage } from './resample.js';

function makeImage(
  width: number,
  height: number,
  paint: (x: number, y: number) => [number, number, number, number],
): SourceImage {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const [r, g, b, a] = paint(x, y);
      const p = (y * width + x) * 4;
      data[p] = r;
      data[p + 1] = g;
      data[p + 2] = b;
      data[p + 3] = a;
    }
  }
  return { width, height, data };
}

function alphaAt(src: SourceImage, x: number, y: number): number {
  return src.data[(y * src.width + x) * 4 + 3]!;
}

describe('removeBackgroundPixels', () => {
  it('纯色白底仍然被清除，主体完整', () => {
    const src = makeImage(40, 40, (x, y) => {
      const inCircle = (x - 20) ** 2 + (y - 20) ** 2 < 12 ** 2;
      return inCircle ? [220, 40, 60, 255] : [255, 255, 255, 255];
    });
    const out = removeBackgroundPixels(src);
    expect(alphaAt(out, 0, 0)).toBe(0);
    expect(alphaAt(out, 20, 20)).toBe(255);
  });

  it('非白色纯色底（蓝色）同样被识别并清除', () => {
    const src = makeImage(40, 40, (x, y) => {
      const inCircle = (x - 20) ** 2 + (y - 20) ** 2 < 12 ** 2;
      return inCircle ? [240, 200, 40, 255] : [40, 90, 180, 255];
    });
    const out = removeBackgroundPixels(src);
    expect(alphaAt(out, 0, 0)).toBe(0);
    expect(alphaAt(out, 39, 39)).toBe(0);
    expect(alphaAt(out, 20, 20)).toBe(255);
  });

  it('左右双色底（渐变式分界）两侧都能清除', () => {
    const src = makeImage(60, 40, (x, y) => {
      const inCircle = (x - 30) ** 2 + (y - 20) ** 2 < 10 ** 2;
      if (inCircle) return [220, 60, 60, 255];
      return x < 30 ? [60, 160, 90, 255] : [250, 210, 90, 255];
    });
    const out = removeBackgroundPixels(src);
    expect(alphaAt(out, 2, 2)).toBe(0);
    expect(alphaAt(out, 57, 37)).toBe(0);
    expect(alphaAt(out, 30, 20)).toBe(255);
  });

  it('底色的浅色主体不会被当成背景挖掉', () => {
    const src = makeImage(40, 40, (x, y) => {
      const inCircle = (x - 20) ** 2 + (y - 20) ** 2 < 10 ** 2;
      // 主体是接近背景的浅蓝，但色差仍在容差之外
      return inCircle ? [150, 190, 230, 255] : [40, 90, 180, 255];
    });
    const out = removeBackgroundPixels(src);
    expect(alphaAt(out, 20, 20)).toBe(255);
    expect(alphaAt(out, 0, 0)).toBe(0);
  });

  it('主体贴住底边时，主体颜色不会被当成背景挖空', () => {
    // 白底 + 一个从画面中部一直延伸到底边的大红块（人物/物品常被底边裁切）
    const src = makeImage(120, 120, (x, y) => {
      const inBody = x >= 20 && x < 100 && y >= 60;
      if (inBody) return [220, 70, 60, 255];
      return [255, 255, 255, 255];
    });
    const out = removeBackgroundPixels(src);
    expect(alphaAt(out, 60, 110)).toBe(255);
    expect(alphaAt(out, 60, 90)).toBe(255);
    // 底边两侧仍是背景
    expect(alphaAt(out, 5, 115)).toBe(0);
    expect(alphaAt(out, 115, 115)).toBe(0);
  });

  it('已经带透明通道的素材原样返回', () => {
    const src = makeImage(10, 10, () => [255, 255, 255, 0]);
    const out = removeBackgroundPixels(src);
    expect(out).toBe(src);
  });

  it('与主体分离的细小孤岛（水印）被去掉，正常主体保留', () => {
    const src = makeImage(200, 200, (x, y) => {
      const inCircle = (x - 90) ** 2 + (y - 90) ** 2 < 80 ** 2;
      if (inCircle) return [210, 70, 80, 255];
      // 右下角一块与主体同级色的小方块：典型的水印/logo 残留
      const inMark = x >= 170 && x <= 177 && y >= 178 && y <= 185;
      if (inMark) return [250, 248, 240, 255];
      return [246, 224, 180, 255];
    });
    const out = removeBackgroundPixels(src);
    expect(alphaAt(out, 174, 181)).toBe(0);
    expect(alphaAt(out, 90, 90)).toBe(255);
  });

  it('面积足够大的分体元素不会被当成残留删掉', () => {
    const src = makeImage(120, 120, (x, y) => {
      const inCircle = (x - 40) ** 2 + (y - 40) ** 2 < 30 ** 2;
      const inBlock = x >= 90 && x <= 112 && y >= 80 && y <= 102;
      if (inCircle) return [210, 70, 80, 255];
      if (inBlock) return [60, 90, 200, 255];
      return [246, 224, 180, 255];
    });
    const out = removeBackgroundPixels(src);
    expect(alphaAt(out, 100, 90)).toBe(255);
  });
});
