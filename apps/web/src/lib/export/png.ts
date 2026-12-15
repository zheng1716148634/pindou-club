import { contrastTextColor, hexToRgb, type Bom } from '@aipindou/core';
import type { PaletteColor } from '@aipindou/registry';
import { downloadBlob, stampFilename } from './download.js';
import {
  axisGutterPx,
  axisLabelStep,
  codeFontPx,
  pickExportCellPx,
  shouldDrawCellCodes,
  shouldLabelAxis,
  legendEntryLabel,
  WATERMARK_ALPHA,
  WATERMARK_TEXT,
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
  basename?: string;
}

const EMPTY = 0;
const DISCLAIMER = '屏幕色与实物豆有色差，下单请以商家色卡为准。仅供个人制作。';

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

  const canvas = document.createElement('canvas');
  canvas.width = pad * 2 + axisGutter * 2 + Math.max(gridW, legendCols * 220);
  canvas.height =
    pad + headerH + axisGutter * 2 + gridH + 24 + legendH + footerH + pad;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('无法创建导出画布');

  // 白底：打印友好
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);

  ctx.textAlign = 'left';
  ctx.textBaseline = 'alphabetic';
  ctx.fillStyle = '#111111';
  ctx.font = 'bold 24px system-ui, "PingFang SC", "Microsoft YaHei", sans-serif';
  ctx.fillText('爱拼豆', pad, pad + 26);
  const brandW = ctx.measureText('爱拼豆').width;

  ctx.font = '16px system-ui, "PingFang SC", "Microsoft YaHei", sans-serif';
  ctx.fillStyle = '#222222';
  const spec = `${sizeLabel} · ${beadSizeLabel}${mirrored ? ' · 镜像' : ''}`;
  ctx.fillText(spec, pad, pad + 52);
  const specW = Math.max(brandW, ctx.measureText(spec).width);
  drawPaletteBadge(
    ctx,
    paletteVersion,
    canvas.width - pad,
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
        // 空格画浅棋盘，便于对格
        ctx.fillStyle = (c + r) % 2 === 0 ? '#f3f3f3' : '#eaeaea';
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

  // 网格线
  ctx.strokeStyle = 'rgba(0,0,0,0.22)';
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

  // 底板粗线（29）。编号改走四边轴号，避免盖住格内色号
  const major = 29;
  ctx.strokeStyle = 'rgba(0,0,0,0.55)';
  ctx.lineWidth = 2;
  ctx.beginPath();
  for (let c = 0; c <= cols; c += major) {
    const x = originX + c * cellPx + 0.5;
    ctx.moveTo(x, originY);
    ctx.lineTo(x, originY + gridH);
  }
  for (let r = 0; r <= rows; r += major) {
    const y = originY + r * cellPx + 0.5;
    ctx.moveTo(originX, y);
    ctx.lineTo(originX + gridW, y);
  }
  ctx.stroke();

  drawAxes(ctx, {
    originX,
    originY,
    cols,
    rows,
    cellPx,
    gutter: axisGutter,
    step: axisStep,
  });

  // 水印只铺在格子上，并写在色号之前：色号保持不透明，打印对照不受影响
  drawWatermark(ctx, originX, originY, gridW, gridH);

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
        ctx.fillStyle = showFill ? contrastTextColor(rgb) : '#111111';
        ctx.font = `bold ${codeFontPx(cellPx, color.code.length)}px ui-monospace, Consolas, monospace`;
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

  const colW = Math.floor((canvas.width - pad * 2) / legendCols);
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
  ctx.fillText(DISCLAIMER, pad, canvas.height - pad);

  return canvas;
}

function drawWatermark(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
) {
  ctx.save();
  ctx.beginPath();
  ctx.rect(x, y, w, h);
  ctx.clip();
  ctx.font = 'bold 48px system-ui, "PingFang SC", "Microsoft YaHei", sans-serif';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.translate(x + w / 2, y + h / 2);
  ctx.rotate(-Math.PI / 6);
  const span = Math.max(w, h) * 1.5;
  const stepX = 240;
  const stepY = 170;
  ctx.fillStyle = '#4b5563';
  ctx.globalAlpha = WATERMARK_ALPHA;
  for (let yy = -span; yy <= span; yy += stepY) {
    for (let xx = -span; xx <= span; xx += stepX) {
      ctx.fillText(WATERMARK_TEXT, xx, yy);
    }
  }
  // 深色豆子上再用一层更浅的白字，否则黑格里完全看不见
  ctx.fillStyle = '#ffffff';
  ctx.globalAlpha = WATERMARK_ALPHA * 0.7;
  for (let yy = -span; yy <= span; yy += stepY) {
    for (let xx = -span; xx <= span; xx += stepX) {
      ctx.fillText(WATERMARK_TEXT, xx + 1, yy + 1);
    }
  }
  ctx.restore();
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
