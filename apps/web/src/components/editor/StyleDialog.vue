<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue';
import {
  STYLE_CANDIDATES,
  STYLE_OPTIONS,
  imageDataToDataUrl,
  requestStyledImages,
  type StyleId,
} from '../../lib/style.js';

const props = defineProps<{ image: ImageData }>();
const emit = defineEmits<{
  skip: [];
  picked: [Blob];
}>();

const step = ref<'choose' | 'loading' | 'results'>('choose');
const styleId = ref<StyleId>('chibi');
const error = ref('');
const sourceUrl = ref('');
const results = ref<{ url: string; blob: Blob }[]>([]);
/** 非空时显示候选图的大图预览层 */
const previewUrl = ref('');

/** 请求令牌：用户中途取消或换风格时，丢弃旧请求的结果 */
let token = 0;

const styleLabel = computed(
  () => STYLE_OPTIONS.find((o) => o.id === styleId.value)?.label ?? '',
);

function clearResults() {
  previewUrl.value = '';
  for (const r of results.value) URL.revokeObjectURL(r.url);
  results.value = [];
}

watch(
  () => props.image,
  (image) => {
    sourceUrl.value = imageDataToDataUrl(image);
    clearResults();
    step.value = 'choose';
    error.value = '';
  },
  { immediate: true },
);

onBeforeUnmount(() => {
  token++;
  clearResults();
});

async function generate(style: StyleId) {
  styleId.value = style;
  error.value = '';
  step.value = 'loading';
  const current = ++token;
  try {
    const blobs = await requestStyledImages(props.image, style, STYLE_CANDIDATES);
    if (current !== token) return;
    clearResults();
    results.value = blobs.map((blob) => ({ blob, url: URL.createObjectURL(blob) }));
    step.value = 'results';
  } catch (err) {
    if (current !== token) return;
    error.value = err instanceof Error ? err.message : '生成失败，请稍后重试';
    step.value = 'choose';
  }
}

function backToChoose() {
  token++;
  previewUrl.value = '';
  step.value = 'choose';
  error.value = '';
}

function downloadResult(index: number) {
  const item = results.value[index];
  if (!item) return;
  const a = document.createElement('a');
  a.href = item.url;
  a.download = `拼豆风格化-${styleLabel.value || styleId.value}-${index + 1}.png`;
  document.body.appendChild(a);
  a.click();
  a.remove();
}
</script>

<template>
  <div class="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4">
    <div
      class="glass glass-panel max-h-[90vh] w-full max-w-2xl overflow-y-auto rounded-[var(--radius-glass-lg)] p-5 text-[var(--surface-text)]"
    >
      <div class="mb-3 flex items-start justify-between gap-3">
        <div>
          <h2 class="m-0 mb-1 text-base font-semibold">AI 生成风格</h2>
          <p class="m-0 text-xs text-[var(--surface-text-muted)]">
            Q 版 / 卡通会把这张图发送到 AI 服务生成新图；真实风格直接在本地生成，不上传任何数据。
          </p>
        </div>
        <button
          type="button"
          class="shrink-0 rounded border border-[var(--surface-border)] px-2.5 py-1 text-xs"
          @click="emit('skip')"
        >
          跳过
        </button>
      </div>

      <div v-if="step === 'choose'">
        <div class="grid gap-3 sm:grid-cols-2">
          <button
            v-for="option in STYLE_OPTIONS"
            :key="option.id"
            type="button"
            class="rounded-[var(--radius-control)] border border-[var(--surface-border)] p-3 text-left transition hover:border-brand-500"
            @click="generate(option.id)"
          >
            <span class="block text-sm font-semibold">{{ option.label }}</span>
            <span class="mt-1 block text-xs text-[var(--surface-text-muted)]">
              {{ option.hint }}
            </span>
            <span class="mt-2 block text-xs text-brand-500">参与 AI 生成</span>
          </button>
          <button
            type="button"
            class="rounded-[var(--radius-control)] border border-[var(--surface-border)] p-3 text-left transition hover:border-brand-500"
            @click="emit('skip')"
          >
            <span class="block text-sm font-semibold">真实</span>
            <span class="mt-1 block text-xs text-[var(--surface-text-muted)]">
              保留照片原样，直接转图纸
            </span>
            <span class="mt-2 block text-xs text-[var(--surface-text-muted)]">
              不参与生成
            </span>
          </button>
        </div>

        <p v-if="error" class="mt-3 text-sm text-[var(--color-danger)]">{{ error }}</p>
        <p class="m-0 mt-3 text-xs text-[var(--surface-text-muted)]">
          风格化后的图会再走一遍拼豆管线，色数越少越容易摆。
        </p>
      </div>

      <div v-else-if="step === 'loading'" class="py-2">
        <img
          :src="sourceUrl"
          alt="待风格化的图片"
          class="mx-auto block max-h-56 rounded object-contain opacity-70"
        />
        <p class="mt-4 text-center text-sm">
          正在生成「{{ styleLabel }}」风格…通常需要 10–30 秒
        </p>
        <div class="mt-4 text-center">
          <button
            type="button"
            class="rounded-[var(--radius-control)] border border-[var(--surface-border)] px-3 py-1.5 text-sm"
            @click="backToChoose"
          >
            取消
          </button>
        </div>
      </div>

      <div v-else>
        <p class="m-0 mb-3 text-xs text-[var(--surface-text-muted)]">
          「{{ styleLabel }}」生成了 {{ results.length }} 张，选一张转成图纸：
        </p>
        <div class="grid grid-cols-2 gap-3">
          <div
            v-for="(item, index) in results"
            :key="item.url"
            class="min-w-0"
          >
            <button
              type="button"
              class="group relative block w-full overflow-hidden rounded-[var(--radius-control)] border border-[var(--surface-border)] transition hover:border-brand-500"
              @click="emit('picked', item.blob)"
            >
              <img
                :src="item.url"
                :alt="`候选 ${index + 1}`"
                class="block w-full"
                loading="lazy"
              />
              <span
                class="absolute inset-x-0 bottom-0 bg-brand-500 py-1 text-center text-xs text-white opacity-0 transition group-hover:opacity-100"
              >
                用这张
              </span>
            </button>
            <div class="mt-2 flex gap-2">
              <button
                type="button"
                class="flex-1 rounded-[var(--radius-control)] bg-[var(--color-info)] px-2 py-2 text-xs font-semibold text-white transition hover:opacity-85"
                @click="previewUrl = item.url"
              >
                预览大图
              </button>
              <button
                type="button"
                class="flex-1 rounded-[var(--radius-control)] bg-[var(--color-success)] px-2 py-2 text-xs font-semibold text-white transition hover:opacity-85"
                @click="downloadResult(index)"
              >
                下载
              </button>
            </div>
          </div>
        </div>
        <div class="mt-4 flex flex-wrap gap-2">
          <button
            type="button"
            class="rounded-[var(--radius-control)] bg-brand-500 px-3 py-1.5 text-sm text-white"
            @click="generate(styleId)"
          >
            换一批
          </button>
          <button
            type="button"
            class="rounded-[var(--radius-control)] border border-[var(--surface-border)] px-3 py-1.5 text-sm"
            @click="backToChoose"
          >
            换个风格
          </button>
          <button
            type="button"
            class="rounded-[var(--radius-control)] border border-[var(--surface-border)] px-3 py-1.5 text-sm"
            @click="emit('skip')"
          >
            用原图直接生成
          </button>
        </div>
      </div>
    </div>

    <!-- 大图预览：只能通过关闭按钮退出，避免误触丢预览 -->
    <div
      v-if="previewUrl"
      class="fixed inset-0 z-[60] flex items-center justify-center bg-black/85 p-4"
    >
      <div class="relative">
        <img
          :src="previewUrl"
          alt="候选图大图预览"
          class="max-h-[85vh] max-w-[92vw] rounded-lg object-contain shadow-2xl"
        />
        <button
          type="button"
          class="absolute right-2 top-2 rounded-full bg-black/60 px-3 py-1.5 text-sm text-white backdrop-blur hover:bg-black/80"
          @click="previewUrl = ''"
        >
          关闭
        </button>
      </div>
    </div>
  </div>
</template>
