/**
 * AI 风格化核心逻辑。
 *
 * 同一份代码被两处复用：
 * - worker/index.ts（Cloudflare Worker，生产环境）
 * - apps/web/astro.config.mjs（Vite dev 中间件，本地开发）
 *
 * 之所以不把提示词放到前端：提示词属于服务端调优参数，改一次就要让所有
 * 用户重新加载资源；而这里只需要重新部署 Worker。前端只传风格 id。
 */

/** 上游支持的尺寸白名单。中转站对未知尺寸的处理各不相同，这里先收口。 */
const SIZES = new Set(['1024x1024', '1536x1024', '1024x1536']);

export const STYLE_PRESETS = {
  chibi: {
    label: 'Q 版',
    prompt:
      '把这张照片重绘成 Q 版可爱风格：大头小身（约 1:1.5 头身比），五官简化但保留辨识度，' +
      '保持主体的姿势、朝向与关键特征。色块分明、轮廓清晰，明暗层次不超过 3 档，' +
      '不要渐变、不要噪点粒子、不要文字水印，背景用纯白色。' +
      '成品要能直接转成拼豆（拼拼豆豆）图纸，色数尽量少。',
  },
  cartoon: {
    label: '卡通',
    prompt:
      '把这张照片重绘成扁平卡通插画风格：保留主体外形与构图，轮廓线清晰，' +
      '颜色平涂成少量纯色块，明暗简化到 2-3 档，去掉照片纹理、噪点与高光反射，' +
      '不要文字水印，背景用纯白色。' +
      '成品要能直接转成拼豆（拼拼豆豆）图纸，色数尽量少。',
  },
};

/** 带 HTTP 状态码的错误，Worker 直接把它映射成响应 */
export class StyleError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function truncate(text, max = 200) {
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

function toBase64(bytes) {
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

async function urlToDataUrl(url) {
  const res = await fetch(url);
  if (!res.ok) throw new StyleError(502, `下载上游图片失败（${res.status}）`);
  const type = res.headers.get('content-type') ?? 'image/png';
  return `data:${type};base64,${toBase64(new Uint8Array(await res.arrayBuffer()))}`;
}

/**
 * 调用 OpenAI 兼容的 /images/edits（中转站同样适用），返回 data URL 数组。
 *
 * 返回 data URL 而不是上游 URL，是因为中转站的图片域名往往不带 CORS 头，
 * 浏览器里既不能 drawImage 也不能 fetch。
 *
 * @param {{
 *   baseUrl: string, apiKey: string, model: string, style: string,
 *   image: Blob, count: number, size: string,
 * }} input
 * @returns {Promise<string[]>}
 */
export async function callStyleApi(input) {
  const preset = STYLE_PRESETS[input.style];
  if (!preset) throw new StyleError(400, `未知的风格：${input.style || '(空)'}`);

  if (!input.baseUrl) {
    throw new StyleError(500, '未配置 STYLE_API_BASE_URL（中转站地址）');
  }
  if (!input.apiKey) {
    throw new StyleError(500, '未配置 STYLE_API_KEY');
  }
  // 中文、全角符号或换行混进 Key 时报错会非常难懂，这里先给出明确提示
  if (!/^[\x20-\x7e]+$/.test(input.apiKey)) {
    throw new StyleError(
      500,
      'STYLE_API_KEY 含有非 ASCII 字符（中文、全角符号或换行），请检查 .env 或 Worker secret',
    );
  }

  const form = new FormData();
  form.append('model', input.model);
  form.append('prompt', preset.prompt);
  form.append('image', input.image, 'source.png');
  form.append('n', String(input.count));
  form.append('size', SIZES.has(input.size) ? input.size : '1024x1024');

  const endpoint = `${input.baseUrl.replace(/\/+$/, '')}/images/edits`;
  let res;
  try {
    res = await fetch(endpoint, {
      method: 'POST',
      headers: { authorization: `Bearer ${input.apiKey}` },
      body: form,
    });
  } catch (error) {
    throw new StyleError(
      502,
      `连接上游失败：${error instanceof Error ? error.message : '网络错误'}`,
    );
  }

  const raw = await res.text();
  if (!res.ok) {
    throw new StyleError(502, `上游返回 ${res.status}：${truncate(raw)}`);
  }

  let payload;
  try {
    payload = JSON.parse(raw);
  } catch {
    throw new StyleError(502, `上游返回的不是 JSON：${truncate(raw)}`);
  }

  const items = Array.isArray(payload?.data) ? payload.data : [];

  const images = [];
  for (const item of items) {
    if (item?.b64_json) images.push(`data:image/png;base64,${item.b64_json}`);
    else if (item?.url) images.push(await urlToDataUrl(item.url));
  }

  if (images.length === 0) {
    throw new StyleError(502, '上游没有返回任何图片');
  }
  return images;
}
