import { describe, expect, it } from 'vitest';
import type { PaletteColor } from '@aipindou/registry';
import { EMPTY_CELL } from './match.js';
import { unifyPattern, smoothContour } from './unify.js';

/** 构造用于测试的色板：只关心 lab 与 code */
function color(code: string, lab: [number, number, number]): PaletteColor {
  return { code, name: code, hex: '#000000', lab, confidence: 'high', sources: [] };
}

const COLORS = [
  color('W', [95, 0, 0]), // 白
  color('G', [60, -30, 20]), // 绿
  color('R', [45, 60, 40]), // 红
  color('B', [30, 20, -50]), // 蓝
];

function gridOf(cols: number, rows: number, fill: number): Uint16Array {
  return new Uint16Array(cols * rows).fill(fill);
}

describe('smoothContour 轮廓磨光', () => {
  it('去掉探出去的单格凸起，补齐轮廓上的单格凹口', () => {
    // 5×5 主体（1 行到 3 行、1 列到 3 列），右侧多一颗凸起，中心缺一格凹口
    const grid = gridOf(5, 5, EMPTY_CELL);
    for (let y = 1; y <= 3; y++) {
      for (let x = 1; x <= 3; x++) grid[y * 5 + x] = 1;
    }
    grid[2 * 5 + 4] = 2; // 探出去的单格
    grid[2 * 5 + 2] = EMPTY_CELL; // 三面被豆围住的凹口

    const result = smoothContour(grid, 5, 5);

    expect(grid[2 * 5 + 4]).toBe(EMPTY_CELL);
    expect(grid[2 * 5 + 2]).toBe(1);
    expect(result.removed).toBe(1);
    expect(result.filled).toBe(1);
    // 主体其余格子不受影响
    expect(grid[1 * 5 + 1]).toBe(1);
    expect(grid[3 * 5 + 3]).toBe(1);
  });

  it('深色描边上的单格凸起同样会被磨掉', () => {
    // 描边色（2）探出去的单格不能因为「属于细线结构」就保留，
    // 否则黑边上永远会有颗粒感
    const grid = gridOf(5, 5, EMPTY_CELL);
    for (let y = 1; y <= 3; y++) {
      for (let x = 1; x <= 3; x++) grid[y * 5 + x] = 1;
    }
    grid[3 * 5 + 3] = 1;
    grid[2 * 5 + 4] = 3;

    smoothContour(grid, 5, 5);

    expect(grid[2 * 5 + 4]).toBe(EMPTY_CELL);
  });

  it('细线只是被削掉线头，不会被整条吃掉', () => {
    const grid = gridOf(7, 7, EMPTY_CELL);
    // 一条 5 格长的竖线
    for (let y = 1; y <= 5; y++) grid[y * 7 + 3] = 1;
    smoothContour(grid, 7, 7);
    let beads = 0;
    for (let y = 0; y < 7; y++) if (grid[y * 7 + 3] !== EMPTY_CELL) beads++;
    expect(beads).toBeGreaterThanOrEqual(2);
  });
});

describe('unifyPattern 补洞', () => {  it('补上被单一颜色围住的单格空白', () => {
    const grid = gridOf(5, 5, 1);
    grid[12] = EMPTY_CELL;
    const result = unifyPattern(grid, 5, 5, COLORS, { speckleMaxSize: 0 });
    expect(result.filledHoleCells).toBe(1);
    expect(grid[12]).toBe(1);
  });

  it('与边界连通的空白是背景，不补', () => {
    const grid = gridOf(5, 5, 1);
    grid[0] = EMPTY_CELL;
    const result = unifyPattern(grid, 5, 5, COLORS, { speckleMaxSize: 0 });
    expect(result.filledHoleCells).toBe(0);
    expect(grid[0]).toBe(EMPTY_CELL);
  });

  it('面积超过上限的镂空保留', () => {
    const grid = gridOf(9, 9, 1);
    // 4×4 的洞，面积 16 > 默认上限 12
    for (let y = 2; y <= 5; y++) for (let x = 2; x <= 5; x++) grid[y * 9 + x] = EMPTY_CELL;
    const result = unifyPattern(grid, 9, 9, COLORS, { speckleMaxSize: 0 });
    expect(result.filledHoleCells).toBe(0);
    expect(result.keptHoles).toBe(1);
    expect(grid[3 * 9 + 3]).toBe(EMPTY_CELL);
  });

  it('被多种颜色围住的夹缝不补', () => {
    const grid = gridOf(5, 5, 1);
    // 中间一竖列空白，左侧全白、右侧全红：包围色不统一
    for (let y = 0; y < 5; y++) grid[y * 5 + 2] = EMPTY_CELL;
    for (let y = 0; y < 5; y++) for (let x = 3; x < 5; x++) grid[y * 5 + x] = 3;
    // 上下两端与边界连通，这里改成封闭：把首尾行填上
    for (const x of [2]) {
      grid[0 * 5 + x] = 1;
      grid[4 * 5 + x] = 1;
    }
    const result = unifyPattern(grid, 5, 5, COLORS, { speckleMaxSize: 0 });
    expect(result.filledHoleCells).toBe(0);
    expect(result.keptHoles).toBe(1);
  });
});

describe('unifyPattern 近似色磨平', () => {
  const PINK1 = color('P1', [72, 24, 6]);
  const PINK2 = color('P2', [73, 23, 7]); // 与 P1 几乎同色

  it('大色块里零星几乎同色的格子被磨平', () => {
    const palette = [PINK1, PINK2, COLORS[3]!];
    const grid = gridOf(7, 7, 1);
    grid[1 * 7 + 1] = 2;
    grid[3 * 7 + 5] = 2;
    const result = unifyPattern(grid, 7, 7, palette, {
      holeMaxSize: 0,
      speckleMaxSize: 0,
    });
    expect(result.smoothedShadeCells).toBe(2);
    expect(Array.from(grid).every((v) => v === 1)).toBe(true);
  });

  it('色差较大的细线不会被磨掉', () => {
    const palette = [PINK1, PINK2, COLORS[3]!];
    const grid = gridOf(7, 7, 1);
    // 一条蓝线穿过画面：与粉色差异极大，属于真实轮廓
    for (let y = 0; y < 7; y++) grid[y * 7 + 3] = 3;
    const result = unifyPattern(grid, 7, 7, palette, {
      holeMaxSize: 0,
      speckleMaxSize: 0,
    });
    expect(result.smoothedShadeCells).toBe(0);
    expect(grid[3 * 7 + 3]).toBe(3);
  });

  it('色差门槛可关闭', () => {
    const palette = [PINK1, PINK2, COLORS[3]!];
    const grid = gridOf(7, 7, 1);
    grid[3 * 7 + 5] = 2;
    const result = unifyPattern(grid, 7, 7, palette, {
      holeMaxSize: 0,
      speckleMaxSize: 0,
      shadeMaxDeltaE: 0,
    });
    expect(result.smoothedShadeCells).toBe(0);
    expect(grid[3 * 7 + 5]).toBe(2);
  });
});

describe('unifyPattern 杂色吸附', () => {
  it('纯色区域里的单格异色被吸附，即使色差较大', () => {
    const grid = gridOf(7, 7, 2); // 绿
    grid[3 * 7 + 3] = 1; // 白，与绿差异明显
    const result = unifyPattern(grid, 7, 7, COLORS, { holeMaxSize: 0 });
    expect(result.absorbedSpeckleCells).toBe(1);
    expect(grid[3 * 7 + 3]).toBe(2);
  });

  it('关键区域（五官等）的孤立格保留', () => {
    const grid = gridOf(7, 7, 2);
    grid[3 * 7 + 3] = 1;
    const protectedCells = new Uint8Array(49);
    protectedCells[3 * 7 + 3] = 1;
    const result = unifyPattern(grid, 7, 7, COLORS, { holeMaxSize: 0 }, protectedCells);
    expect(result.absorbedSpeckleCells).toBe(0);
    expect(grid[3 * 7 + 3]).toBe(1);
  });

  it('四周颜色对半开时按邻色吸收（边界上的单颗孤豆）', () => {
    const grid = gridOf(7, 7, 2);
    // 白绿两大块的分界线上放一颗蓝：四周两白两绿，主导色占比 0.5。
    // 这种格子就是用户口中的「零散豆」——边界上多出来的一颗，
    // 扫尾阶段按邻色吸收掉，边界只挪动一格。
    for (let y = 0; y < 7; y++) {
      for (let x = 0; x < 3; x++) grid[y * 7 + x] = 1;
    }
    grid[3 * 7 + 3] = 3;
    const result = unifyPattern(grid, 7, 7, COLORS, { holeMaxSize: 0 });
    expect(result.absorbedSpeckleCells).toBe(1);
    expect([1, 2]).toContain(grid[3 * 7 + 3]);
  });

  it('四周三种颜色均分（无主导色）时不动', () => {
    // 关闭扫尾（speckleMaxSize: 0）时只走「四周高度统一」的严格吸附：
    // 邻色 1/3 均分不满足 0.75 的主导占比，原色保留
    const grid = gridOf(5, 5, 2);
    grid[2 * 5 + 2] = 4; // 中心蓝
    grid[2 * 5 + 1] = 1; // 左白
    grid[1 * 5 + 2] = 2; // 上绿
    grid[2 * 5 + 3] = 3; // 右红
    grid[3 * 5 + 2] = EMPTY_CELL; // 下为空
    unifyPattern(grid, 5, 5, COLORS, { holeMaxSize: 0, speckleMaxSize: 0 });
    expect(grid[2 * 5 + 2]).toBe(4);
  });

  it('青黄之间已连成块的异色不被当作噪点', () => {
    const grid = gridOf(7, 7, 2);
    // 2×2 的蓝块，四周全是绿：构成 4 格连通域，超过单格噪点上限
    grid[3 * 7 + 3] = 3;
    grid[3 * 7 + 4] = 3;
    grid[4 * 7 + 3] = 3;
    grid[4 * 7 + 4] = 3;
    const result = unifyPattern(grid, 7, 7, COLORS, { holeMaxSize: 0, speckleMaxSize: 2 });
    expect(result.absorbedSpeckleCells).toBe(0);
    expect(grid[3 * 7 + 3]).toBe(3);
  });
});

describe('unifyPattern 描边破口修补', () => {
  const DARK = color('K', [12, 0, 0]);
  const CREAM = color('C', [88, 8, 10]);
  const PALETTE = [DARK, CREAM];

  it('被深色描边三面夹住、紧挨背景的浅色格并回描边色', () => {
    const grid = gridOf(7, 7, EMPTY_CELL);
    // 一条深色描边横带，中间戳进一颗浅色豆；它上面就是背景
    for (let c = 1; c <= 5; c++) grid[2 * 7 + c] = 1;
    for (let c = 1; c <= 5; c++) grid[3 * 7 + c] = 1;
    grid[2 * 7 + 3] = 2;

    const result = unifyPattern(grid, 7, 7, PALETTE, {
      holeMaxSize: 0,
      speckleMaxSize: 0,
      shadeMaxDeltaE: 0,
    });

    expect(result.repairedOutlineCells).toBe(1);
    expect(grid[2 * 7 + 3]).toBe(1);
  });

  it('主体内部的浅色高光离背景远，不会被误伤', () => {
    const grid = gridOf(11, 11, 1);
    // 中央的浅色高光，四周全是深色，但离背景 5 格远
    grid[5 * 11 + 5] = 2;
    for (let c = 0; c <= 10; c++) {
      grid[0 * 11 + c] = EMPTY_CELL;
      grid[10 * 11 + c] = EMPTY_CELL;
    }

    const result = unifyPattern(grid, 11, 11, PALETTE, {
      holeMaxSize: 0,
      speckleMaxSize: 0,
      shadeMaxDeltaE: 0,
    });

    expect(result.repairedOutlineCells).toBe(0);
    expect(grid[5 * 11 + 5]).toBe(2);
  });

  it('关闭 radius 后不做修补', () => {
    const grid = gridOf(7, 7, EMPTY_CELL);
    for (let c = 1; c <= 5; c++) grid[2 * 7 + c] = 1;
    for (let c = 1; c <= 5; c++) grid[3 * 7 + c] = 1;
    grid[2 * 7 + 3] = 2;

    const result = unifyPattern(grid, 7, 7, PALETTE, {
      holeMaxSize: 0,
      speckleMaxSize: 0,
      shadeMaxDeltaE: 0,
      outlineGapRadius: 0,
    });

    expect(result.repairedOutlineCells).toBe(0);
    expect(grid[2 * 7 + 3]).toBe(2);
  });
});
