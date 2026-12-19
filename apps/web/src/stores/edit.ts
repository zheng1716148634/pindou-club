import { computeBom } from '@aipindou/core';
import { defineStore } from 'pinia';
import { ref } from 'vue';
import { usePatternStore } from './pattern.js';

export type EditTool =
  | 'pan'
  | 'paint'
  | 'erase'
  | 'eyedropper'
  | 'fill'
  | 'wand';

type Patch = { index: number; from: number; to: number };

/**
 * 逐格编辑。撤销用差量 patch，避免整图入栈占内存。
 */
export const useEditStore = defineStore('edit', () => {
  const tool = ref<EditTool>('pan');
  const brushValue = ref(0);
  const undoStack = ref<Patch[][]>([]);
  const redoStack = ref<Patch[][]>([]);
  /**
   * 魔棒选区：cells 是整图长度的 0/1 掩码，count 供界面显示。
   * 选区只保存一次点击的连通区域，不保存「所有同色」——
   * 同色的两处往往是要分开处理的（比如背景和画面里的白高光）。
   */
  const selection = ref<{ cells: Uint8Array; count: number } | null>(null);

  function clearSelection() {
    selection.value = null;
  }

  /**
   * 魔棒：从点击格出发选中四连通的同色区域。
   * 用显式栈而不是递归——大色块可能有上万格，递归会爆栈。
   */
  function selectRegion(col: number, row: number) {
    const pattern = usePatternStore();
    if (!pattern.grid || pattern.cols === 0) return;
    const cols = pattern.cols;
    const rows = pattern.rows;
    const start = row * cols + col;
    const target = pattern.grid[start] ?? 0;
    if (target === 0) {
      clearSelection();
      return;
    }
    const cells = new Uint8Array(pattern.grid.length);
    const stack = [start];
    let count = 0;
    while (stack.length) {
      const i = stack.pop()!;
      if (cells[i] === 1) continue;
      if (pattern.grid[i] !== target) continue;
      cells[i] = 1;
      count++;
      const c = i % cols;
      const r = (i / cols) | 0;
      if (c > 0) stack.push(i - 1);
      if (c + 1 < cols) stack.push(i + 1);
      if (r > 0) stack.push(i - cols);
      if (r + 1 < rows) stack.push(i + cols);
    }
    selection.value = count > 0 ? { cells, count } : null;
  }

  /** 把选区里的豆子一次清空 */
  function eraseSelection() {
    const pattern = usePatternStore();
    const current = selection.value;
    if (!pattern.grid || !current) return;
    const next = new Uint16Array(pattern.grid);
    const patches: Patch[] = [];
    for (let i = 0; i < next.length; i++) {
      if (current.cells[i] !== 1) continue;
      const from = next[i]!;
      if (from === 0) continue;
      patches.push({ index: i, from, to: 0 });
      next[i] = 0;
    }
    if (patches.length === 0) return;
    undoStack.value.push(patches);
    redoStack.value = [];
    clearSelection();
    pattern.commitGridEdit(next, computeBom(next, pattern.colors));
  }

  /** 把选区整体换成指定色号 */
  function recolorSelection(toValue: number) {
    const pattern = usePatternStore();
    const current = selection.value;
    if (!pattern.grid || !current || toValue <= 0) return;
    const next = new Uint16Array(pattern.grid);
    const patches: Patch[] = [];
    for (let i = 0; i < next.length; i++) {
      if (current.cells[i] !== 1) continue;
      const from = next[i]!;
      if (from === 0 || from === toValue) continue;
      patches.push({ index: i, from, to: toValue });
      next[i] = toValue;
    }
    if (patches.length === 0) return;
    undoStack.value.push(patches);
    redoStack.value = [];
    clearSelection();
    pattern.commitGridEdit(next, computeBom(next, pattern.colors));
  }

  function setTool(next: EditTool) {
    tool.value = next;
    // 换工具就丢掉选区：留着会让「消除选中」误伤上一轮的格子
    if (next !== 'wand') clearSelection();
  }

  function setBrushFromColorIndex(gridValue: number) {
    brushValue.value = gridValue;
  }

  function applyCell(col: number, row: number) {
    const pattern = usePatternStore();
    if (!pattern.grid || pattern.cols === 0) return;
    const index = row * pattern.cols + col;
    if (index < 0 || index >= pattern.grid.length) return;

    const from = pattern.grid[index]!;

    if (tool.value === 'wand') {
      selectRegion(col, row);
      return;
    }

    if (tool.value === 'fill') {
      if (brushValue.value <= 0) return;
      floodFill(col, row, from, brushValue.value);
      return;
    }

    let to = from;
    if (tool.value === 'erase') to = 0;
    else if (tool.value === 'paint') {
      if (brushValue.value <= 0) return;
      to = brushValue.value;
    } else if (tool.value === 'eyedropper') {
      if (from > 0) brushValue.value = from;
      tool.value = 'paint';
      return;
    } else {
      return;
    }

    if (from === to) return;

    const next = new Uint16Array(pattern.grid);
    next[index] = to;
    undoStack.value.push([{ index, from, to }]);
    redoStack.value = [];
    pattern.commitGridEdit(next, computeBom(next, pattern.colors));
  }

  /** 四连通油漆桶 */
  function floodFill(col: number, row: number, target: number, replacement: number) {
    const pattern = usePatternStore();
    if (!pattern.grid || target === replacement) return;
    const cols = pattern.cols;
    const rows = pattern.rows;
    const next = new Uint16Array(pattern.grid);
    const patches: Patch[] = [];
    const stack: number[] = [row * cols + col];
    const seen = new Uint8Array(next.length);

    while (stack.length) {
      const i = stack.pop()!;
      if (seen[i]) continue;
      seen[i] = 1;
      if (next[i] !== target) continue;
      patches.push({ index: i, from: target, to: replacement });
      next[i] = replacement;
      const c = i % cols;
      const r = (i / cols) | 0;
      if (c > 0) stack.push(i - 1);
      if (c + 1 < cols) stack.push(i + 1);
      if (r > 0) stack.push(i - cols);
      if (r + 1 < rows) stack.push(i + cols);
    }

    if (patches.length === 0) return;
    undoStack.value.push(patches);
    redoStack.value = [];
    pattern.commitGridEdit(next, computeBom(next, pattern.colors));
  }

  function replaceColor(fromValue: number, toValue: number) {
    const pattern = usePatternStore();
    if (!pattern.grid || fromValue === toValue || toValue < 0) return;
    const next = new Uint16Array(pattern.grid);
    const patches: Patch[] = [];
    for (let i = 0; i < next.length; i++) {
      if (next[i] === fromValue) {
        patches.push({ index: i, from: fromValue, to: toValue });
        next[i] = toValue;
      }
    }
    if (patches.length === 0) return;
    undoStack.value.push(patches);
    redoStack.value = [];
    pattern.commitGridEdit(next, computeBom(next, pattern.colors));
  }

  function undo() {
    const pattern = usePatternStore();
    const patch = undoStack.value.pop();
    if (!patch || !pattern.grid) return;
    clearSelection();
    const next = new Uint16Array(pattern.grid);
    for (let i = patch.length - 1; i >= 0; i--) {
      const p = patch[i]!;
      next[p.index] = p.from;
    }
    redoStack.value.push(patch);
    pattern.commitGridEdit(next, computeBom(next, pattern.colors));
  }

  function redo() {
    const pattern = usePatternStore();
    const patch = redoStack.value.pop();
    if (!patch || !pattern.grid) return;
    clearSelection();
    const next = new Uint16Array(pattern.grid);
    for (const p of patch) next[p.index] = p.to;
    undoStack.value.push(patch);
    pattern.commitGridEdit(next, computeBom(next, pattern.colors));
  }

  function resetHistory() {
    undoStack.value = [];
    redoStack.value = [];
    brushValue.value = 0;
    tool.value = 'pan';
    clearSelection();
  }

  return {
    tool,
    brushValue,
    undoStack,
    redoStack,
    selection,
    setTool,
    setBrushFromColorIndex,
    applyCell,
    floodFill,
    replaceColor,
    selectRegion,
    eraseSelection,
    recolorSelection,
    clearSelection,
    undo,
    redo,
    resetHistory,
  };
});
