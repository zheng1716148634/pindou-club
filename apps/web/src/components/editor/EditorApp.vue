<script setup lang="ts">
import { computeBom } from '@aipindou/core';
import { PALETTE_INDEX, SIZE_PRESETS, describeSize, BEAD_UNITS } from '@aipindou/registry';
import {
  computed,
  defineAsyncComponent,
  onBeforeUnmount,
  onMounted,
  ref,
  shallowRef,
  watch,
} from 'vue';
import {
  downloadBomCsv,
  downloadPatternPdf,
  downloadPatternPng,
} from '../../lib/export/index.js';
import { cropImageData } from '../../lib/crop.js';
import {
  ImageDecodeError,
  decodeImageBlob,
  decodeImageFile,
  imageFileFromClipboard,
  imageFileFromDrop,
  suggestGridSize,
} from '../../lib/image.js';
import { applySampleToEditor, loadSample } from '../../lib/samples.js';
import { describeActiveApi, isCustomActive, loadStyleApiSettings } from '../../lib/apiSettings.js';
import { ROUTES } from '../../lib/url.js';
import { useCraftStore } from '../../stores/craft.js';
import { useDraftStore } from '../../stores/drafts.js';
import { useEditStore } from '../../stores/edit.js';
import { useMyPaletteStore } from '../../stores/myPalette.js';
import { usePatternStore } from '../../stores/pattern.js';
import { useSettingsStore } from '../../stores/settings.js';
import SamplePatternGrid from '../SamplePatternGrid.vue';
import ApiSettingsDialog from './ApiSettingsDialog.vue';
import CropDialog from './CropDialog.vue';
import MissingColorPanel from './MissingColorPanel.vue';
import MyPalettePanel from './MyPalettePanel.vue';
import PatternCanvas from './PatternCanvas.vue';
import StyleDialog from './StyleDialog.vue';

// 3D 预览依赖 three.js，体积较大，等用户点开时再按需加载
const IronPreviewDialog = defineAsyncComponent(
  () => import('./IronPreviewDialog.vue'),
);

const settings = useSettingsStore();
const pattern = usePatternStore();
const myPalette = useMyPaletteStore();
const edit = useEditStore();
const craft = useCraftStore();
const drafts = useDraftStore();

// 原图像素不进响应式：一张 2048×2048 的 ImageData 有 16MB，
// 被 Vue 代理会带来毫无意义的开销
const source = shallowRef<ImageData | null>(null);
const pendingCrop = shallowRef<ImageData | null>(null);
/** 裁剪完成、还没决定风格的图。有值就说明风格选择弹窗开着 */
const pendingStyle = shallowRef<ImageData | null>(null);
const fileName = ref('');
const uploadError = ref('');
const isDragging = ref(false);
const highlightValue = ref<number | undefined>(undefined);
const hoverCell = ref<{ col: number; row: number; value: number } | null>(null);
const longestSide = ref(Math.max(settings.prefs.cols, settings.prefs.rows));
const customSizeOpen = ref(false);
/** 自定义尺寸固定 1:1，宽高共用一个值，改任一侧另一侧跟着变 */
const customSide = ref(Math.max(settings.prefs.cols, settings.prefs.rows));
/** 自定义尺寸的合法区间：再大就只是拖慢生成，没人真会去摆 */
const SIZE_MIN = 1;
const SIZE_MAX = 130;
const draftOpen = ref(false);
const autosaveOffer = ref(false);
/** 熨烫效果 3D 预览弹窗 */
const ironOpen = ref(false);

const apiOpen = ref(false);
/** 当前生效的 API 标签与是否自定义，用于按钮上的状态提示 */
const apiLabel = ref('系统默认');
const apiCustomActive = ref(false);

function refreshApiStatus() {
  const saved = loadStyleApiSettings();
  apiCustomActive.value = isCustomActive(saved);
  apiLabel.value = describeActiveApi(saved);
}

const canvasRef = ref<InstanceType<typeof PatternCanvas> | null>(null);
const fileInput = ref<HTMLInputElement | null>(null);
const exportOpen = ref(false);
const exportBusy = ref(false);
const exportError = ref('');
const mirroredExport = ref(false);

const palettes = computed(() => PALETTE_INDEX);
const canExport = computed(() => pattern.hasPattern && pattern.bom !== null);
const currentPaletteSets = computed(
  () => PALETTE_INDEX.find((p) => p.id === settings.prefs.paletteId)?.sets ?? [],
);
const setGuide = ref('选档位后请到「我的色板」勾选你实际拥有的色号，我们不会伪造套装清单。');

function guideSetTier(count: number) {
  myPalette.state.enabled = true;
  myPalette.state.setCount = count;
  mobileTab.value = 'params';
  setGuide.value = `已选约 ${count} 色档。商家套装色号无公开可靠清单，请在下方「我的色板」勾选或导入你手上的色号后再生成。`;
}

const sizeInfo = computed(() =>
  describeSize(
    settings.prefs.cols,
    settings.prefs.rows,
    BEAD_UNITS[settings.prefs.unitId],
  ),
);

const exportMeta = computed(() => {
  const paletteMeta = PALETTE_INDEX.find((p) => p.id === settings.prefs.paletteId);
  return {
    sizeLabel: `${sizeInfo.value.cols}×${sizeInfo.value.rows} 格 · ${sizeInfo.value.widthCm}×${sizeInfo.value.heightCm} cm · ${sizeInfo.value.boards} 块底板`,
    paletteVersion: paletteMeta?.version ?? settings.prefs.paletteId,
    beadSizeLabel: settings.unit.label,
    beadWidthMm: settings.unit.widthMm,
    basename: fileName.value.replace(/\.[^.]+$/, '') || '拼豆图纸',
  };
});

/** 悬停格子的色号，显示在状态栏 */
const hoverColor = computed(() => {
  const cell = hoverCell.value;
  if (!cell || cell.value === 0) return null;
  return pattern.colors[cell.value - 1] ?? null;
});

let debounceHandle = 0;

/** 参数改动后延迟再生成：拖滑块时会连续触发，每次都跑一遍管线毫无必要 */
function scheduleGenerate(delay = 220) {
  window.clearTimeout(debounceHandle);
  debounceHandle = window.setTimeout(runGenerate, delay);
}

function runGenerate() {
  const image = source.value;
  if (!image) return;

  if (myPalette.state.enabled && (myPalette.availableCodes?.length ?? 0) === 0) {
    pattern.setError('已开启「只用我有的颜色」，但色板为空。请先勾选或导入色号。');
    return;
  }

  edit.resetHistory();
  pattern.requestGenerate({
    image,
    paletteId: settings.prefs.paletteId,
    ...(myPalette.availableCodes
      ? { availableCodes: myPalette.availableCodes }
      : {}),
    options: {
      cols: settings.prefs.cols,
      rows: settings.prefs.rows,
      sampleMode: settings.prefs.sampleMode,
      denoise: settings.denoise,
      maxColors: settings.effectiveMaxColors,
      maxSimilarDeltaE: settings.maxSimilarDeltaE,
      maxAdjacentDeltaE: settings.maxAdjacentDeltaE,
      removeBackground: settings.prefs.removeBackground,
      dither: settings.prefs.dither,
      ditherAmount: 0.65,
    },
  });
}

function applySourceAndGenerate(image: ImageData) {
  source.value = image;
  const suggested = suggestGridSize(image.width, image.height, longestSide.value);
  settings.setSize(suggested.cols, suggested.rows);
  runGenerate();
}

async function loadFile(file: File) {
  uploadError.value = '';
  try {
    const decoded = await decodeImageFile(file);
    fileName.value = file.name;
    pendingCrop.value = decoded.imageData;
  } catch (error) {
    uploadError.value =
      error instanceof ImageDecodeError
        ? error.message
        : '读取图片时出错，请换一张试试。';
  }
}

function enterStyleStep(image: ImageData) {
  pendingStyle.value = image;
}

function onCropConfirm(image: ImageData) {
  pendingCrop.value = null;
  enterStyleStep(image);
}

function onCropSkip() {
  const image = pendingCrop.value;
  pendingCrop.value = null;
  if (image) enterStyleStep(image);
}

/** 选了「真实」或跳过：原图直接进管线，不经过任何服务器 */
function onStyleSkip() {
  const image = pendingStyle.value;
  pendingStyle.value = null;
  if (image) applySourceAndGenerate(image);
}

/**
 * AI 风格图按 1:1 出图，个别上游仍会返回非方图；
 * 这里居中裁成正方形，保证生成的图纸宽高一致。
 */
function centerSquare(image: ImageData): ImageData {
  if (image.width === image.height) return image;
  const side = Math.min(image.width, image.height);
  const x = Math.floor((image.width - side) / 2);
  const y = Math.floor((image.height - side) / 2);
  return cropImageData(image, x, y, x + side, y + side);
}

/** 选了某张 AI 候选图：用生成图替换源图再跑拼豆管线 */
async function onStylePicked(blob: Blob) {
  const image = pendingStyle.value;
  pendingStyle.value = null;
  if (!image) return;
  try {
    const decoded = await decodeImageBlob(blob);
    applySourceAndGenerate(centerSquare(decoded.imageData));
  } catch (error) {
    source.value = image;
    uploadError.value =
      error instanceof Error ? error.message : '风格图片解码失败，请换一张试试。';
  }
}

function onFileChange(event: Event) {
  const input = event.target as HTMLInputElement;
  const file = input.files?.[0];
  if (file) void loadFile(file);
  input.value = '';
}

function onDrop(event: DragEvent) {
  event.preventDefault();
  isDragging.value = false;
  const file = imageFileFromDrop(event);
  if (file) void loadFile(file);
}

function onPaste(event: ClipboardEvent) {
  const file = imageFileFromClipboard(event);
  if (file) void loadFile(file);
}

async function openSamplePattern(id: string) {
  uploadError.value = '';
  autosaveOffer.value = false;
  try {
    const data = await loadSample(id);
    const applied = applySampleToEditor(data);
    settings.setPalette(applied.paletteId);
    settings.setSize(applied.cols, applied.rows);
    pattern.loadFromDraft({
      cols: applied.cols,
      rows: applied.rows,
      grid: applied.grid,
      colors: applied.colors,
      bom: applied.bom,
    });
    fileName.value = data.title;
    source.value = null;
    edit.resetHistory();
    craft.stop();
    mobileTab.value = 'canvas';
    requestAnimationFrame(() => canvasRef.value?.fit());
  } catch (error) {
    uploadError.value = error instanceof Error ? error.message : '样例加载失败';
  }
}

function toggleHighlight(value: number) {
  highlightValue.value = highlightValue.value === value ? undefined : value;
}

function goBack() {
  if (window.history.length > 1) {
    window.history.back();
    return;
  }
  window.location.assign(ROUTES.home());
}

async function restorePendingAutosave() {
  const ok = await drafts.restoreAutosave();
  if (ok) {
    autosaveOffer.value = false;
    fileName.value = fileName.value || '已恢复草稿';
  }
}

async function dismissPendingAutosave() {
  await drafts.discardAutosave();
  autosaveOffer.value = false;
}

async function checkAutosaveOffer() {
  autosaveOffer.value = await drafts.hasAutosave();
}

const mobileTab = ref<'canvas' | 'params' | 'bom'>('canvas');
const moreOpen = ref(false);
const craftPickIndex = ref<number | null>(null);

const editTools = [
  { id: 'pan', label: '平移' },
  { id: 'paint', label: '画笔' },
  { id: 'erase', label: '橡皮' },
  { id: 'eyedropper', label: '吸管' },
  { id: 'fill', label: '油漆桶' },
  { id: 'wand', label: '魔棒' },
] as const;

const canvasInteraction = computed(() =>
  craft.active || edit.tool !== 'pan' ? 'paint' : 'pan',
);

function onCanvasPaint(cell: { col: number; row: number }) {
  if (craft.active && pattern.cols > 0) {
    const index = cell.row * pattern.cols + cell.col;
    if (craft.focusColor > 0 && pattern.grid) {
      if (pattern.grid[index] !== craft.focusColor) return;
    }
    craftPickIndex.value = index;
    // 桌面：点击直接切换；移动端靠大按钮确认，降低误触
    const isCoarse =
      typeof window !== 'undefined' &&
      window.matchMedia('(pointer: coarse)').matches;
    if (!isCoarse) craft.toggleCell(index);
    return;
  }
  if (edit.tool === 'wand') {
    // 魔棒只做选区，不直接改图：选中后再点「消除选中」或「换成画笔色」
    edit.selectRegion(cell.col, cell.row);
    return;
  }
  edit.applyCell(cell.col, cell.row);
}

function markCraftPicked() {
  if (craftPickIndex.value === null) return;
  craft.markDone(craftPickIndex.value);
}

function toggleCraftMode() {
  if (!pattern.hasPattern || !pattern.grid) return;
  if (craft.active) {
    craft.stop();
    return;
  }
  const key = `${settings.prefs.paletteId}:${pattern.cols}x${pattern.rows}:${pattern.totalCells}`;
  craft.start(key, pattern.grid.length);
  edit.setTool('pan');
}

function onBomClick(value: number) {
  if (craft.active) {
    craft.setFocusColor(value);
    highlightValue.value = value;
    return;
  }
  if (edit.tool === 'paint' || edit.tool === 'eyedropper' || edit.tool === 'fill') {
    edit.setBrushFromColorIndex(value);
    if (edit.tool === 'eyedropper') edit.setTool('paint');
    return;
  }
  toggleHighlight(value);
}

const craftRemaining = computed(() =>
  craft.active ? craft.remainingFor(pattern.grid) : 0,
);

function replaceHighlightWithBrush() {
  if (highlightValue.value === undefined || edit.brushValue <= 0) return;
  edit.replaceColor(highlightValue.value, edit.brushValue);
}

function changeLongestSide(value: number) {
  longestSide.value = value;
  customSizeOpen.value = false;
  const image = source.value;
  if (image) {
    const suggested = suggestGridSize(image.width, image.height, value);
    settings.setSize(suggested.cols, suggested.rows);
    scheduleGenerate(0);
    return;
  }
  // 样例 / 草稿没有源图，按现有图纸的比例重采样，画布才会跟着换尺寸
  if (!pattern.grid) return;
  const suggested = suggestGridSize(pattern.cols, pattern.rows, value);
  settings.setSize(suggested.cols, suggested.rows);
  resampleCurrentPattern(suggested.cols, suggested.rows);
}

function toggleCustomSize() {
  customSizeOpen.value = !customSizeOpen.value;
  if (!customSizeOpen.value) return;
  customSide.value = Math.max(settings.prefs.cols, settings.prefs.rows);
}

/** 直接指定边长：成品固定为正方形，宽高同为这一格数 */
function applyCustomSize() {
  const side = Math.min(
    SIZE_MAX,
    Math.max(SIZE_MIN, Math.round(Number(customSide.value) || SIZE_MIN)),
  );
  customSide.value = side;
  if (side === settings.prefs.cols && side === settings.prefs.rows) return;
  // 让预设高亮跟着实际尺寸走，避免停在和新尺寸无关的那一档
  longestSide.value = side;
  settings.setSize(side, side);

  // 有源图就重跑管线；样例 / 草稿没有源图，改尺寸只能重采样现有图纸，
  // 否则画布会一直停在旧尺寸上
  if (source.value) {
    scheduleGenerate(0);
    return;
  }
  resampleCurrentPattern(side, side);
}

function resampleCurrentPattern(cols: number, rows: number) {
  const grid = pattern.grid;
  if (!grid) return;
  if (cols === pattern.cols && rows === pattern.rows) return;
  const next = resampleGrid(grid, pattern.cols, pattern.rows, cols, rows);
  pattern.loadFromDraft({
    cols,
    rows,
    grid: next,
    colors: pattern.colors,
    bom: computeBom(next, pattern.colors),
  });
  edit.resetHistory();
  craft.stop();
}

/**
 * 最近邻重采样。
 *
 * 格子本身就是离散色号，插值只会凭空造出不存在的颜色，
 * 所以放大缩小时直接复制最近的一格。
 */
function resampleGrid(
  grid: Uint16Array,
  cols: number,
  rows: number,
  nextCols: number,
  nextRows: number,
): Uint16Array {
  const next = new Uint16Array(nextCols * nextRows);
  for (let y = 0; y < nextRows; y++) {
    const sy = Math.min(rows - 1, Math.floor((y * rows) / nextRows));
    for (let x = 0; x < nextCols; x++) {
      const sx = Math.min(cols - 1, Math.floor((x * cols) / nextCols));
      next[y * nextCols + x] = grid[sy * cols + sx] ?? 0;
    }
  }
  return next;
}

function requireExportPayload() {
  if (!pattern.grid || !pattern.bom) {
    throw new Error('请先生成图纸再导出。');
  }
  return {
    grid: pattern.grid,
    cols: pattern.cols,
    rows: pattern.rows,
    colors: pattern.colors,
    bom: pattern.bom,
    mirrored: mirroredExport.value,
    showOutline: settings.canvasView.showOutline,
    ...exportMeta.value,
  };
}

async function runExport(kind: 'png' | 'pdf' | 'csv') {
  if (!canExport.value || exportBusy.value) return;
  exportBusy.value = true;
  exportError.value = '';
  try {
    if (kind === 'csv') {
      downloadBomCsv(pattern.bom!, {
        paletteVersion: exportMeta.value.paletteVersion,
        sizeLabel: exportMeta.value.sizeLabel,
        basename: `${exportMeta.value.basename}-用料`,
      });
    } else if (kind === 'png') {
      await downloadPatternPng({ ...requireExportPayload(), mode: 'both' });
    } else {
      await downloadPatternPdf({ ...requireExportPayload(), mode: 'both' });
    }
    exportOpen.value = false;
  } catch (error) {
    exportError.value = error instanceof Error ? error.message : '导出失败';
  } finally {
    exportBusy.value = false;
  }
}

watch(
  () => [
    settings.prefs.paletteId,
    settings.prefs.detail,
    settings.prefs.preserveDetails,
    settings.prefs.sampleMode,
    settings.prefs.maxColors,
    settings.prefs.removeBackground,
    settings.prefs.dither,
    myPalette.state.enabled,
    myPalette.availableCodes?.join(','),
  ],
  () => {
    settings.persist();
    scheduleGenerate();
  },
);

watch(
  () => settings.canvasView,
  () => {
    settings.persistCanvasView();
  },
  { deep: true },
);

function onDocClick(event: MouseEvent) {
  if (!(event.target instanceof Node)) return;
  const root = document.querySelector('[data-editor-more]');
  if (root && !root.contains(event.target)) moreOpen.value = false;
}

onMounted(() => {
  window.addEventListener('paste', onPaste);
  document.addEventListener('click', onDocClick);
  refreshApiStatus();
  void drafts.refresh();
  const sampleId = new URLSearchParams(window.location.search).get('sample');
  if (sampleId) {
    void openSamplePattern(sampleId);
  } else {
    void checkAutosaveOffer();
  }
  window.addEventListener('beforeunload', () => {
    void drafts.autosave();
  });
});

onBeforeUnmount(() => {
  window.removeEventListener('paste', onPaste);
  document.removeEventListener('click', onDocClick);
  window.clearTimeout(debounceHandle);
  void drafts.autosave();
  pattern.dispose();
});
</script>

<template>
  <div class="flex h-[100dvh] flex-col bg-[var(--surface-base)] text-[var(--surface-text)]">
    <div class="sticky top-0 z-30 shrink-0">
      <div class="glass border-b border-[var(--surface-border)]" data-lg-specular>
        <header class="flex h-12 items-center gap-2 px-3 md:h-auto md:gap-3 md:px-4 md:py-2">
        <button
          type="button"
          class="shrink-0 rounded border border-[var(--surface-border)] px-2.5 py-1 text-sm hover:bg-[var(--surface-raised)]"
          aria-label="返回上一页"
          @click="goBack"
        >
          ← 返回
        </button>
        <a
          :href="ROUTES.home()"
          class="hidden shrink-0 text-sm font-semibold text-[var(--surface-text)] no-underline sm:inline"
        >
          豆豆，豆豆飞
        </a>
        <span class="min-w-0 flex-1 truncate text-sm text-[var(--surface-text-muted)]">
          {{ fileName || '未选择图片' }}
        </span>

        <!-- 桌面：工具 + 操作横排 -->
        <div class="ml-auto hidden flex-wrap items-center justify-end gap-1.5 md:flex md:gap-2 [&_button]:whitespace-nowrap">
          <div class="mr-1 flex flex-wrap items-center gap-1">
            <button
              v-for="t in editTools"
              :key="t.id"
              type="button"
              class="rounded border px-2 py-1 text-xs"
              :class="
                edit.tool === t.id
                  ? 'border-neutral-300 bg-neutral-200 text-neutral-950'
                  : 'border-[var(--surface-border)]'
              "
              :disabled="craft.active"
              @click="edit.setTool(t.id)"
            >
              {{ t.label }}
            </button>
            <button
              type="button"
              class="rounded border border-[var(--surface-border)] px-2 py-1 text-xs disabled:opacity-40"
              :disabled="edit.undoStack.length === 0"
              @click="edit.undo()"
            >
              撤销
            </button>
            <button
              type="button"
              class="rounded border border-[var(--surface-border)] px-2 py-1 text-xs disabled:opacity-40"
              :disabled="edit.redoStack.length === 0"
              @click="edit.redo()"
            >
              重做
            </button>
          </div>
          <button
            type="button"
            class="rounded-[var(--radius-control)] border px-3 py-1.5 text-sm disabled:opacity-40"
            :class="
              craft.active
                ? 'border-neutral-300 bg-neutral-200 text-neutral-950'
                : 'border-[var(--surface-border)]'
            "
            :disabled="!pattern.hasPattern"
            @click="toggleCraftMode"
          >
            {{ craft.active ? `摆豆中 ${craft.doneCount}` : '摆豆模式' }}
          </button>
          <button
            type="button"
            class="rounded-[var(--radius-control)] border border-[var(--surface-border)] px-3 py-1.5 text-sm disabled:opacity-40"
            :disabled="!pattern.hasPattern"
            @click="ironOpen = true"
          >
            熨烫预览
          </button>
          <button
            type="button"
            class="rounded-[var(--radius-control)] border border-[var(--surface-border)] px-3 py-1.5 text-sm disabled:opacity-40"
            :disabled="!pattern.hasPattern"
            @click="void drafts.saveNamed()"
          >
            保存草稿
          </button>
          <button
            type="button"
            class="rounded-[var(--radius-control)] border border-[var(--surface-border)] px-3 py-1.5 text-sm"
            @click="draftOpen = !draftOpen; void drafts.refresh()"
          >
            打开草稿
          </button>
          <button
            type="button"
            class="rounded-[var(--radius-control)] border border-[var(--surface-border)] px-3 py-1.5 text-sm disabled:opacity-40"
            :disabled="!canExport"
            @click="exportOpen = !exportOpen"
          >
            导出
          </button>
          <button
            type="button"
            class="rounded-[var(--radius-control)] border border-[var(--surface-border)] px-3 py-1.5 text-sm"
            @click="canvasRef?.fit()"
          >
            适应窗口
          </button>
          <button
            type="button"
            class="glass-cta rounded-[var(--radius-control)] px-3 py-1.5 text-sm"
            @click="fileInput?.click()"
          >
            {{ source || pattern.hasPattern ? '换一张图' : '选择图片' }}
          </button>
          <button
            type="button"
            class="rounded-[var(--radius-control)] border border-[var(--surface-border)] px-3 py-1.5 text-sm"
            :title="apiCustomActive ? `正在使用自定义 API：${apiLabel}` : '正在使用系统默认 API'"
            @click="apiOpen = true"
          >
            API 设置<span class="ml-1" :class="apiCustomActive ? 'text-brand-500' : 'text-[var(--surface-text-muted)]'">· {{ apiLabel }}</span>
          </button>
        </div>

        <!-- 手机：主操作 + 更多 -->
        <div
          class="relative flex shrink-0 items-center gap-1.5 md:hidden"
          data-editor-more
          @click.stop
        >
          <button
            type="button"
            class="glass-cta rounded-full px-3 py-1.5 text-xs font-medium"
            @click="fileInput?.click()"
          >
            {{ source || pattern.hasPattern ? '换图' : '选图' }}
          </button>
          <button
            type="button"
            class="inline-flex h-9 w-9 items-center justify-center rounded-lg border border-[var(--surface-border)] text-sm"
            :aria-expanded="moreOpen"
            aria-haspopup="menu"
            aria-label="更多操作"
            @click="moreOpen = !moreOpen"
          >
            ···
          </button>
          <div
            v-if="moreOpen"
            class="glass glass-panel absolute right-0 top-full z-40 mt-1 w-44 overflow-hidden rounded-[var(--radius-glass)]"
            role="menu"
          >
            <button
              type="button"
              class="flex w-full px-3 py-2.5 text-left text-sm disabled:opacity-40"
              :disabled="!pattern.hasPattern"
              role="menuitem"
              @click="moreOpen = false; toggleCraftMode()"
            >
              {{ craft.active ? '退出摆豆' : '摆豆模式' }}
            </button>
            <button
              type="button"
              class="flex w-full px-3 py-2.5 text-left text-sm disabled:opacity-40"
              :disabled="!pattern.hasPattern"
              role="menuitem"
              @click="moreOpen = false; ironOpen = true"
            >
              熨烫预览
            </button>
            <button
              type="button"
              class="flex w-full px-3 py-2.5 text-left text-sm disabled:opacity-40"
              :disabled="!pattern.hasPattern"
              role="menuitem"
              @click="moreOpen = false; void drafts.saveNamed()"
            >
              保存草稿
            </button>
            <button
              type="button"
              class="flex w-full px-3 py-2.5 text-left text-sm"
              role="menuitem"
              @click="moreOpen = false; draftOpen = !draftOpen; void drafts.refresh()"
            >
              打开草稿
            </button>
            <button
              type="button"
              class="flex w-full px-3 py-2.5 text-left text-sm disabled:opacity-40"
              :disabled="!canExport"
              role="menuitem"
              @click="moreOpen = false; exportOpen = !exportOpen"
            >
              导出
            </button>
            <button
              type="button"
              class="flex w-full px-3 py-2.5 text-left text-sm"
              role="menuitem"
              @click="moreOpen = false; canvasRef?.fit()"
            >
              适应窗口
            </button>
            <button
              type="button"
              class="flex w-full px-3 py-2.5 text-left text-sm"
              role="menuitem"
              @click="moreOpen = false; apiOpen = true"
            >
              API 设置 · {{ apiLabel }}
            </button>
          </div>
        </div>

        <input
          ref="fileInput"
          type="file"
          accept="image/*"
          class="hidden"
          @change="onFileChange"
        />
      </header>

      <!-- 手机工具条：横向滑动，避免挤成竖排 -->
      <div
        class="flex gap-1.5 overflow-x-auto px-3 py-2 [-ms-overflow-style:none] [scrollbar-width:none] md:hidden [&::-webkit-scrollbar]:hidden"
        aria-label="画布工具"
      >
        <button
          v-for="t in editTools"
          :key="t.id"
          type="button"
          class="shrink-0 rounded-lg border px-2.5 py-1.5 text-xs"
          :class="
            edit.tool === t.id
              ? 'border-brand-500 bg-brand-500 text-white'
              : 'border-[var(--surface-border)]'
          "
          :disabled="craft.active"
          @click="edit.setTool(t.id)"
        >
          {{ t.label }}
        </button>
        <button
          type="button"
          class="shrink-0 rounded-lg border border-[var(--surface-border)] px-2.5 py-1.5 text-xs disabled:opacity-40"
          :disabled="edit.undoStack.length === 0"
          @click="edit.undo()"
        >
          撤销
        </button>
        <button
          type="button"
          class="shrink-0 rounded-lg border border-[var(--surface-border)] px-2.5 py-1.5 text-xs disabled:opacity-40"
          :disabled="edit.redoStack.length === 0"
          @click="edit.redo()"
        >
          重做
        </button>
      </div>
      </div>
    </div>

    <div
      v-if="craft.active"
      class="glass-solid flex flex-wrap items-center gap-3 border-b border-[var(--surface-border)] px-4 py-2 text-sm"
    >
      <span class="tabular">{{ craft.summary }}</span>
      <span class="tabular text-[var(--surface-text-muted)]">
        剩余 {{ craftRemaining }} 颗
        <template v-if="craft.focusColor > 0">
          （单色 {{ pattern.colors[craft.focusColor - 1]?.code }}）
        </template>
      </span>
      <div
        class="h-2 w-40 overflow-hidden rounded-full bg-[var(--surface-raised)]"
        role="progressbar"
        :aria-valuenow="Math.round(craft.progressRatio * 100)"
        aria-valuemin="0"
        aria-valuemax="100"
      >
        <div
          class="h-full bg-neutral-200 transition-[width]"
          :style="{ width: `${Math.round(craft.progressRatio * 100)}%` }"
        />
      </div>
      <button
        type="button"
        class="rounded border border-[var(--surface-border)] px-2 py-1 text-xs"
        @click="craft.setFocusColor(0)"
      >
        显示全部色
      </button>
      <button
        type="button"
        class="glass-cta min-h-11 flex-1 rounded-full px-4 py-2.5 text-base font-medium disabled:opacity-40 sm:flex-none sm:text-sm"
        :disabled="craftPickIndex === null"
        @click="markCraftPicked"
      >
        标记完成
      </button>
      <span class="hidden text-xs text-[var(--surface-text-muted)] sm:inline">
        点击用料色号进入单色作业；桌面点击格子切换，手机先点格再按标记完成
      </span>
    </div>

    <div
      v-if="draftOpen"
      class="glass-solid max-h-48 overflow-y-auto border-b border-[var(--surface-border)] px-4 py-2 text-sm"
    >
      <p v-if="drafts.status" class="m-0 mb-2 text-xs text-[var(--surface-text-muted)]">
        {{ drafts.status }}
      </p>
      <ul v-if="drafts.items.length" class="m-0 list-none space-y-1 p-0">
        <li
          v-for="d in drafts.items"
          :key="d.id"
          class="flex items-center gap-2"
        >
          <button
            type="button"
            class="flex-1 rounded border border-[var(--surface-border)] px-2 py-1.5 text-left hover:bg-[var(--surface-raised)]"
            @click="
              void drafts.load(d.id).then((ok) => {
                if (ok) {
                  fileName = d.title;
                  draftOpen = false;
                  source = null;
                }
              })
            "
          >
            <span class="block font-medium">{{ d.title }}</span>
            <span class="text-xs text-[var(--surface-text-muted)]">
              {{ d.cols }}×{{ d.rows }} · {{ new Date(d.updatedAt).toLocaleString('zh-CN') }}
            </span>
          </button>
          <button
            type="button"
            class="rounded border border-[var(--surface-border)] px-2 py-1 text-xs text-[var(--color-danger)]"
            @click="void drafts.remove(d.id)"
          >
            删除
          </button>
        </li>
      </ul>
      <p v-else class="m-0 text-[var(--surface-text-muted)]">暂无已保存草稿</p>
    </div>

    <div
      v-if="exportOpen"
      class="glass-solid flex flex-wrap items-center gap-3 border-b border-[var(--surface-border)] px-4 py-2 text-sm"
    >
      <label class="flex items-center gap-2">
        <input v-model="mirroredExport" type="checkbox" />
        镜像版（胶带法翻面用）
      </label>
      <span class="text-xs text-[var(--surface-text-muted)]">PNG / PDF 每格带色号，四边有坐标</span>
      <button
        type="button"
        class="glass-cta rounded-[var(--radius-control)] px-3 py-1.5 disabled:opacity-40"
        :disabled="exportBusy"
        @click="runExport('png')"
      >
        下载 PNG
      </button>
      <button
        type="button"
        class="rounded-[var(--radius-control)] border border-[var(--surface-border)] px-3 py-1.5 disabled:opacity-40"
        :disabled="exportBusy"
        @click="runExport('pdf')"
      >
        下载 PDF
      </button>
      <button
        type="button"
        class="rounded-[var(--radius-control)] border border-[var(--surface-border)] px-3 py-1.5 disabled:opacity-40"
        :disabled="exportBusy"
        @click="runExport('csv')"
      >
        下载用料 CSV
      </button>
      <span v-if="exportBusy" class="text-[var(--surface-text-muted)]">导出中…</span>
      <span v-if="exportError" class="text-[var(--color-danger)]">{{ exportError }}</span>
    </div>

    <div class="flex min-h-0 flex-1">
      <!-- 左：参数（桌面常驻；手机用底部切换） -->
      <aside
        class="glass-solid w-72 shrink-0 overflow-y-auto border-r border-[var(--surface-border)] p-4"
        :class="mobileTab === 'params' ? 'fixed inset-x-0 bottom-14 top-[5.75rem] z-20 block md:static md:z-auto md:top-auto md:bottom-auto' : 'hidden md:block'"
      >
        <section class="mb-6">
          <h2 class="m-0 mb-2 text-sm font-semibold">成品尺寸</h2>
          <div class="grid grid-cols-3 gap-2">
            <button
              v-for="preset in SIZE_PRESETS"
              :key="preset.id"
              type="button"
              class="rounded-[var(--radius-control)] border px-2 py-1.5 text-sm"
              :class="
                longestSide === preset.cols
                  ? 'border-neutral-300 bg-neutral-200 text-neutral-950'
                  : 'border-[var(--surface-border)]'
              "
              @click="changeLongestSide(preset.cols)"
            >
              {{ preset.cols }}
            </button>
          </div>
          <p class="tabular m-0 mt-2 text-xs text-[var(--surface-text-muted)]">
            {{ sizeInfo.cols }}×{{ sizeInfo.rows }} 格 ·
            {{ sizeInfo.widthCm }}×{{ sizeInfo.heightCm }} cm ·
            {{ sizeInfo.boards }} 块底板
          </p>
          <button
            type="button"
            class="mt-2 text-xs text-[var(--surface-text-muted)] underline underline-offset-2"
            @click="toggleCustomSize"
          >
            {{ customSizeOpen ? '收起自定义尺寸' : '自定义尺寸' }}
          </button>
          <div v-if="customSizeOpen" class="mt-2 flex items-center gap-2">
            <input
              v-model.number="customSide"
              type="number"
              :min="SIZE_MIN"
              :max="SIZE_MAX"
              aria-label="宽（列数）"
              class="tabular w-full min-w-0 rounded-[var(--radius-control)] border border-[var(--surface-border)] bg-[var(--surface-base)] px-2 py-1.5 text-sm"
              @keydown.enter="applyCustomSize"
            />
            <span class="text-xs text-[var(--surface-text-muted)]">×</span>
            <input
              v-model.number="customSide"
              type="number"
              :min="SIZE_MIN"
              :max="SIZE_MAX"
              aria-label="高（行数）"
              class="tabular w-full min-w-0 rounded-[var(--radius-control)] border border-[var(--surface-border)] bg-[var(--surface-base)] px-2 py-1.5 text-sm"
              @keydown.enter="applyCustomSize"
            />
            <button
              type="button"
              class="glass-cta shrink-0 rounded-[var(--radius-control)] px-3 py-1.5 text-sm"
              @click="applyCustomSize"
            >
              应用
            </button>
          </div>
          <p
            v-if="customSizeOpen"
            class="m-0 mt-1 text-xs text-[var(--surface-text-muted)]"
          >
            宽高联动 1:1，单位：格（{{ SIZE_MIN }}–{{ SIZE_MAX }}）
          </p>
        </section>

        <section class="mb-6">
          <h2 class="m-0 mb-2 text-sm font-semibold">色卡</h2>
          <select
            v-model="settings.prefs.paletteId"
            class="w-full rounded-[var(--radius-control)] border border-[var(--surface-border)] bg-[var(--surface-base)] px-2 py-1.5 text-sm"
          >
            <option v-for="p in palettes" :key="p.id" :value="p.id">
              {{ p.brand }} · {{ p.count }} 色
            </option>
          </select>

          <h2 class="m-0 mb-2 mt-4 text-sm font-semibold">豆径</h2>
          <div class="flex gap-2">
            <button
              v-for="(unit, id) in BEAD_UNITS"
              :key="id"
              type="button"
              class="flex-1 rounded-[var(--radius-control)] border px-2 py-1.5 text-sm"
              :class="
                settings.prefs.unitId === id
                  ? 'border-neutral-300 bg-neutral-200 text-neutral-950'
                  : 'border-[var(--surface-border)]'
              "
              @click="settings.setUnit(id)"
            >
              {{ unit.widthMm }}mm
            </button>
          </div>
        </section>

        <section class="mb-6">
          <label
            class="mb-3 flex cursor-pointer items-start gap-2 rounded-[var(--radius-control)] border border-[var(--surface-border)] bg-[var(--surface-panel)] p-3 text-sm"
          >
            <input
              v-model="settings.prefs.preserveDetails"
              type="checkbox"
              class="mt-0.5 shrink-0"
            />
            <span>
              <span class="block font-medium">保留细节（高保真）</span>
              <span class="mt-0.5 block text-xs font-normal text-[var(--surface-text-muted)]">
                保留小色块与相近色号；暂时忽略简化、最大色数和近似色合并设置。
              </span>
            </span>
          </label>
          <label class="mb-1 flex items-center justify-between text-sm font-semibold" for="detail">
            <span>细节程度</span>
            <span class="text-xs font-normal text-[var(--surface-text-muted)]">
              {{ settings.prefs.detail }}%
            </span>
          </label>
          <input
            id="detail"
            v-model.number="settings.prefs.detail"
            type="range"
            min="0"
            max="100"
            step="5"
            class="w-full"
            :disabled="settings.prefs.preserveDetails"
          />
          <p class="m-0 text-xs text-[var(--surface-text-muted)]">
            {{ settings.prefs.preserveDetails
              ? '保真模式已启用，关闭后可继续用此滑块控制简化程度。'
              : '拉得越高，拼豆色彩越还原原图（保留更多色号与细小色块）；越低越简化、色号更少更好摆。' }}
            <span v-if="pattern.hasPattern" class="tabular font-medium text-[var(--surface-text)]">
              当前用色 {{ pattern.colors.length }} 色。
            </span>
          </p>
        </section>

        <section class="mb-6">
          <h2 class="m-0 mb-2 text-sm font-semibold">采样与抖动</h2>
          <label class="mb-1 block text-xs text-[var(--surface-text-muted)]" for="sampleMode">
            采样模式
          </label>
          <select
            id="sampleMode"
            v-model="settings.prefs.sampleMode"
            class="mb-3 w-full rounded-[var(--radius-control)] border border-[var(--surface-border)] bg-[var(--surface-base)] px-2 py-1.5 text-sm"
          >
            <option value="auto">自动</option>
            <option value="smooth">平滑平均</option>
            <option value="lines">线稿优先（保留黑描边）</option>
            <option value="dominant">主色优先</option>
          </select>
          <label class="mb-1 block text-xs text-[var(--surface-text-muted)]" for="maxColors">
            最大色数（0 = 不限制）
          </label>
          <input
            id="maxColors"
            v-model.number="settings.prefs.maxColors"
            type="number"
            min="0"
            max="200"
            class="mb-3 w-full rounded-[var(--radius-control)] border border-[var(--surface-border)] bg-[var(--surface-base)] px-2 py-1.5 text-sm"
            :disabled="settings.prefs.preserveDetails"
          />
          <p v-if="pattern.report" class="m-0 mb-3 text-xs leading-relaxed text-[var(--surface-text-muted)]">
            还原度诊断：匹配 ΔE 平均 {{ pattern.report.averageDeltaE }}、最高 {{ pattern.report.maxDeltaE }}；
            有效 {{ pattern.report.effectiveCells }} 格 · 空白 {{ pattern.report.emptyCells }} 格 ·
            {{ pattern.report.colorCount }} 个色号；
            近似色合并 {{ pattern.report.mergedSimilarColors }} 色、相邻杂色收拢
            {{ pattern.report.adjacentMergedCells }} 格、碎色清理
            {{ pattern.report.mergedRareColors + pattern.report.enforcedRareColors +
            pattern.report.scatteredMergedColors }} 色、边缘补格
            {{ pattern.report.filledCells }} 格、细节保护 {{ pattern.report.detailCells }} 格；
            空间收敛 {{ pattern.report.spatialReplacedCells }} 格（保留有意义的孤立细节
            {{ pattern.report.keptIsolatedCells }} 格）、杂色吸附
            {{ pattern.report.absorbedSpeckleCells }} 格、近似色磨平
            {{ pattern.report.smoothedShadeCells }} 格、补洞
            {{ pattern.report.filledHoleCells }} 格（保留镂空 {{ pattern.report.keptHoles }} 处）；
            限色额外最大 ΔE {{ pattern.report.limitMaxDeltaE }}；
            排布校验 {{ pattern.report.layoutOk ? '通过' : '未通过' }}<template
              v-if="!pattern.report.layoutOk"
            >（{{ pattern.report.layoutIssues.join('；') }}）</template>。
          </p>
          <label class="flex items-center gap-2 text-sm">
            <input v-model="settings.prefs.dither" type="checkbox" />
            抖动（渐变更平滑，色号可能更碎）
          </label>
        </section>

        <section v-if="currentPaletteSets.length" class="mb-6">
          <h2 class="m-0 mb-2 text-sm font-semibold">套装档位</h2>
          <div class="flex flex-wrap gap-2">
            <button
              v-for="count in currentPaletteSets"
              :key="count"
              type="button"
              class="rounded-[var(--radius-control)] border border-[var(--surface-border)] px-2 py-1.5 text-sm"
              @click="guideSetTier(count)"
            >
              {{ count }} 色
            </button>
          </div>
          <p class="m-0 mt-2 text-xs text-[var(--surface-text-muted)]">
            {{ setGuide }}
          </p>
        </section>

        <section class="mb-6">
          <h2 class="m-0 mb-2 text-sm font-semibold">画布显示</h2>
          <label class="mb-2 flex items-center gap-2 text-sm">
            <input v-model="settings.canvasView.showOutline" type="checkbox" />
            黑色轮廓（只描外轮廓，画布与 PNG / PDF 同步）
          </label>
          <label class="mb-2 flex items-center gap-2 text-sm">
            <input v-model="settings.canvasView.showCodes" type="checkbox" />
            格内显示色号
          </label>
          <label class="mb-2 flex items-center gap-2 text-sm">
            <input v-model="settings.canvasView.smoothContour" type="checkbox" />
            柔化轮廓阶梯（仅预览，格子数据不变）
          </label>
          <label class="mb-2 flex items-center gap-2 text-sm">
            <input v-model="settings.canvasView.mirrorPreview" type="checkbox" />
            镜像预览（胶带法对照）
          </label>
        </section>

        <section>
          <label class="flex items-center gap-2 text-sm">
            <input v-model="settings.prefs.removeBackground" type="checkbox" />
            去掉纯色背景
          </label>
        </section>

        <MyPalettePanel class="mt-6" />
        <MissingColorPanel
          class="mt-6"
          @rerun="runGenerate"
          @highlight="(v) => (highlightValue = v)"
        />
      </aside>

      <!-- 中：画布 -->
      <main
        class="relative min-w-0 flex-1"
        :class="mobileTab === 'canvas' ? 'block' : 'hidden md:block'"
      >
        <div
          v-if="!source && !pattern.hasPattern"
          class="h-full overflow-y-auto p-4 md:p-6"
          :class="isDragging ? 'bg-[var(--surface-raised)]' : ''"
          @dragover.prevent="isDragging = true"
          @dragleave="isDragging = false"
          @drop="onDrop"
        >
          <div class="mx-auto max-w-2xl px-1 text-center md:px-0">
            <div
              v-if="autosaveOffer"
              class="mb-6 rounded-[var(--radius-card)] border border-[var(--surface-border)] bg-[var(--surface-panel)] p-4 text-left"
            >
              <p class="m-0 text-sm">检测到上次未保存的草稿，要恢复还是重新开始？</p>
              <div class="mt-3 flex flex-wrap gap-2">
                <button
                  type="button"
                  class="glass-cta min-h-11 flex-1 rounded-full px-4 py-2 text-sm sm:flex-none"
                  @click="void restorePendingAutosave()"
                >
                  恢复草稿
                </button>
                <button
                  type="button"
                  class="min-h-11 flex-1 rounded-[var(--radius-control)] border border-[var(--surface-border)] px-4 py-2 text-sm sm:flex-none"
                  @click="void dismissPendingAutosave()"
                >
                  丢弃，选新样例
                </button>
              </div>
            </div>
            <h1 class="m-0 text-lg md:text-xl">把图片拖进来，或者直接粘贴</h1>
            <p class="mt-2 text-sm text-[var(--surface-text-muted)]">
              支持 JPG、PNG、WebP。图片只在你的浏览器里处理，不会上传到服务器。
            </p>
            <button
              type="button"
              class="glass-cta mt-4 min-h-11 w-full max-w-xs rounded-full px-5 py-2.5 sm:w-auto"
              @click="fileInput?.click()"
            >
              选择图片
            </button>
            <p v-if="uploadError" class="mt-3 text-sm text-[var(--color-danger)]">
              {{ uploadError }}
            </p>
          </div>
          <div class="mx-auto mt-10 max-w-3xl">
            <h2 class="m-0 mb-1 text-center text-sm font-semibold">或从精选样例开始</h2>
            <p class="m-0 mb-4 text-center text-xs text-[var(--surface-text-muted)]">
              一键打开同款图纸，可继续编辑、导出与摆豆
            </p>
            <SamplePatternGrid
              featured-only
              :limit="4"
              compact
              mode="inline"
              @select="openSamplePattern"
            />
          </div>
        </div>

        <PatternCanvas
          v-else-if="pattern.hasPattern"
          ref="canvasRef"
          :grid="pattern.grid"
          :cols="pattern.cols"
          :rows="pattern.rows"
          :colors="pattern.colors"
          :highlight-value="highlightValue"
          :interaction="canvasInteraction"
          :craft-active="craft.active"
          :craft-cells="craft.cells"
          :craft-focus-color="craft.focusColor"
          :selection="edit.selection?.cells ?? null"
          :show-outline="settings.canvasView.showOutline"
          :mirrored="settings.canvasView.mirrorPreview"
          :show-codes="settings.canvasView.showCodes"
          :smooth-contour="settings.canvasView.smoothContour"
          @hover="hoverCell = $event"
          @paint="onCanvasPaint"
        />
        <div
          v-if="pattern.hasPattern"
          class="pointer-events-none absolute left-3 top-3 z-10 max-w-[min(100%-1.5rem,28rem)] rounded-lg bg-zinc-900/90 px-3 py-2 text-white shadow-lg backdrop-blur-sm"
        >
          <p class="m-0 text-base font-bold leading-tight">
            {{ exportMeta.paletteVersion }}
          </p>
          <p class="m-0 mt-1 text-sm leading-snug text-white/90">
            {{ exportMeta.sizeLabel }} · {{ exportMeta.beadSizeLabel }}
          </p>
        </div>

        <div
          v-if="pattern.status === 'generating'"
          class="absolute inset-x-0 top-0 bg-neutral-200 px-4 py-1 text-center text-sm text-neutral-950"
        >
          正在生成…
        </div>
        <div
          v-else-if="pattern.status === 'error'"
          class="absolute inset-x-0 top-0 bg-[var(--color-danger)] px-4 py-1 text-center text-sm text-white"
        >
          {{ pattern.errorMessage }}
        </div>
      </main>

      <!-- 右：用料清单 -->
      <aside
        class="glass-solid w-72 shrink-0 overflow-y-auto border-l border-[var(--surface-border)] p-4"
        :class="mobileTab === 'bom' ? 'fixed inset-x-0 bottom-14 top-[5.75rem] z-20 block lg:static lg:top-auto lg:bottom-auto lg:z-auto' : 'hidden lg:block'"
      >
        <h2 class="m-0 mb-1 text-sm font-semibold">用料清单</h2>
        <p
          v-if="pattern.bom"
          class="tabular m-0 mb-3 text-xs text-[var(--surface-text-muted)]"
        >
          {{ pattern.bom.totalColors }} 个色号 · {{ pattern.bom.totalBeads }} 颗 ·
          约 {{ pattern.bom.totalBags }} 袋
        </p>
        <p
          v-if="craft.active"
          class="m-0 mb-2 text-xs text-[var(--surface-text-muted)]"
        >
          摆豆：点击色号只盯一色；再点取消焦点。
        </p>
        <p
          v-else-if="edit.tool === 'paint' || edit.tool === 'fill'"
          class="m-0 mb-2 text-xs text-[var(--surface-text-muted)]"
        >
          {{ edit.tool === 'fill' ? '油漆桶：先选色再点连通区域。' : '画笔色：点击下方色号选取；' }}
          <button
            type="button"
            class="ml-1 underline disabled:opacity-40"
            :disabled="highlightValue === undefined || edit.brushValue <= 0"
            @click="replaceHighlightWithBrush"
          >
            高亮换色
          </button>
        </p>
        <p
          v-else-if="edit.tool === 'wand'"
          class="m-0 mb-2 text-xs text-[var(--surface-text-muted)]"
        >
          <template v-if="edit.selection">
            魔棒已选中 {{ edit.selection.count }} 格。
            <button
              type="button"
              class="ml-1 underline"
              @click="edit.eraseSelection()"
            >
              消除选中
            </button>
            <button
              type="button"
              class="ml-1 underline disabled:opacity-40"
              :disabled="edit.brushValue <= 0"
              @click="edit.recolorSelection(edit.brushValue)"
            >
              换成画笔色
            </button>
            <button
              type="button"
              class="ml-1 underline"
              @click="edit.clearSelection()"
            >
              取消选择
            </button>
          </template>
          <template v-else>
            魔棒：点一格选中相连的同色区域，再消除或换色。
          </template>
        </p>

        <ul v-if="pattern.bom" class="m-0 list-none p-0">
          <li
            v-for="entry in pattern.bom.entries"
            :key="entry.color.code"
            class="mb-0.5"
          >
            <button
              type="button"
              class="flex w-full items-center gap-2 rounded-[var(--radius-control)] px-2 py-1.5 text-left text-sm"
              :class="
                highlightValue === entry.gridValue || edit.brushValue === entry.gridValue
                  ? 'bg-[var(--surface-raised)]'
                  : 'hover:bg-[var(--surface-raised)]'
              "
              @click="onBomClick(entry.gridValue)"
            >
              <span
                class="h-4 w-4 shrink-0 rounded-sm border border-black/20"
                :style="{ background: entry.color.hex }"
              />
              <span class="tabular w-12 shrink-0">{{ entry.color.code }}</span>
              <span class="tabular ml-auto text-[var(--surface-text-muted)]">
                {{ entry.beads }} 颗
              </span>
              <span class="tabular w-10 shrink-0 text-right">
                {{ entry.bags }} 袋
              </span>
            </button>
          </li>
        </ul>

        <p
          v-if="pattern.bom"
          class="m-0 mt-3 text-xs text-[var(--surface-text-muted)]"
        >
          袋数按每袋约 1000 粒、含 10% 损耗估算，实际以商家规格为准。
        </p>
      </aside>
    </div>

    <!-- 手机底部工具条 -->
    <nav
      class="glass flex shrink-0 border-t border-[var(--surface-border)] md:hidden"
      aria-label="移动端导航"
    >
      <button
        v-for="tab in [
          { id: 'params', label: '参数' },
          { id: 'canvas', label: '画布' },
          { id: 'bom', label: '用料' },
        ] as const"
        :key="tab.id"
        type="button"
        class="flex-1 py-3 text-sm"
        :class="
          mobileTab === tab.id
            ? 'text-neutral-200'
            : 'text-[var(--surface-text-muted)]'
        "
        @click="mobileTab = tab.id"
      >
        {{ tab.label }}
      </button>
    </nav>

    <!-- 常驻状态栏：坐标与色号必须一直看得见，而不是藏在悬浮提示里 -->
    <footer
      class="glass-solid hidden shrink-0 items-center gap-4 border-t border-[var(--surface-border)] px-4 py-1.5 text-xs text-[var(--surface-text-muted)] sm:flex"
    >
      <span class="tabular">
        {{ hoverCell ? `第 ${hoverCell.row + 1} 行 第 ${hoverCell.col + 1} 列` : '—' }}
      </span>
      <span v-if="hoverColor" class="tabular flex items-center gap-1.5">
        <span
          class="inline-block h-3 w-3 rounded-sm border border-black/20"
          :style="{ background: hoverColor.hex }"
        />
        {{ hoverColor.code }}
      </span>
      <span v-if="drafts.status" class="text-[var(--surface-text-muted)]">{{ drafts.status }}</span>
      <span v-if="pattern.report" class="tabular ml-auto">
        平均 ΔE {{ pattern.report.averageDeltaE }} · 最高 ΔE {{ pattern.report.maxDeltaE }}
        · 生成耗时
        {{ pattern.durationMs }}ms
      </span>
    </footer>

    <CropDialog
      v-if="pendingCrop"
      :image="pendingCrop"
      @confirm="onCropConfirm"
      @skip="onCropSkip"
    />

    <StyleDialog
      v-if="pendingStyle"
      :image="pendingStyle"
      @skip="onStyleSkip"
      @picked="onStylePicked"
    />

    <ApiSettingsDialog v-if="apiOpen" @close="apiOpen = false; refreshApiStatus()" />

    <IronPreviewDialog
      v-if="ironOpen && pattern.grid"
      :grid="pattern.grid"
      :cols="pattern.cols"
      :rows="pattern.rows"
      :colors="pattern.colors"
      :meta-label="`${exportMeta.sizeLabel} · ${exportMeta.beadSizeLabel}`"
      @close="ironOpen = false"
    />
  </div>
</template>
