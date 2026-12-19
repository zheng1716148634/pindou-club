import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import type { Palette, PaletteColor } from '@aipindou/registry';
import { generate } from './generate.js';
import { EMPTY_CELL } from './pipeline/match.js';
import { mergeAdjacentSimilarColors, mergeSimilarColors } from './pipeline/denoise.js';
import { detectDetails } from './pipeline/detail.js';
import { refillIsolatedCells } from './pipeline/spatial.js';
import { validateLayout } from './pipeline/validate.js';
import { looksLikeLineArt, sampleCells } from './pipeline/sample.js';
import { deltaE2000 } from './color/ciede2000.js';
import { linearToSrgb, hexToRgb } from './color/convert.js';
import type { SourceImage } from './pipeline/resample.js';

const __dirname = dirname(fileURLToPath(import.meta.url));

function loadPaletteSync(id: string): Palette {
  const file = join(__dirname, '..', '..', 'registry', 'data', `${id}.json`);
  return JSON.parse(readFileSync(file, 'utf8')) as Palette;
}

const MARD = loadPaletteSync('mard-221');

/** 造一张纯色块测试图 */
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

describe('生成管线端到端', () => {
  it('白底上的浅色主体不会被当成背景清成空洞', () => {
    // 白底 + 奶油色椭圆主体 + 深色描边（描边顶部留一个 4px 缺口，模拟断线）
    const img = makeImage(200, 200, (x, y) => {
      const dx = (x - 100) / 78;
      const dy = (y - 105) / 88;
      const d = dx * dx + dy * dy;
      const gap = x >= 96 && x <= 100 && y < 30;
      if (d < 1 && d > 0.72 && !gap) return [92, 50, 46, 255];
      if (d <= 0.72) return [250, 242, 226, 255];
      return [255, 255, 255, 255];
    });

    const { pattern, report } = generate(img, MARD, {
      cols: 40,
      rows: 40,
      removeBackground: true,
      denoise: { minRegionSize: 2, minColorCount: 5, maxMergeDeltaE: 15 },
      maxSimilarDeltaE: 8,
      maxAdjacentDeltaE: 12,
    });

    // 主体内部不能出现空白：中心与描边内侧都必须有豆
    const at = (x: number, y: number) => pattern.grid[y * 40 + x]!;
    expect(at(20, 20)).not.toBe(EMPTY_CELL);
    expect(at(20, 8)).not.toBe(EMPTY_CELL);
    expect(at(14, 26)).not.toBe(EMPTY_CELL);
    // 主体外的四角仍是空白
    expect(at(1, 1)).toBe(EMPTY_CELL);
    expect(at(38, 38)).toBe(EMPTY_CELL);
    expect(report.colorCount).toBeGreaterThan(0);
  });
  it('左右两色块生成两色图纸，尺寸与用量都对得上', () => {
    const img = makeImage(64, 64, (x) =>
      x < 32 ? [220, 30, 40, 255] : [30, 60, 200, 255],
    );

    const { pattern, bom } = generate(img, MARD, { cols: 32, rows: 32 });

    expect(pattern.size).toEqual({ cols: 32, rows: 32 });
    expect(pattern.grid.length).toBe(32 * 32);
    expect(pattern.palette.length).toBe(2);
    expect(bom.totalBeads).toBe(32 * 32);
    expect(bom.totalColors).toBe(2);
    // 两块面积相等
    expect(bom.entries[0]!.beads).toBe(512);
    expect(bom.entries[1]!.beads).toBe(512);
  });

  it('可用色是输入域：输出绝不会出现色板外的颜色', () => {
    const img = makeImage(64, 64, (x, y) => [
      (x * 4) % 256,
      (y * 4) % 256,
      ((x + y) * 2) % 256,
      255,
    ]);

    // 只给三种颜色
    const available = [
      MARD.colors.find((c) => c.code === 'H2')!,
      MARD.colors.find((c) => c.code === 'H7')!,
      MARD.colors.find((c) => c.code === 'A1')!,
    ];

    const { pattern } = generate(img, MARD, {
      cols: 24,
      rows: 24,
      availableColors: available,
      denoise: { minRegionSize: 0, minColorCount: 0 },
    });

    const allowed = new Set(available.map((c) => c.code));
    for (const color of pattern.palette) {
      expect(allowed.has(color.code)).toBe(true);
    }
    expect(pattern.palette.length).toBeLessThanOrEqual(3);
  });

  it('可用色为空时给出可操作的报错，而不是产出空图', () => {
    const img = makeImage(8, 8, () => [100, 100, 100, 255]);
    expect(() =>
      generate(img, MARD, { cols: 4, rows: 4, availableColors: [] }),
    ).toThrow(/至少选择一种颜色/);
  });

  it('透明区域成为空格，不计入用料', () => {
    const img = makeImage(32, 32, (x, y) =>
      // 左上四分之一透明
      x < 16 && y < 16 ? [0, 0, 0, 0] : [200, 50, 50, 255],
    );

    const { pattern, bom } = generate(img, MARD, { cols: 16, rows: 16 });

    let empty = 0;
    for (let i = 0; i < pattern.grid.length; i++) {
      if (pattern.grid[i] === EMPTY_CELL) empty++;
    }
    expect(empty).toBe(64);
    expect(bom.emptyCells).toBe(64);
    expect(bom.totalBeads).toBe(16 * 16 - 64);
  });

  it('BOM 的颗数合计等于非空格数，袋数按整袋向上取整', () => {
    const img = makeImage(60, 60, (x, y) => [
      (x * 8) % 256,
      (y * 8) % 256,
      128,
      255,
    ]);

    const { pattern, bom } = generate(img, MARD, { cols: 30, rows: 30 });

    let nonEmpty = 0;
    for (let i = 0; i < pattern.grid.length; i++) {
      if (pattern.grid[i] !== EMPTY_CELL) nonEmpty++;
    }
    const sum = bom.entries.reduce((s, e) => s + e.beads, 0);
    expect(sum).toBe(nonEmpty);
    expect(bom.totalBeads).toBe(nonEmpty);
    // 每种颜色至少要买一袋
    for (const e of bom.entries) expect(e.bags).toBeGreaterThanOrEqual(1);
    // 图例与实际使用的颜色一一对应
    expect(bom.entries.length).toBe(pattern.palette.length);
  });

  it('1–4 颗的色号一律并掉，图纸里不再出现孤豆色号', () => {
    // 深色背景 + 中央两格纯白高光：用量只有两格，无论色差多大都并掉——
    // 一颗豆既看不出作用，又要用户为此单独换色
    const img = makeImage(40, 40, (x, y) => {
      const inHighlight = y >= 18 && y < 20 && x >= 18 && x < 20;
      return inHighlight ? [255, 255, 255, 255] : [20, 20, 30, 255];
    });

    const { pattern, bom, report } = generate(img, MARD, {
      cols: 20,
      rows: 20,
      sampleMode: 'dominant',
      denoise: { minRegionSize: 0, minColorCount: 4, maxMergeDeltaE: 12 },
    });

    // 只剩深色底色一个色号，且没有任何色号用量低于 5 颗
    expect(pattern.palette.length).toBe(1);
    for (const entry of bom.entries) expect(entry.beads).toBeGreaterThanOrEqual(5);
    expect(report.scatteredMergedColors + report.enforcedRareColors).toBeGreaterThan(0);
  });

  it('连成一条的细线保留，孤立的浅色噪点被抹掉', () => {
    // 浅色底 + 一条竖直细线（约 2px 宽）+ 一段与底色接近的 2 格噪点
    const img = makeImage(200, 200, (x, y) => {
      const line = x >= 99 && x <= 102 && y >= 20 && y <= 180;
      const dash = y >= 20 && y <= 26 && x >= 160 && x <= 163;
      if (line) return [60, 40, 35, 255];
      if (dash) return [222, 202, 160, 255];
      return [246, 224, 180, 255];
    });

    const { pattern } = generate(img, MARD, {
      cols: 40,
      rows: 40,
      removeBackground: false,
      denoise: { minRegionSize: 2, minColorCount: 5, maxMergeDeltaE: 15 },
      maxSimilarDeltaE: 6,
      maxAdjacentDeltaE: 10,
    });

    const col = 20; // 细线所在的列
    let lineCells = 0;
    for (let y = 0; y < 40; y++) {
      if (pattern.grid[y * 40 + col] !== pattern.grid[0]!) lineCells++;
    }
    // 细线贯穿整幅图（约 32 格），不允许被切成一串虚线
    expect(lineCells).toBeGreaterThan(28);

    // 短划只有 1-2 格，属于噪点，应被清理掉
    const dashCol = 32;
    let dashCells = 0;
    for (let y = 0; y < 40; y++) {
      if (pattern.grid[y * 40 + dashCol] !== pattern.grid[0]!) dashCells++;
    }
    expect(dashCells).toBe(0);
  });

  it('限色不会牺牲整张图的主色', () => {
    // 大面积红色 + 若干很小的近似色：限色应只并掉小色号，主色保持原色
    const img = makeImage(200, 200, (x, y) => {
      if (y < 180) return [190, 70, 75, 255];
      if (x < 40) return [196, 76, 80, 255];
      if (x < 80) return [184, 66, 72, 255];
      if (x < 120) return [200, 80, 84, 255];
      return [186, 68, 74, 255];
    });

    const { pattern } = generate(img, MARD, {
      cols: 40,
      rows: 40,
      removeBackground: false,
      maxColors: 2,
      denoise: { minRegionSize: 0, minColorCount: 0, maxMergeDeltaE: 0 },
      maxSimilarDeltaE: 0,
      maxAdjacentDeltaE: 0,
    });

    // 主色必须是原图那块面积最大的红，而不是被某个浅色替代
    const counts = new Map<number, number>();
    for (const v of pattern.grid) {
      if (!v) continue;
      counts.set(v, (counts.get(v) ?? 0) + 1);
    }
    let top = 0;
    let topCount = 0;
    for (const [v, c] of counts) {
      if (c > topCount) {
        topCount = c;
        top = v;
      }
    }
    const lab = pattern.palette[top - 1]!.lab;
    expect(lab[0]).toBeGreaterThan(40);
    expect(lab[0]).toBeLessThan(60);
    expect(lab[1]).toBeGreaterThan(30);
  });

  it('限色能把色号数压到上限以内', () => {
    const img = makeImage(80, 80, (x, y) => [
      (x * 3) % 256,
      (y * 5) % 256,
      ((x * y) / 4) % 256,
      255,
    ]);

    const { pattern, report } = generate(img, MARD, {
      cols: 40,
      rows: 40,
      maxColors: 8,
      denoise: { minRegionSize: 0, minColorCount: 0 },
    });

    expect(pattern.palette.length).toBeLessThanOrEqual(8);
    expect(report.limitRemoved.length).toBeGreaterThan(0);
  });

  it('报告如实给出匹配色差', () => {
    const img = makeImage(32, 32, () => [123, 87, 200, 255]);
    const { report } = generate(img, MARD, { cols: 16, rows: 16 });

    expect(report.averageDeltaE).toBeGreaterThanOrEqual(0);
    expect(report.maxDeltaE).toBeGreaterThanOrEqual(report.averageDeltaE);
  });

  it('线稿优先模式保住黑描边，不被抗锯齿稀释成灰色', () => {
    // 模拟 AI Q 版图：白底 + 平涂红块 + 4px 黑描边，描边两侧各 2px 抗锯齿灰带。
    // 背景加轻微噪声把颜色数推过像素画判定阈值，让 auto 走线稿分支。
    const img = makeImage(128, 128, (x, y) => {
      const inSquare = x >= 24 && x < 104 && y >= 24 && y < 104;
      const nearEdge =
        inSquare &&
        (x < 30 || x >= 98 || y < 30 || y >= 98);
      const outline =
        (x >= 24 && x < 28) || (x >= 100 && x < 104) ||
        (y >= 24 && y < 28) || (y >= 100 && y < 104);
      if (outline) return [10, 10, 12, 255];
      if (nearEdge) return [150, 150, 152, 255];
      if (inSquare) return [220, 60, 60, 255];
      return [250 + (x % 4), 250 + (y % 4), 252 + ((x * y) % 3), 255];
    });

    const blackCells = (mode: 'smooth' | 'lines' | 'auto') => {
      const { pattern } = generate(img, MARD, {
        cols: 32,
        rows: 32,
        sampleMode: mode,
        denoise: { minRegionSize: 0, minColorCount: 0 },
      });
      let black = 0;
      for (let i = 0; i < pattern.grid.length; i++) {
        const v = pattern.grid[i]!;
        if (v === EMPTY_CELL) continue;
        if (pattern.palette[v - 1]!.lab[0] < 25) black++;
      }
      return black;
    };

    // 描边周长约 4×76px，32 格制式下应命中数十格近黑色
    expect(blackCells('lines')).toBeGreaterThan(30);
    // 自动识别优先保留插画轮廓，即使这张图颜色数足够少、也符合像素画判定
    expect(blackCells('auto')).toBeGreaterThan(30);
    // smooth 现在按格内主色簇取代表色：描边占过半面积的格子不再被平均成灰，
    // 平涂插画的边缘也能直接落到黑豆上
    expect(blackCells('smooth')).toBeGreaterThan(30);
  });

  it('细描边（覆盖率不足半格）只有线稿优先模式能保住', () => {
    // 1px 黑线落在 4px 宽的格子里，只占 25%，主色簇是白色
    const img = makeImage(128, 128, (x) =>
      x % 32 === 0 ? [10, 10, 12, 255] : [252, 252, 252, 255],
    );

    const darkCells = (mode: 'smooth' | 'lines') => {
      const samples = sampleCells(img, 32, 32, mode);
      let dark = 0;
      for (let i = 0; i < 32 * 32; i++) {
        if (linearToSrgb(samples.rgb[i * 3]!) < 60) dark++;
      }
      return dark;
    };

    // 线稿模式用墨线规则整格压回深色，细线不断
    expect(darkCells('lines')).toBe(128);
    // smooth 取主色簇，细线被稀释成接近背景的浅色（这是它对照片的取舍）
    expect(darkCells('smooth')).toBe(0);
  });

  it('跨格边界的细描边被细化成 1 格宽，而不是胀成 2 格粗', () => {    // 40×40 格、每格 10px：8px 竖线恰好跨在两列中间（各占 4px）。
    // 不做细化时两列都会判定为墨线格，描边变成 2 格厚。
    const img = makeImage(400, 400, (x) =>
      x >= 6 && x < 14 ? [10, 10, 12, 255] : [250, 250, 250, 255],
    );
    const samples = sampleCells(img, 40, 40, 'lines');
    let dark = 0;
    let rowsWithLine = 0;
    for (let gy = 0; gy < 40; gy++) {
      let rowDark = 0;
      for (let gx = 0; gx < 40; gx++) {
        const idx = gy * 40 + gx;
        const r = linearToSrgb(samples.rgb[idx * 3]!);
        if (r < 70) {
          rowDark++;
          dark++;
        }
      }
      if (rowDark > 0) rowsWithLine++;
    }
    // 内部行都保留墨线（不断裂），且平均每行只有 1 格厚
    // （骨架细化会自然收掉粗线两端的 1 格）
    expect(rowsWithLine).toBeGreaterThanOrEqual(38);
    expect(dark).toBeLessThanOrEqual(48);
  });

  it('线稿模式不把成片深色区域（深棕头发类）压成中性灰', () => {
    // 左半：白底 + 横向黑线（应保黑）；右半：深棕大块 + 亮棕发丝（应保暖棕）
    const img = makeImage(128, 128, (x, y) => {
      if (x < 64) return y % 16 < 3 ? [10, 10, 12, 255] : [250, 250, 250, 255];
      const streak = (x * 7 + y * 13) % 23 < 4;
      return streak ? [150, 85, 40, 255] : [62, 40, 26, 255];
    });

    const samples = sampleCells(img, 32, 32, 'lines');
    const srgbAt = (idx: number): number[] => [
      linearToSrgb(samples.rgb[idx * 3]!),
      linearToSrgb(samples.rgb[idx * 3 + 1]!),
      linearToSrgb(samples.rgb[idx * 3 + 2]!),
    ];

    // 白底黑线格：输出应是被压回的近黑（且仍偏暖，不是中性灰白）
    const lineCell = srgbAt(8 * 32 + 4);
    expect(Math.max(...lineCell)).toBeLessThan(70);

    // 深棕区中心格：必须保持 r 明显大于 b 的暖棕色，不能被墨线均值中性化
    const hairCell = srgbAt(16 * 32 + 24);
    expect(hairCell[0]!).toBeGreaterThan(hairCell[2]! + 15);
  });

  it('auto 能把黑描边平涂插画路由到线稿优先', () => {
    const cartoon = makeImage(128, 128, (x, y) => {
      const outline =
        (x >= 24 && x < 28 && y >= 24 && y < 104) ||
        (x >= 100 && x < 104 && y >= 24 && y < 104) ||
        (y >= 24 && y < 28 && x >= 24 && x < 104) ||
        (y >= 100 && y < 104 && x >= 24 && x < 104);
      if (outline) return [10, 10, 12, 255];
      if (x > 28 && x < 100 && y > 28 && y < 100) return [220, 60, 60, 255];
      return [250 + (x % 4), 250 + (y % 4), 252 + ((x * y) % 3), 255];
    });
    expect(looksLikeLineArt(cartoon)).toBe(true);

    // 平滑渐变照片：没有成片墨线，不该误判
    const photo = makeImage(128, 128, (x, y) => [
      (x * 2) % 256,
      (y * 2) % 256,
      (x + y) % 256,
      255,
    ]);
    expect(looksLikeLineArt(photo)).toBe(false);

    // 成片深蓝不是轮廓墨线，避免误把常规双色像素画改走线稿采样。
    const darkColorBlock = makeImage(32, 32, (x) =>
      x < 16 ? [220, 30, 40, 255] : [30, 60, 120, 255],
    );
    expect(looksLikeLineArt(darkColorBlock)).toBe(false);
  });

  it('大暗部角色（深色头发/衣裤）仍能识别为线稿，且轮廓映射成黑豆', () => {
    // 模拟用户上传的 Q 版图：白底 + 平涂肤色 + 近一半面积的深棕头发，
    // 外轮廓是 4px 近黑描边。暗部占比很高，但不能因此放弃线稿采样。
    const img = makeImage(128, 128, (x, y) => {
      const inOuter = x >= 12 && x < 116 && y >= 12 && y < 116;
      if (!inOuter) return [252, 252, 252, 255];
      const outline = x < 16 || x >= 112 || y < 16 || y >= 112;
      if (outline) return [22, 16, 14, 255];
      // 大片深棕头发
      if (x >= 50 && y < 100) return [58, 40, 30, 255];
      return [250, 220, 200, 255];
    });

    expect(looksLikeLineArt(img)).toBe(true);

    const { pattern } = generate(img, MARD, {
      cols: 32,
      rows: 32,
      sampleMode: 'auto',
      denoise: { minRegionSize: 0, minColorCount: 0 },
    });
    let black = 0;
    for (let i = 0; i < pattern.grid.length; i++) {
      const v = pattern.grid[i]!;
      if (v === EMPTY_CELL) continue;
      if (pattern.palette[v - 1]!.lab[0] < 25) black++;
    }
    expect(black).toBeGreaterThan(20);
  });

  it('轮廓上覆盖率不足半格的边缘格被回填，不出现缺口', () => {
    // 圆形抠图主体，边缘一圈只有 20%~50% 覆盖：低于成格阈值，但必须补豆
    const img = makeImage(400, 400, (x, y) => {
      const d = Math.hypot(x - 200, y - 200);
      if (d < 150) return [220, 70, 60, 255];
      if (d < 152) return [235, 180, 170, 255];
      return [0, 0, 0, 0];
    });

    const { pattern, report } = generate(img, MARD, {
      cols: 40,
      rows: 40,
      sampleMode: 'dominant',
      denoise: { minRegionSize: 0, minColorCount: 0, maxMergeDeltaE: 0 },
      maxAdjacentDeltaE: 0,
      maxSimilarDeltaE: 0,
    });

    expect(report.filledCells).toBeGreaterThan(0);
    // 回填后有效格应覆盖圆形面积（半径 150px / 10px 每格，约 706 格）并略多出边缘一圈
    expect(report.effectiveCells).toBeGreaterThan(706);
    // 回填只发生在紧贴主体的格子上，远处的透明背景仍是空格
    const corner = pattern.grid[0]!;
    expect(corner).toBe(EMPTY_CELL);
  });

  it('相邻近似色的小区域并入大区域，大块近似色各自保留', () => {
    // 从 MARD 色卡里挑一对色差很小的颜色，模拟抗锯齿造成的色号跳变
    let a = MARD.colors[0]!;
    let b = MARD.colors[1]!;
    let best = Number.POSITIVE_INFINITY;
    for (let i = 0; i < MARD.colors.length; i++) {
      for (let j = i + 1; j < MARD.colors.length; j++) {
        const d = deltaE2000(MARD.colors[i]!.lab, MARD.colors[j]!.lab);
        if (d > 1 && d < best) {
          best = d;
          a = MARD.colors[i]!;
          b = MARD.colors[j]!;
        }
      }
    }
    expect(best).toBeLessThanOrEqual(10);

    const cols = 40;
    const rows = 20;
    const grid = new Uint16Array(cols * rows).fill(1);
    // 中间一块 2×2 的小色块（色号 2），与底色色差很小
    const island: [number, number][] = [
      [10, 10],
      [11, 10],
      [10, 11],
      [11, 11],
    ];
    for (const [x, y] of island) grid[y * cols + x] = 2;
    // 右半再放一块大面积色号 2：同为近似色，但面积大，应当保留
    for (let y = 0; y < rows; y++) {
      for (let x = 34; x < cols; x++) grid[y * cols + x] = 2;
    }

    const result = mergeAdjacentSimilarColors(grid, cols, rows, [a, b], 10);

    expect(result.mergedRegions).toBeGreaterThan(0);
    // 小岛被并入底色
    expect(grid[10 * cols + 10]).toBe(1);
    // 大面积近似色块不被吞掉
    expect(grid[5 * cols + 38]).toBe(2);
  });

  it('报告中的有效格、空白格、色号数与图纸数据一致', () => {    const img = makeImage(64, 64, (x, y) =>
      x < 16 && y < 16 ? [0, 0, 0, 0] : [x * 4, y * 4, 128, 255],
    );
    const { pattern, report } = generate(img, MARD, { cols: 20, rows: 20 });

    let effective = 0;
    for (let i = 0; i < pattern.grid.length; i++) {
      if (pattern.grid[i] !== EMPTY_CELL) effective++;
    }
    expect(report.effectiveCells).toBe(effective);
    expect(report.emptyCells).toBe(pattern.grid.length - effective);
    expect(report.effectiveCells + report.emptyCells).toBe(20 * 20);
    expect(report.colorCount).toBe(pattern.palette.length);

    // 每个有豆格子引用的色号必须存在（颜色编号与格子一一对应）
    for (let i = 0; i < pattern.grid.length; i++) {
      const v = pattern.grid[i]!;
      expect(v).toBeLessThanOrEqual(pattern.palette.length);
    }
  });

  it('主体贴着图片边缘时不会被误判成背景清掉', () => {
    // 渐变浅色背景 + 顶到画面底边的蓝色大色块：像素级去背景之后，
    // 底边剩下的唯一颜色就是这个色块，格子级再去背景会把它整块删掉。
    const img = makeImage(200, 200, (x, y) => {
      const t = (x + y) / 398;
      const bg = [
        Math.round(247 - 30 * t),
        Math.round(242 - 11 * t),
        Math.round(234 + 13 * t),
      ];
      const inShirt = y > 150 && x > 40 && x < 160;
      return inShirt ? [47, 111, 208, 255] : [bg[0]!, bg[1]!, bg[2]!, 255];
    });

    const { pattern, report } = generate(img, MARD, {
      cols: 40,
      rows: 40,
      removeBackground: true,
      denoise: { minRegionSize: 0, minColorCount: 0, maxMergeDeltaE: 0 },
      maxAdjacentDeltaE: 0,
      maxSimilarDeltaE: 0,
    });

    // 底边中部的衣服格必须保留成豆子
    const bottom = pattern.grid[39 * 40 + 20]!;
    expect(bottom).not.toBe(EMPTY_CELL);
    const [r, , b] = hexToRgb(pattern.palette[bottom - 1]!.hex);
    expect(b).toBeGreaterThan(r + 40); // 仍然是蓝色，没有被换成背景色
    expect(report.backgroundCleared).toBeGreaterThan(0);
  });

  it('渐变背景能被完整清成空格', () => {
    const img = makeImage(200, 200, (x, y) => {
      const t = (x + y) / 398;
      const bg = [
        Math.round(247 - 30 * t),
        Math.round(242 - 11 * t),
        Math.round(234 + 13 * t),
      ];
      const inSquare = x > 70 && x < 130 && y > 70 && y < 130;
      return inSquare ? [200, 40, 50, 255] : [bg[0]!, bg[1]!, bg[2]!, 255];
    });

    const { pattern } = generate(img, MARD, {
      cols: 20,
      rows: 20,
      removeBackground: true,
      denoise: { minRegionSize: 0, minColorCount: 0, maxMergeDeltaE: 0 },
      maxAdjacentDeltaE: 0,
      maxSimilarDeltaE: 0,
    });

    // 四角是渐变背景的两个极端色，都必须被清掉
    expect(pattern.grid[0]).toBe(EMPTY_CELL);
    expect(pattern.grid[19]).toBe(EMPTY_CELL);
    expect(pattern.grid[19 * 20]).toBe(EMPTY_CELL);
    expect(pattern.grid[19 * 20 + 19]).toBe(EMPTY_CELL);
    // 中央红块保留
    expect(pattern.grid[10 * 20 + 10]).not.toBe(EMPTY_CELL);
  });

  it('高对比混合格不会插值出原图没有的灰边', () => {
    // 每格 8×8 像素：43.75% 深色 + 37.5% 白色 + 18.75% 中灰（模拟眼睛与高光交界）
    const img = makeImage(128, 128, (x, y) => {
      const lx = x % 8;
      const ly = y % 8;
      if (lx < 4 && ly < 7) return [24, 20, 22, 255];
      if (lx >= 4 && ly < 6) return [250, 250, 250, 255];
      return [128, 128, 128, 255];
    });

    const samples = sampleCells(img, 16, 16, 'smooth');
    let dark = 0;
    for (let i = 0; i < 16 * 16; i++) {
      if (linearToSrgb(samples.rgb[i * 3]!) < 70) dark++;
    }
    // 主色簇仅 43.75%，仍应落到深色，而不是灰
    expect(dark).toBe(16 * 16);
  });

  it('浅色区域里的小块腮红不会被当作近似色并掉', () => {
    // 从色卡里找一对「色差很小但彩度差明显」的颜色：低彩度打底、高彩度做点缀
    let dull = MARD.colors[0]!;
    let vivid = MARD.colors[1]!;
    let bestGain = 0;
    for (const a of MARD.colors) {
      for (const b of MARD.colors) {
        if (deltaE2000(a.lab, b.lab) > 12) continue;
        const gain =
          Math.hypot(b.lab[1], b.lab[2]) - Math.hypot(a.lab[1], a.lab[2]);
        if (gain > bestGain) {
          bestGain = gain;
          dull = a;
          vivid = b;
        }
      }
    }
    expect(bestGain).toBeGreaterThanOrEqual(10);

    const cols = 40;
    const rows = 40;
    const grid = new Uint16Array(cols * rows).fill(1);
    for (let y = 18; y < 20; y++) {
      for (let x = 18; x < 20; x++) grid[y * cols + x] = 2;
    }

    mergeAdjacentSimilarColors(grid, cols, rows, [dull, vivid], 12);

    // 腮红作为点缀色被保护，2×2 全部保留
    expect(grid[18 * cols + 18]).toBe(2);
    expect(grid[19 * cols + 19]).toBe(2);
  });

  it('能识别眼睛、眉毛、嘴巴所在的关键区域', () => {
    const img = makeImage(240, 240, (x, y) => {
      const eye = (cx: number) => Math.hypot(x - cx, y - 120) < 8;
      if (eye(90) || eye(150)) return [26, 20, 22, 255];
      if ((y > 90 && y < 98 && Math.abs(x - 90) < 22) ||
          (y > 90 && y < 98 && Math.abs(x - 150) < 22)) return [40, 30, 26, 255];
      if (y > 175 && y < 182 && Math.abs(x - 120) < 26) return [150, 60, 60, 255];
      return [246, 214, 190, 255];
    });

    const masks = detectDetails(img, 40, 40);
    const flagged = (cx: number, cy: number) => masks.critical[cy * 40 + cx];

    // 眼睛、眉毛、嘴巴的格子必须进入关键区域
    expect(flagged(15, 20)).toBe(1);
    expect(flagged(25, 20)).toBe(1);
    expect(flagged(15, 15)).toBe(1);
    expect(flagged(20, 30)).toBe(1);
    // 脸颊等平坦区域不应被误标
    expect(flagged(3, 3)).toBe(0);
    expect(masks.dark[20 * 40 + 15]).toBe(1);
  });

  it('大色块的边缘不算小特征，孤立的深色点算', () => {
    // 左半深色、右半浅色：分界线是「大面积暗块的轮廓」，不是五官
    const img = makeImage(160, 160, (x, y) => {
      if (x < 80) return [30, 26, 28, 255];
      // 右侧浅色区域里放一颗 8×8 的深色点（正好一格）
      const dot = x >= 120 && x < 128 && y >= 72 && y < 80;
      return dot ? [24, 20, 22, 255] : [246, 214, 190, 255];
    });

    const masks = detectDetails(img, 16, 16);
    // 分界两侧的格子周围一半暗一半亮，不满足「四周大多更亮」
    expect(masks.dark[8 * 16 + 8]).toBe(0);
    expect(masks.critical[8 * 16 + 8]).toBe(0);
    // 浅色区里的单格深色点必须是特征（眼睛、鼻尖就是这种形态）
    expect(masks.dark[7 * 16 + 12]).toBe(1);
    expect(masks.critical[7 * 16 + 12]).toBe(1);
  });

  it('关键区域的深色小特征不会被主色吞掉', () => {
    // 16×16 格（每格 8×8 像素），只有一格是「61% 肤色 + 39% 深色」——
    // 相当于眼睛/眉笔只压到一格的角上
    const img = makeImage(128, 128, (x, y) => {
      const inCell = x >= 64 && x < 72 && y >= 64 && y < 72;
      const lx = x - 64;
      const ly = y - 64;
      const dark = inCell && lx < 5 && ly < 5;
      return dark ? [26, 20, 22, 255] : [246, 214, 190, 255];
    });

    const darkCells = (masks?: ReturnType<typeof detectDetails>) => {
      const samples = sampleCells(img, 16, 16, 'smooth', masks);
      let dark = 0;
      for (let i = 0; i < 16 * 16; i++) {
        if (linearToSrgb(samples.rgb[i * 3]!) < 90) dark++;
      }
      return dark;
    };

    // 没有关键区域权重时，主色（肤色）胜出，深色特征被吞掉
    expect(darkCells()).toBe(0);
    // 有关键区域权重时，深色特征整格保留
    expect(darkCells(detectDetails(img, 16, 16))).toBe(1);
  });

  it('纹理区域的明暗层次不会被全局近似色合并压平', () => {
    let a = MARD.colors[0]!;
    let b = MARD.colors[1]!;
    let best = Number.POSITIVE_INFINITY;
    for (let i = 0; i < MARD.colors.length; i++) {
      for (let j = i + 1; j < MARD.colors.length; j++) {
        const d = deltaE2000(MARD.colors[i]!.lab, MARD.colors[j]!.lab);
        if (d > 1 && d < best) {
          best = d;
          a = MARD.colors[i]!;
          b = MARD.colors[j]!;
        }
      }
    }
    expect(best).toBeLessThanOrEqual(6);

    const makeGrid = () => {
      const grid = new Uint16Array(20 * 20).fill(1);
      for (let y = 8; y < 12; y++) for (let x = 8; x < 12; x++) grid[y * 20 + x] = 2;
      return grid;
    };

    const plain = makeGrid();
    expect(mergeSimilarColors(plain, [a, b], 6).mergedColors).toBe(1);

    const protectedColors = new Uint8Array(3);
    protectedColors[2] = 1;
    const kept = makeGrid();
    expect(mergeSimilarColors(kept, [a, b], 6, protectedColors).mergedColors).toBe(0);
    expect(kept[8 * 20 + 8]).toBe(2);
  });

  it('空间连续性整理只收敛近似色，不吞掉真正不同的颜色', () => {
    // 找一对近似色和一对高对比色
    const near: [PaletteColor, PaletteColor] = [MARD.colors[0]!, MARD.colors[1]!];
    let nearBest = Number.POSITIVE_INFINITY;
    for (let i = 0; i < MARD.colors.length; i++) {
      for (let j = i + 1; j < MARD.colors.length; j++) {
        const d = deltaE2000(MARD.colors[i]!.lab, MARD.colors[j]!.lab);
        if (d > 1 && d < nearBest) {
          nearBest = d;
          near[0] = MARD.colors[i]!;
          near[1] = MARD.colors[j]!;
        }
      }
    }
    const dark = MARD.colors.reduce((acc, c) => (c.lab[0] < acc.lab[0] ? c : acc), MARD.colors[0]!);
    expect(nearBest).toBeLessThanOrEqual(8);
    expect(deltaE2000(near[0].lab, dark.lab)).toBeGreaterThan(25);

    const cols = 20;
    const rows = 20;
    const grid = new Uint16Array(cols * rows).fill(1);
    grid[5 * cols + 5] = 2; // 近似色孤格：应收敛
    grid[15 * cols + 15] = 3; // 高对比孤格：必须保留

    const masks = detectDetails(makeImage(cols, rows, () => [40, 40, 40, 255]), cols, rows);
    const result = refillIsolatedCells(grid, cols, rows, [near[0], near[1], dark], masks, {
      maxDeltaE: 10,
    });

    expect(result.replacedCells).toBeGreaterThan(0);
    expect(grid[5 * cols + 5]).toBe(1);
    expect(grid[15 * cols + 15]).toBe(3);
  });

  it('排布检查能发现缺格与非法色号', () => {
    const paletteColors = [MARD.colors[0]!, MARD.colors[1]!];
    const okPattern = {
      version: 1 as const,
      specId: 'test',
      size: { cols: 4, rows: 4 },
      grid: Uint16Array.from([1, 1, 0, 0, 1, 1, 0, 0, 0, 0, 2, 2, 0, 0, 2, 2]),
      palette: paletteColors,
    };
    const ok = validateLayout(okPattern);
    expect(ok.ok).toBe(true);
    expect(ok.filled).toBe(8);
    expect(ok.transparent).toBe(8);
    expect(ok.error).toBe(0);

    // 色号越界 = 异常格，必须报错而不是静默导出
    const bad = {
      ...okPattern,
      grid: Uint16Array.from([1, 1, 0, 0, 1, 9, 0, 0, 0, 0, 2, 2, 0, 0, 2, 2]),
    };
    const badCheck = validateLayout(bad);
    expect(badCheck.ok).toBe(false);
    expect(badCheck.error).toBe(1);

    // 格子数量与规格不一致也要报错
    const short = { ...okPattern, grid: Uint16Array.from([1, 1, 0]) };
    expect(validateLayout(short).ok).toBe(false);
  });

  it('主体内部被包住的透明小洞会被补上，贴边背景保持空白', () => {
    // 40×40：中央 20×20 红块，内部挖 2×2 透明小洞，四周是透明背景
    const img = makeImage(40, 40, (x, y) => {
      const inside = x >= 10 && x < 30 && y >= 10 && y < 30;
      const hole = x >= 18 && x < 20 && y >= 18 && y < 20;
      if (hole) return [0, 0, 0, 0];
      return inside ? [200, 30, 40, 255] : [0, 0, 0, 0];
    });

    const result = generate(img, MARD, { cols: 20, rows: 20, maxColors: 0 });
    expect(result.report.filledHoleCells).toBeGreaterThan(0);

    // 洞所在的格子已经有豆，且四个角（背景）仍是空白
    const center = 10 * 20 + 10;
    expect(result.pattern.grid[center]).not.toBe(EMPTY_CELL);
    expect(result.pattern.grid[0]).toBe(EMPTY_CELL);
  });
});
