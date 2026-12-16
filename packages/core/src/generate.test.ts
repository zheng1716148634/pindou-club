import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import type { Palette } from '@aipindou/registry';
import { generate } from './generate.js';
import { EMPTY_CELL } from './pipeline/match.js';
import { looksLikeLineArt, sampleCells } from './pipeline/sample.js';
import { linearToSrgb } from './color/convert.js';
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

  it('碎色治理会并掉零星色号，但保留无可替代的高光', () => {
    // 深色背景 + 中央两格纯白高光：白色用量极少却不可替代
    const img = makeImage(40, 40, (x, y) => {
      const inHighlight = y >= 18 && y < 20 && x >= 18 && x < 20;
      return inHighlight ? [255, 255, 255, 255] : [20, 20, 30, 255];
    });

    const { pattern, report } = generate(img, MARD, {
      cols: 20,
      rows: 20,
      sampleMode: 'dominant',
      denoise: { minRegionSize: 0, minColorCount: 4, maxMergeDeltaE: 12 },
    });

    // 高光只占 1 格，低于碎色阈值，但与深色底色差远超容差，必须保留
    expect(report.keptRareColors.length).toBeGreaterThan(0);
    expect(pattern.palette.length).toBeGreaterThanOrEqual(2);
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
    // smooth 把黑线平均成灰，近黑格数显著更少——这正是修复的 bug
    expect(blackCells('smooth')).toBeLessThan(blackCells('lines') / 2);
  });

  it('跨格边界的细描边被细化成 1 格宽，而不是胀成 2 格粗', () => {
    // 40×40 格、每格 10px：8px 竖线恰好跨在两列中间（各占 4px）。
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
});
