<script setup lang="ts">
import { computed, ref } from 'vue';
import {
  DEFAULT_SETTINGS,
  PROVIDER_PRESETS,
  describeActiveApi,
  fetchRemoteModels,
  loadStyleApiSettings,
  saveStyleApiSettings,
  type ApiProvider,
} from '../../lib/apiSettings.js';

const emit = defineEmits<{ close: [] }>();

const form = ref({ ...loadStyleApiSettings() });
/** 已保存并生效的配置描述；表单改动在保存前不影响它 */
const savedActive = computed(() => {
  const s = loadStyleApiSettings();
  const label = describeActiveApi(s);
  return s.provider !== 'default' && s.model.trim() ? `${label} · ${s.model.trim()}` : label;
});
const showKey = ref(false);
const error = ref('');
const fetching = ref(false);
const models = ref<string[]>([]);
const modelsFetched = ref(false);

const providerOptions: { id: ApiProvider; label: string }[] = [
  { id: 'default', label: '系统默认' },
  { id: 'ark', label: '火山方舟' },
  { id: 'openai', label: 'OpenAI' },
  { id: 'custom', label: '中转站' },
];

const isCustom = computed(() => form.value.provider !== 'default');
const presetHint = computed(
  () =>
    form.value.provider !== 'default'
      ? PROVIDER_PRESETS[form.value.provider].hint
      : '',
);

function chooseProvider(provider: ApiProvider) {
  if (provider === form.value.provider) return;
  form.value.provider = provider;
  models.value = [];
  modelsFetched.value = false;
  error.value = '';
  if (provider === 'default') {
    form.value = { ...DEFAULT_SETTINGS };
    return;
  }
  const preset = PROVIDER_PRESETS[provider];
  form.value.baseUrl = preset.baseUrl;
  form.value.model = preset.model;
}

async function getModels() {
  error.value = '';
  const baseUrl = form.value.baseUrl.trim();
  const apiKey = form.value.apiKey.trim();
  if (!baseUrl || !apiKey) {
    error.value = '先填写 API 地址和 Key，再获取模型。';
    return;
  }
  fetching.value = true;
  try {
    models.value = await fetchRemoteModels(baseUrl, apiKey);
    modelsFetched.value = true;
    if (models.value.length === 0) {
      error.value = '该地址没有返回任何模型，请确认地址与 Key。';
    }
  } catch (err) {
    models.value = [];
    error.value = err instanceof Error ? err.message : '获取模型失败';
  } finally {
    fetching.value = false;
  }
}

function save() {
  error.value = '';
  if (!isCustom.value) {
    saveStyleApiSettings({ ...DEFAULT_SETTINGS });
    emit('close');
    return;
  }
  const baseUrl = form.value.baseUrl.trim();
  const apiKey = form.value.apiKey.trim();
  if (!baseUrl || !apiKey) {
    error.value = '自定义上游需要填写 API 地址和 Key。';
    return;
  }
  try {
    if (!/^https?:\/\//i.test(baseUrl)) throw new Error();
    void new URL(baseUrl);
  } catch {
    error.value = 'API 地址需要是 http(s) 开头的完整 URL。';
    return;
  }
  // 请求头只允许 ASCII，中文 / 全角 Key 会在发送时报难以理解的错误
  if (!/^[\x20-\x7e]+$/.test(apiKey)) {
    error.value = 'API Key 含有中文或全角字符，请检查粘贴内容。';
    return;
  }
  saveStyleApiSettings({
    provider: form.value.provider,
    baseUrl,
    apiKey,
    model: form.value.model.trim(),
  });
  emit('close');
}
</script>

<template>
  <div class="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4">
    <div
      class="glass glass-panel max-h-[90vh] w-full max-w-lg overflow-y-auto rounded-[var(--radius-glass-lg)] p-5 text-[var(--surface-text)]"
    >
      <div class="mb-4 flex items-start justify-between gap-3">
        <div>
          <h2 class="m-0 mb-1 text-base font-semibold">AI 风格化 API 设置</h2>
          <p class="m-0 text-xs text-[var(--surface-text-muted)]">
            默认使用系统配置的接口；也可以填自己的 Key，走火山方舟、OpenAI 或任意中转站。
          </p>
        </div>
        <button
          type="button"
          class="shrink-0 rounded border border-[var(--surface-border)] px-2.5 py-1 text-xs"
          @click="emit('close')"
        >
          关闭
        </button>
      </div>

      <div
        class="mb-4 rounded-[var(--radius-control)] border border-[var(--surface-border)] px-3 py-2 text-xs"
      >
        当前使用：
        <span class="font-semibold" :class="savedActive.startsWith('系统默认') ? '' : 'text-brand-500'">
          {{ savedActive }}
        </span>
      </div>

      <div class="grid grid-cols-4 gap-2">
        <button
          v-for="option in providerOptions"
          :key="option.id"
          type="button"
          class="rounded-[var(--radius-control)] border px-2 py-2 text-sm transition"
          :class="
            form.provider === option.id
              ? 'border-brand-500 bg-brand-500/10 font-semibold'
              : 'border-[var(--surface-border)] hover:border-brand-500'
          "
          @click="chooseProvider(option.id)"
        >
          {{ option.label }}
        </button>
      </div>

      <div v-if="!isCustom" class="mt-4 rounded-[var(--radius-control)] border border-[var(--surface-border)] p-3 text-xs text-[var(--surface-text-muted)]">
        当前使用服务端（.env / Worker secret）配置的接口，无需任何填写。
        想用自己的 Key，切换到上面的其他服务商。
      </div>

      <div v-else class="mt-4 space-y-3 text-sm">
        <p v-if="presetHint" class="m-0 text-xs text-[var(--surface-text-muted)]">
          {{ presetHint }}
        </p>

        <label class="block">
          <span class="mb-1 block text-xs text-[var(--surface-text-muted)]">API 地址（Base URL）</span>
          <input
            v-model="form.baseUrl"
            type="url"
            placeholder="https://xxx.com/v1"
            class="w-full rounded-[var(--radius-control)] border border-[var(--surface-border)] bg-transparent px-3 py-2 outline-none focus:border-brand-500"
            @input="modelsFetched = false"
          />
        </label>

        <label class="block">
          <span class="mb-1 block text-xs text-[var(--surface-text-muted)]">API Key</span>
          <div class="flex gap-2">
            <input
              v-model="form.apiKey"
              :type="showKey ? 'text' : 'password'"
              placeholder="sk-..."
              autocomplete="off"
              class="w-full rounded-[var(--radius-control)] border border-[var(--surface-border)] bg-transparent px-3 py-2 outline-none focus:border-brand-500"
              @input="modelsFetched = false"
            />
            <button
              type="button"
              class="shrink-0 rounded-[var(--radius-control)] border border-[var(--surface-border)] px-3 text-xs"
              @click="showKey = !showKey"
            >
              {{ showKey ? '隐藏' : '显示' }}
            </button>
          </div>
        </label>

        <label class="block">
          <span class="mb-1 block text-xs text-[var(--surface-text-muted)]">模型</span>
          <div class="flex gap-2">
            <input
              v-model="form.model"
              type="text"
              placeholder="直接填写模型 id，或点右侧获取列表"
              class="w-full rounded-[var(--radius-control)] border border-[var(--surface-border)] bg-transparent px-3 py-2 outline-none focus:border-brand-500"
            />
            <button
              type="button"
              class="glass-cta shrink-0 rounded-[var(--radius-control)] px-3 text-xs disabled:opacity-40"
              :disabled="fetching"
              @click="void getModels()"
            >
              {{ fetching ? '获取中…' : '获取模型' }}
            </button>
          </div>
        </label>

        <div
          v-if="modelsFetched && models.length"
          class="max-h-44 overflow-y-auto rounded-[var(--radius-control)] border border-[var(--surface-border)]"
        >
          <button
            v-for="id in models"
            :key="id"
            type="button"
            class="block w-full border-b border-[var(--surface-border)] px-3 py-2 text-left text-xs last:border-b-0 hover:bg-[var(--surface-raised)]"
            :class="form.model === id ? 'font-semibold text-brand-500' : ''"
            @click="form.model = id"
          >
            {{ id }}
          </button>
        </div>
      </div>

      <p v-if="error" class="mt-3 text-sm text-[var(--color-danger)]">{{ error }}</p>

      <div class="mt-5 flex items-center justify-between gap-2">
        <p class="m-0 text-xs text-[var(--surface-text-muted)]">
          Key 只保存在本浏览器，请求经本站服务端转发。
        </p>
        <button
          type="button"
          class="glass-cta rounded-[var(--radius-control)] px-4 py-2 text-sm"
          @click="save"
        >
          保存
        </button>
      </div>
    </div>
  </div>
</template>
