import { hexToRgb, type Bom } from '@aipindou/core';
import type { PaletteColor } from '@aipindou/registry';
import {
  CODE_GOLD_DARK,
  GRID_HALF_STEP,
  GRID_MAJOR_STEP,
  GRID_PINK_HALF,
  GRID_PINK_MAJOR,
  GRID_THIN_COLOR,
  codeTextColor,
} from '../patternStyle.js';
import { downloadBlob, stampFilename } from './download.js';
import {
  axisGutterPx,
  axisLabelStep,
  codeFontPx,
  pickExportCellPx,
  shouldDrawCellCodes,
  shouldLabelAxis,
  legendEntryLabel,
  BRAND_TEXT,
} from './layout.js';

export type PngMode = 'color' | 'codes' | 'both';

export interface PngExportInput {
  grid: Uint16Array;
  cols: number;
  rows: number;
  colors: PaletteColor[];
  bom: Bom;
  mode?: PngMode;
  /** 每格像素边长 */
  cellPx?: number;
  title?: string;
  sizeLabel: string;
  paletteVersion: string;
  beadSizeLabel: string;
  /** 物理豆径 mm，用于 1cm 校准条 */
  beadWidthMm?: number;
  mirrored?: boolean;
  /** 与画布一致：仅给实际占用的格子画纯黑描边 */
  showOutline?: boolean;
  /** 渲染分辨率倍数，默认 2 倍（文字与线条更锐利） */
  pixelRatio?: number;
  basename?: string;
}

const EMPTY = 0;
const DISCLAIMER = '屏幕色与实物豆有色差，下单请以商家色卡为准。仅供个人制作。';

/** 导出默认按逻辑尺寸的 2 倍像素渲染，放大后线条与文字依然锐利 */
export const EXPORT_PIXEL_RATIO = 2;
/** 画布面积上限，兼容 iOS Safari 的画布尺寸限制（4096×4096≈16.7M 像素） */
const MAX_CANVAS_AREA = 16_777_216;

function resolvePixelRatio(logicalW: number, logicalH: number, requested: number): number {
  let ratio = Math.max(1, requested);
  while (ratio > 1 && logicalW * logicalH * ratio * ratio > MAX_CANVAS_AREA) {
    ratio -= 1;
  }
  return ratio;
}

/** 把图纸渲染成离屏画布（含页眉、图例、免责） */
export function renderPatternCanvas(input: PngExportInput): HTMLCanvasElement {
  const {
    grid,
    cols,
    rows,
    colors,
    bom,
    mode = 'both',
    sizeLabel,
    paletteVersion,
    beadSizeLabel,
    mirrored = false,
    showOutline = false,
    beadWidthMm = 2.6,
  } = input;

  const showFill = mode === 'color' || mode === 'both';
  const showCodes = mode === 'codes' || mode === 'both';
  const cellPx =
    input.cellPx ?? pickExportCellPx(Math.max(cols, rows), showCodes);
  const drawCodes = shouldDrawCellCodes(showCodes, cellPx);

  const legendCols = 4;
  const legendRowH = 36;
  const legendRows = Math.ceil(bom.entries.length / legendCols);
  const headerH = 96;
  const footerH = 36;
  const legendH = 36 + legendRows * legendRowH + 16;
  const pad = 28;
  const gridW = cols * cellPx;
  const gridH = rows * cellPx;
  const axisGutter = axisGutterPx(cellPx, Math.max(cols, rows));
  const axisStep = axisLabelStep(cellPx);

  const logicalW = pad * 2 + axisGutter * 2 + Math.max(gridW, legendCols * 220);
  const logicalH =
    pad + headerH + axisGutter * 2 + gridH + 24 + legendH + footerH + pad;
  const ratio = resolvePixelRatio(logicalW, logicalH, input.pixelRatio ?? EXPORT_PIXEL_RATIO);

  const canvas = document.createElement('canvas');
  canvas.width = Math.round(logicalW * ratio);
  canvas.height = Math.round(logicalH * ratio);
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('无法创建导出画布');
  // 后续所有绘制都按逻辑坐标书写，由变换统一放大到实际像素
  ctx.scale(ratio, ratio);

  // 白底：打印友好
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, logicalW, logicalH);

  ctx.textAlign = 'left';
  ctx.textBaseline = 'alphabetic';
  ctx.fillStyle = '#111111';
  ctx.font = 'bold 24px system-ui, "PingFang SC", "Microsoft YaHei", sans-serif';
  ctx.fillText(BRAND_TEXT, pad, pad + 26);
  const brandW = ctx.measureText(BRAND_TEXT).width;

  ctx.font = '16px system-ui, "PingFang SC", "Microsoft YaHei", sans-serif';
  ctx.fillStyle = '#222222';
  const spec = `${sizeLabel} · ${beadSizeLabel}${mirrored ? ' · 镜像' : ''}`;
  ctx.fillText(spec, pad, pad + 52);
  const specW = Math.max(brandW, ctx.measureText(spec).width);
  drawPaletteBadge(
    ctx,
    paletteVersion,
    logicalW - pad,
    pad,
    mirrored,
    pad + specW + 20,
  );
  ctx.textAlign = 'left';
  ctx.textBaseline = 'alphabetic';

  const cmPx = (10 / beadWidthMm) * cellPx;
  const barY = pad + 66;
  ctx.fillStyle = '#111111';
  ctx.fillRect(pad, barY, cmPx, 8);
  ctx.fillStyle = '#333333';
  ctx.font = '14px system-ui, "PingFang SC", "Microsoft YaHei", sans-serif';
  ctx.fillText('校准条 = 1 cm', pad + cmPx + 10, barY + 8);

  const originX = pad + axisGutter;
  const originY = pad + headerH + axisGutter;

  // 色块
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const srcC = mirrored ? cols - 1 - c : c;
      const value = grid[r * cols + srcC]!;
      const x = originX + c * cellPx;
      const y = originY + r * cellPx;
      if (value === EMPTY) {
        // 空格保持纯白，配合浅色网格整体更干净
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(x, y, cellPx, cellPx);
        continue;
      }
      const color = colors[value - 1]!;
      if (showFill) {
        ctx.fillStyle = color.hex.length >= 7 ? color.hex.slice(0, 7) : color.hex;
        ctx.fillRect(x, y, cellPx, cellPx);
      } else {
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(x, y, cellPx, cellPx);
      }
    }
  }

  // 细网格：浅灰细线，缩小看不会把色块压脏
  ctx.strokeStyle = GRID_THIN_COLOR;
  ctx.lineWidth = 1;
  ctx.beginPath();
  for (let c = 0; c <= cols; c++) {
    const x = originX + c * cellPx + 0.5;
    ctx.moveTo(x, originY);
    ctx.lineTo(x, originY + gridH);
  }
  for (let r = 0; r <= rows; r++) {
    const y = originY + r * cellPx + 0.5;
    ctx.moveTo(originX, y);
    ctx.lineTo(originX + gridW, y);
  }
  ctx.stroke();

  // 描边仅围绕有豆的格子绘制，不给空白区加黑框；放在网格之后，保证黑边不被浅网格冲淡。
  if (showOutline) {
    ctx.strokeStyle = '#000000';
    ctx.lineWidth = 1;
    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        const srcC = mirrored ? cols - 1 - c : c;
        if (grid[r * cols + srcC] === EMPTY) continue;
        const x = originX + c * cellPx;
        const y = originY + r * cellPx;
        ctx.strokeRect(x + 0.5, y + 0.5, cellPx - 1, cellPx - 1);
      }
    }
  }

  // 粉色辅助网格：每 10 格实线、每 5 格虚线，叠在色块之上，缩小看成片时更易数格
  ctx.save();
  ctx.strokeStyle = GRID_PINK_HALF;
  ctx.lineWidth = Math.max(1, cellPx * 0.08);
  ctx.setLineDash([
    Math.max(3, Math.round(cellPx * 0.55)),
    Math.max(2, Math.round(cellPx * 0.3)),
  ]);
  ctx.beginPath();
  for (let c = GRID_HALF_STEP; c < cols; c += GRID_HALF_STEP) {
    if (c % GRID_MAJOR_STEP === 0) continue;
    const x = originX + c * cellPx + 0.5;
    ctx.moveTo(x, originY);
    ctx.lineTo(x, originY + gridH);
  }
  for (let r = GRID_HALF_STEP; r < rows; r += GRID_HALF_STEP) {
    if (r % GRID_MAJOR_STEP === 0) continue;
    const y = originY + r * cellPx + 0.5;
    ctx.moveTo(originX, y);
    ctx.lineTo(originX + gridW, y);
  }
  ctx.stroke();

  ctx.setLineDash([]);
  ctx.strokeStyle = GRID_PINK_MAJOR;
  ctx.lineWidth = Math.max(1.5, cellPx * 0.11);
  ctx.beginPath();
  for (let c = GRID_MAJOR_STEP; c < cols; c += GRID_MAJOR_STEP) {
    const x = originX + c * cellPx + 0.5;
    ctx.moveTo(x, originY);
    ctx.lineTo(x, originY + gridH);
  }
  for (let r = GRID_MAJOR_STEP; r < rows; r += GRID_MAJOR_STEP) {
    const y = originY + r * cellPx + 0.5;
    ctx.moveTo(originX, y);
    ctx.lineTo(originX + gridW, y);
  }
  ctx.stroke();
  ctx.restore();

  drawAxes(ctx, {
    originX,
    originY,
    cols,
    rows,
    cellPx,
    gutter: axisGutter,
    step: axisStep,
  });

  if (drawCodes) {
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        const srcC = mirrored ? cols - 1 - c : c;
        const value = grid[r * cols + srcC]!;
        if (value === EMPTY) continue;
        const color = colors[value - 1]!;
        const rgb = hexToRgb(color.hex);
        ctx.fillStyle = showFill ? codeTextColor(rgb) : CODE_GOLD_DARK;
        ctx.font = `300 ${codeFontPx(cellPx, color.code.length)}px ui-monospace, Consolas, monospace`;
        ctx.fillText(
          color.code,
          originX + (c + 0.5) * cellPx,
          originY + (r + 0.5) * cellPx,
        );
      }
    }
  }

  // 图例：放在下轴下方，避免和行号重叠
  const legendY = originY + gridH + axisGutter + 28;
  ctx.textAlign = 'left';
  ctx.textBaseline = 'alphabetic';
  ctx.fillStyle = '#111111';
  ctx.font = 'bold 18px system-ui, "PingFang SC", "Microsoft YaHei", sans-serif';
  ctx.fillText(
    `用料清单 · ${bom.totalColors} 色 · ${bom.totalBeads} 颗 · 约 ${bom.totalBags} 袋`,
    pad,
    legendY,
  );

  const colW = Math.floor((logicalW - pad * 2) / legendCols);
  bom.entries.forEach((entry, i) => {
    const col = i % legendCols;
    const row = Math.floor(i / legendCols);
    const x = pad + col * colW;
    const y = legendY + 14 + row * legendRowH;
    ctx.fillStyle = entry.color.hex.slice(0, 7);
    ctx.fillRect(x, y, 24, 24);
    ctx.strokeStyle = 'rgba(0,0,0,0.28)';
    ctx.strokeRect(x + 0.5, y + 0.5, 23, 23);
    ctx.fillStyle = '#111';
    ctx.font = 'bold 16px ui-monospace, Consolas, monospace';
    ctx.fillText(
      legendEntryLabel(entry.color.code, entry.beads, entry.bags),
      x + 32,
      y + 18,
    );
  });

  ctx.fillStyle = '#555555';
  ctx.font = '13px system-ui, "PingFang SC", "Microsoft YaHei", sans-serif';
  ctx.fillText(DISCLAIMER, pad, logicalH - pad);

  // 供 PDF 导出读取实际渲染倍率，追加的提示条按同倍率缩放
  canvas.dataset.pixelRatio = String(ratio);
  return canvas;
}

function drawPaletteBadge(
  ctx: CanvasRenderingContext2D,
  paletteVersion: string,
  right: number,
  top: number,
  mirrored: boolean,
  leftLimit: number,
) {
  const label = mirrored ? `色卡  ${paletteVersion}  · 镜像` : `色卡  ${paletteVersion}`;
  const padX = 14;
  const h = 36;
  const maxW = Math.max(120, right - leftLimit);
  let fontPx = 16;
  ctx.textAlign = 'left';
  ctx.textBaseline = 'middle';
  do {
    ctx.font = `bold ${fontPx}px system-ui, "PingFang SC", "Microsoft YaHei", sans-serif`;
    if (ctx.measureText(label).width + padX * 2 <= maxW) break;
    fontPx -= 1;
  } while (fontPx >= 12);

  const textW = ctx.measureText(label).width;
  const w = Math.min(maxW, textW + padX * 2);
  const x = right - w;
  ctx.fillStyle = '#1f2937';
  ctx.beginPath();
  const r = 6;
  ctx.moveTo(x + r, top);
  ctx.arcTo(x + w, top, x + w, top + h, r);
  ctx.arcTo(x + w, top + h, x, top + h, r);
  ctx.arcTo(x, top + h, x, top, r);
  ctx.arcTo(x, top, x + w, top, r);
  ctx.closePath();
  ctx.fill();
  ctx.fillStyle = '#ffffff';
  ctx.fillText(label, x + padX, top + h / 2);
}

function drawAxes(
  ctx: CanvasRenderingContext2D,
  layout: {
    originX: number;
    originY: number;
    cols: number;
    rows: number;
    cellPx: number;
    gutter: number;
    step: number;
  },
) {
  const { originX, originY, cols, rows, cellPx, gutter, step } = layout;
  const gridW = cols * cellPx;
  const gridH = rows * cellPx;

  ctx.fillStyle = '#d4d4d4';
  ctx.fillRect(originX - gutter, originY - gutter, gridW + gutter * 2, gutter);
  ctx.fillRect(originX - gutter, originY + gridH, gridW + gutter * 2, gutter);
  ctx.fillRect(originX - gutter, originY, gutter, gridH);
  ctx.fillRect(originX + gridW, originY, gutter, gridH);

  ctx.strokeStyle = '#8a8a8a';
  ctx.lineWidth = 1;
  ctx.strokeRect(
    originX - gutter + 0.5,
    originY - gutter + 0.5,
    gridW + gutter * 2 - 1,
    gridH + gutter * 2 - 1,
  );
  ctx.strokeStyle = '#6b7280';
  ctx.strokeRect(originX - 0.5, originY - 0.5, gridW + 1, gridH + 1);

  const fontPx = Math.max(9, Math.min(12, Math.floor(cellPx * 0.4)));
  ctx.fillStyle = '#1f2937';
  ctx.font = `bold ${fontPx}px system-ui, "PingFang SC", "Microsoft YaHei", sans-serif`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';

  for (let c = 1; c <= cols; c++) {
    if (!shouldLabelAxis(c, cols, step)) continue;
    const x = originX + (c - 0.5) * cellPx;
    ctx.fillText(String(c), x, originY - gutter / 2);
    ctx.fillText(String(c), x, originY + gridH + gutter / 2);
  }

  for (let r = 1; r <= rows; r++) {
    if (!shouldLabelAxis(r, rows, step)) continue;
    const y = originY + (r - 0.5) * cellPx;
    ctx.fillText(String(r), originX - gutter / 2, y);
    ctx.fillText(String(r), originX + gridW + gutter / 2, y);
  }
}

export async function downloadPatternPng(input: PngExportInput): Promise<void> {
  const canvas = renderPatternCanvas(input);
  const blob = await new Promise<Blob>((resolve, reject) => {
    canvas.toBlob(
      (b) => (b ? resolve(b) : reject(new Error('PNG 导出失败'))),
      'image/png',
    );
  });
  downloadBlob(blob, stampFilename(input.basename ?? '拼豆图纸', 'png'));
}
