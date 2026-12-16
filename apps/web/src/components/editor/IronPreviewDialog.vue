<script setup lang="ts">
import type { PaletteColor } from '@aipindou/registry';
import { computed, onBeforeUnmount, onMounted, ref, shallowRef } from 'vue';
import {
  IronPreviewScene,
  hasVisibleBeads,
  type PreviewView,
} from '../../lib/ironPreview.js';

const props = defineProps<{
  grid: Uint16Array;
  cols: number;
  rows: number;
  colors: PaletteColor[];
  /** 底部展示的规格说明，例如成品尺寸与豆径 */
  metaLabel?: string;
}>();

const emit = defineEmits<{ close: [] }>();

const canvasEl = ref<HTMLCanvasElement | null>(null);
const stageEl = ref<HTMLDivElement | null>(null);
const errorMessage = ref('');
const activeView = ref<PreviewView>('angled');

// Three.js 场景持有 WebGL 上下文与大量实例，不能进入响应式系统
const preview = shallowRef<IronPreviewScene | null>(null);
let resizeObserver: ResizeObserver | null = null;

const viewPresets: { id: PreviewView; label: string }[] = [
  { id: 'angled', label: '斜视' },
  { id: 'front', label: '正面' },
  { id: 'side', label: '侧面' },
];

const hasBeads = computed(() =>
  hasVisibleBeads({
    grid: props.grid,
    cols: props.cols,
    rows: props.rows,
    colors: props.colors,
  }),
);

function chooseView(view: PreviewView) {
  activeView.value = view;
  preview.value?.setView(view);
}

function resetView() {
  activeView.value = 'angled';
  preview.value?.resetView();
}

function applyStageSize() {
  const el = stageEl.value;
  const scene = preview.value;
  if (!el || !scene) return;
  scene.resize(el.clientWidth, el.clientHeight);
}

onMounted(() => {
  const canvas = canvasEl.value;
  const stage = stageEl.value;
  if (!canvas || !stage) return;
  try {
    const scene = new IronPreviewScene(canvas, {
      grid: props.grid,
      cols: props.cols,
      rows: props.rows,
      colors: props.colors,
    });
    preview.value = scene;
    applyStageSize();
    resizeObserver = new ResizeObserver(applyStageSize);
    resizeObserver.observe(stage);
  } catch (error) {
    errorMessage.value =
      error instanceof Error && error.message
        ? `无法启动 3D 预览：${error.message}`
        : '当前浏览器不支持 WebGL，无法显示 3D 预览。';
  }
});

onBeforeUnmount(() => {
  resizeObserver?.disconnect();
  resizeObserver = null;
  preview.value?.dispose();
  preview.value = null;
});
</script>

<template>
  <div
    class="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-3 sm:p-4"
    role="dialog"
    aria-modal="true"
    aria-labelledby="iron-preview-title"
  >
    <div
      class="glass glass-panel flex max-h-[92dvh] w-full max-w-[1120px] flex-col overflow-hidden rounded-[var(--radius-glass-lg)] p-3 text-[var(--surface-text)] sm:p-4"
    >
      <div class="mb-3 flex shrink-0 items-start justify-between gap-3">
        <div class="min-w-0">
          <h2 id="iron-preview-title" class="m-0 text-base font-semibold">
            熨烫效果预览
          </h2>
          <p class="m-0 mt-0.5 text-xs text-[var(--surface-text-muted)]">
            已自动隐藏白色背景 · 拖动旋转查看 · 滚轮或双指缩放
          </p>
        </div>
        <button
          type="button"
          class="shrink-0 rounded border border-[var(--surface-border)] px-2.5 py-1 text-xs hover:bg-[var(--surface-raised)]"
          @click="emit('close')"
        >
          关闭
        </button>
      </div>

      <div
        ref="stageEl"
        class="relative h-[min(58dvh,520px)] w-full shrink-0 overflow-hidden rounded-[var(--radius-control)] border border-[var(--surface-border)] bg-[#fffdf8] sm:h-[min(68dvh,660px)]"
      >
        <canvas
          ref="canvasEl"
          class="block h-full w-full touch-none cursor-grab active:cursor-grabbing"
        />
        <div
          v-if="errorMessage || !hasBeads"
          class="absolute inset-0 flex items-center justify-center bg-[#fffdf8] px-4 text-center text-sm text-neutral-600"
        >
          {{ errorMessage || '当前图纸没有可预览的拼豆' }}
        </div>
      </div>

      <div class="mt-3 flex shrink-0 flex-wrap items-center gap-2">
        <div
          class="flex items-center gap-1 rounded-[var(--radius-control)] border border-[var(--surface-border)] p-0.5"
          role="group"
          aria-label="预设视角"
        >
          <button
            v-for="preset in viewPresets"
            :key="preset.id"
            type="button"
            class="rounded-[calc(var(--radius-control)-2px)] px-2.5 py-1 text-xs"
            :class="
              activeView === preset.id
                ? 'bg-neutral-200 text-neutral-950'
                : 'hover:bg-[var(--surface-raised)]'
            "
            :disabled="Boolean(errorMessage) || !hasBeads"
            @click="chooseView(preset.id)"
          >
            {{ preset.label }}
          </button>
        </div>
        <button
          type="button"
          class="rounded-[var(--radius-control)] border border-[var(--surface-border)] px-3 py-1.5 text-xs disabled:opacity-40"
          :disabled="Boolean(errorMessage) || !hasBeads"
          @click="resetView"
        >
          重置视角
        </button>
        <span
          v-if="metaLabel"
          class="tabular ml-auto text-xs text-[var(--surface-text-muted)]"
        >
          {{ metaLabel }}
        </span>
      </div>
    </div>
  </div>
</template>
