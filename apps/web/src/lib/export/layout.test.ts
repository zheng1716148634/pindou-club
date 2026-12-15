import { describe, expect, it } from 'vitest';
import {
  axisGutterPx,
  axisLabelStep,
  codeFontPx,
  pickExportCellPx,
  shouldDrawCellCodes,
  shouldLabelAxis,
  legendEntryLabel,
  WATERMARK_ALPHA,
} from './layout.js';

describe('pickExportCellPx', () => {
  it('带色号时 29 格用大格，保证 F16 这类三字符能读', () => {
    expect(pickExportCellPx(29, true)).toBeGreaterThanOrEqual(26);
  });

  it('带色号时 116 格也不掉到可读线以下', () => {
    expect(pickExportCellPx(116, true)).toBeGreaterThanOrEqual(16);
  });

  it('不带色号时可以更密，省画布', () => {
    expect(pickExportCellPx(116, false)).toBeLessThan(pickExportCellPx(116, true));
  });
});

describe('shouldDrawCellCodes', () => {
  it('只要模式要求色号，就不因格宽关掉（格宽由 pickExportCellPx 保证）', () => {
    expect(shouldDrawCellCodes(true, 10)).toBe(true);
    expect(shouldDrawCellCodes(true, 28)).toBe(true);
    expect(shouldDrawCellCodes(false, 28)).toBe(false);
  });
});

describe('codeFontPx', () => {
  it('三字符色号约占格子一半，明显大于旧的 7px', () => {
    expect(codeFontPx(28, 3)).toBeGreaterThanOrEqual(14);
    expect(codeFontPx(18, 3)).toBeGreaterThanOrEqual(9);
  });

  it('四字符色号略缩小以免溢出', () => {
    expect(codeFontPx(28, 4)).toBeLessThan(codeFontPx(28, 3));
  });
});

describe('axisLabelStep', () => {
  it('格够大时每格都标号，对齐市面图纸的数格习惯', () => {
    expect(axisLabelStep(28)).toBe(1);
  });

  it('格子变密时改为逢 5 / 逢 10，避免数字叠字', () => {
    expect(axisLabelStep(16)).toBe(5);
    expect(axisLabelStep(12)).toBe(10);
  });
});

describe('axisGutterPx', () => {
  it('给三位数行号留出边距', () => {
    expect(axisGutterPx(16, 116)).toBeGreaterThanOrEqual(20);
  });
});

describe('shouldLabelAxis', () => {
  it('始终标出首尾，避免对格时找不到边界', () => {
    expect(shouldLabelAxis(1, 29, 5)).toBe(true);
    expect(shouldLabelAxis(29, 29, 5)).toBe(true);
    expect(shouldLabelAxis(5, 29, 5)).toBe(true);
    expect(shouldLabelAxis(3, 29, 5)).toBe(false);
  });
});

describe('legendEntryLabel', () => {
  it('色号后紧跟颗数括号，与市面图纸 H7(332) 同一口径', () => {
    expect(legendEntryLabel('H7', 332, 1)).toBe('H7 (332)  · 1袋');
  });
});

describe('watermark', () => {
  it('浅到不挡色号，但截图时仍能辨认', () => {
    expect(WATERMARK_ALPHA).toBeGreaterThanOrEqual(0.1);
    expect(WATERMARK_ALPHA).toBeLessThanOrEqual(0.16);
  });
});
