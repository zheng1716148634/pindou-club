import { describe, expect, it } from 'vitest';
import type { PaletteColor } from '@aipindou/registry';
import { enforceMinUsage, mergeScatteredColors } from './denoise.js';

function color(code: string, lab: [number, number, number]): PaletteColor {
  return { code, name: code, hex: '#000000', lab, confidence: 'high', sources: [] };
}

const PALETTE = [
  color('A', [70, 20, 10]),
  color('B', [72, 21, 12]), // 与 A 几乎同色
  color('C', [12, 0, 0]), // 近黑，与 A 差异巨大
];

describe('enforceMinUsage', () => {
  it('把用量不足的色号并入最接近的常用色', () => {
    const grid = new Uint16Array(10 * 10).fill(1);
    grid[0] = 2;
    grid[1] = 2;
    const result = enforceMinUsage(grid, PALETTE, 5);
    expect(result.mergedColors).toBe(1);
    expect(result.maxDeltaE).toBeLessThan(10);
    expect(Array.from(grid).every((v) => v === 1)).toBe(true);
  });

  it('色差过大时保留，不做跨界合并', () => {
    const grid = new Uint16Array(10 * 10).fill(1);
    // 6 颗，超过绝对下限但低于门槛：与最近的常用色差明显超上限，应保留
    for (const i of [0, 1, 2, 10, 11, 12]) grid[i] = 3;
    const result = enforceMinUsage(grid, PALETTE, 10, 20);
    expect(result.mergedColors).toBe(0);
    expect(grid[0]).toBe(3);
  });

  it('1–4 颗的色号无论色差多大都并掉', () => {
    const grid = new Uint16Array(10 * 10).fill(1);
    // 只有一颗的近黑色号，与主色差极大，也必须并掉——一颗豆既看不出作用，
    // 又要为此单独换色，是「拼起来很烦」的直接来源
    grid[0] = 3;
    const result = enforceMinUsage(grid, PALETTE, 0, 60);
    expect(result.mergedColors).toBe(1);
    expect(grid[0]).toBe(1);
  });

  it('门槛为 0 时仍清掉 1–4 颗的色号，其余不动', () => {
    const grid = new Uint16Array(10 * 10).fill(1);
    grid[0] = 3; // 1 颗：清掉
    for (const i of [20, 21, 22, 30, 31, 32]) grid[i] = 2; // 累计 6 颗：保留
    const result = enforceMinUsage(grid, PALETTE, 0);
    expect(result.mergedColors).toBe(1);
    expect(grid[0]).toBe(1);
    expect(grid[20]).toBe(2);
  });
});

describe('mergeScatteredColors', () => {
  it('从未成块的色号被并入邻色', () => {
    const grid = new Uint16Array(10 * 10).fill(1);
    // 色号 2 只在若干处零星出现（单格/双格），从没形成过色块
    for (const i of [3, 17, 42, 55, 78]) grid[i] = 2;
    const result = mergeScatteredColors(grid, 10, 10, PALETTE);
    expect(result.mergedColors).toBe(1);
    expect(Array.from(grid).every((v) => v === 1)).toBe(true);
  });

  it('已经成为色块的色号保留', () => {
    const grid = new Uint16Array(10 * 10).fill(1);
    // 4×4 的色块远超「零散小块」上限
    for (let y = 3; y < 7; y++) for (let x = 3; x < 7; x++) grid[y * 10 + x] = 2;
    const result = mergeScatteredColors(grid, 10, 10, PALETTE);
    expect(result.mergedColors).toBe(0);
    expect(grid[3 * 10 + 3]).toBe(2);
  });

  it('高彩度点缀即使面积很小也保留', () => {
    const accent = [color('A', [70, 0, 0]), color('D', [70, 60, 50])];
    const grid = new Uint16Array(10 * 10).fill(1);
    grid[5] = 2;
    const result = mergeScatteredColors(grid, 10, 10, accent);
    expect(result.mergedColors).toBe(0);
    expect(grid[5]).toBe(2);
  });
});
