/**
 * AI 风格化 API 的可视化配置。
 *
 * 配置只存在浏览器 localStorage，请求时通过 x-style-* 请求头带给自己的
 * 服务端（dev 中间件 / Worker），由服务端转发给上游，绕开浏览器 CORS 限制。
 * provider 为 'default' 时不带任何头，服务端沿用系统默认配置（.env / secret）。
 */

export type ApiProvider = 'default' | 'ark' | 'openai' | 'custom';

export interface StyleApiSettings {
  provider: ApiProvider;
  baseUrl: string;
  apiKey: string;
  model: string;
}

const STORAGE_KEY = 'aipindou.sty…i.v1';

export const DEFAULT_SETTINGS: StyleApiSettings = {
  provider: 'default',
  baseUrl: '',
  apiKey: '',
  model: '',
};

/** 预设服务商：切过去时自动填好地址与默认模型，仍可手动改 */
export const PROVIDER_PRESETS: Record<
  Exclude<ApiProvider, 'default'>,
  { label: string; baseUrl: string; model: string; hint: string }
> = {
  ark: {
    label: '火山方舟',
    baseUrl: 'https://ark.cn-beijing.volces.com/api/v3',
    model: 'doubao-seedream-4-0-250828',
    hint: '豆包 / Seedream 图像生成，API Key 在火山方舟控制台创建',
  },
  openai: {
    label: 'OpenAI',
    baseUrl: 'https://api.openai.com/v1',
    model: 'gpt-image-1',
    hint: '官方接口，需要支持图片编辑的模型权限',
  },
  custom: {
    label: '中转站',
    baseUrl: '',
    model: 'gpt-image-1',
    hint: '任何 OpenAI 兼容的中转 / 代理服务，填 /v1 形式的地址即可',
  },
};

export function loadStyleApiSettings(): StyleApiSettings {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return { ...DEFAULT_SETTINGS };
    const parsed = JSON.parse(raw) as Partial<StyleApiSettings>;
    const provider = parsed.provider;
    if (
      provider !== 'default' &&
      provider !== 'ark' &&
      provider !== 'openai' &&
      provider !== 'custom'
    ) {
      return { ...DEFAULT_SETTINGS };
    }
    return {
      provider,
      baseUrl: typeof parsed.baseUrl === 'string' ? parsed.baseUrl : '',
      apiKey: typeof parsed.apiKey === 'string' ? parsed.apiKey : '',
      model: typeof parsed.model === 'string' ? parsed.model : '',
    };
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

export function saveStyleApiSettings(settings: StyleApiSettings): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(settings));
  } catch {
    // 隐私模式等场景写不进去，不影响本次会话使用
  }
}

/** 是否处于「自定义上游」状态（三要素齐全才会真的覆盖系统默认） */
export function isCustomActive(settings: StyleApiSettings): boolean {
  return (
    settings.provider !== 'default' &&
    settings.baseUrl.trim() !== '' &&
    settings.apiKey.trim() !== ''
  );
}

/** 当前实际生效的 API 短标签，用于按钮与状态展示 */
export function describeActiveApi(settings: StyleApiSettings): string {
  const { provider } = settings;
  if (provider === 'default' || !isCustomActive(settings)) return '系统默认';
  if (provider === 'custom') {
    const host = (() => {
      try {
        return new URL(settings.baseUrl.trim()).hostname;
      } catch {
        return '中转站';
      }
    })();
    return `中转站 · ${host}`;
  }
  return PROVIDER_PRESETS[provider].label;
}

/** 与 style.ts 的 ENDPOINT 同源推导：/api/style → /api/models */
function modelsEndpoint(): string {
  const base =
    (import.meta.env.PUBLIC_STYLE_API_BASE as string | undefined) ?? '/api/style';
  return base.replace(/\/style\/?$/, '/models');
}

/** 拉取上游模型列表；失败时抛出带可读信息的 Error */
export async function fetchRemoteModels(
  baseUrl: string,
  apiKey: string,
): Promise<string[]> {
  let res: Response;
  try {
    res = await fetch(modelsEndpoint(), {
      headers: {
        'x-style-base-url': baseUrl.trim(),
        'x-style-api-key': apiKey.trim(),
      },
    });
  } catch {
    throw new Error('连不上模型列表接口，请确认服务端已启动。');
  }
  const data = (await res.json().catch(() => null)) as
    | { models?: string[]; error?: string }
    | null;
  if (!res.ok) {
    throw new Error(data?.error ?? `获取模型失败（HTTP ${res.status}）`);
  }
  return data?.models ?? [];
}
