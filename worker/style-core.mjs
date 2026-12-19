/**
 * AI 风格化核心逻辑。
 *
 * 同一份代码被两处复用：
 * - worker/index.ts（Cloudflare Worker，生产环境）
 * - apps/web/dev-style-api.mjs（Vite dev 中间件，本地开发）
 *
 * 之所以不把提示词放到前端：提示词属于服务端调优参数，改一次就要让所有
 * 用户重新加载资源；而这里只需要重新部署 Worker。前端只传风格 id。
 *
 * 支持两类上游：
 * - OpenAI 兼容的 /images/edits（multipart，自带候选数量 n）
 * - 火山方舟 /images/generations（JSON，image 传 base64 data URL，不支持 n）
 */

/** 统一按 1:1 出图：宽度和高度像素完全一致，图纸才是正方形 */
const SQUARE_SIZE = '1024x1024';

/** 所有风格共用的方图约束，写进提示词让模型自己按正方形构图 */
const SQUARE_RULE =
  '画面必须是 1:1 正方形：输出图片宽度与高度像素完全相等（如 1024×1024），' +
  '主体居中、完整入镜，不得裁切或拉伸变形；留白处用纯白背景补齐，不要黑边、边框或圆角。';

export const STYLE_PRESETS = {
  chibi: {
    label: 'Q 版',
    prompt:
      '把这张照片重绘成 Q 版可爱风格：大头小身（约 1:1.5 头身比），五官简化但保留辨识度，' +
      '保持主体的姿势、朝向与关键特征。色块分明、轮廓清晰，明暗层次不超过 3 档，' +
      '不要渐变、不要噪点粒子、不要文字水印。' +
      SQUARE_RULE +
      '成品要能直接转成拼豆（拼拼豆豆）图纸，色数尽量少。',
  },
  cartoon: {
    label: '卡通',
    prompt:
      '把这张照片重绘成扁平卡通插画风格：保留主体外形与构图，轮廓线清晰，' +
      '颜色平涂成少量纯色块，明暗简化到 2-3 档，去掉照片纹理、噪点与高光反射，' +
      '不要文字水印。' +
      SQUARE_RULE +
      '成品要能直接转成拼豆（拼拼豆豆）图纸，色数尽量少。',
  },
  pixel: {
    label: '像素风',
    // 像素风的关键是「块要够大、色要够少、边缘要硬」：
    // 模型如果把像素格画得太细，降采样到拼豆尺寸后格子会互相穿插，
    // 图纸反而变成一片噪点。所以明确要求粗像素格与硬边缘。
    prompt:
      '把这张照片重绘成复古像素画（pixel art）风格，像 16-bit 游戏里的角色精灵图：' +
      '画面由清晰的方形像素块组成，像素格要粗（整张图大约 64×64 个色块），' +
      '边缘硬朗笔直，完全不要抗锯齿、模糊、渐变、噪点或照片纹理；' +
      '只用有限的纯色调色板（5-8 色），每块区域都是同一纯色；' +
      '保留主体的外形、姿势与关键特征，必要时光靠轮廓与色块区分结构。' +
      SQUARE_RULE +
      '不要文字、水印、边框、阴影网格。成品要能直接转成拼豆（拼拼豆豆）图纸。',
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

async function blobToDataUrl(blob) {
  const type = blob.type || 'image/png';
  return `data:${type};base64,${toBase64(new Uint8Array(await blob.arrayBuffer()))}`;
}

async function urlToDataUrl(url) {
  const res = await fetch(url);
  if (!res.ok) throw new StyleError(502, `下载上游图片失败（${res.status}）`);
  const type = res.headers.get('content-type') ?? 'image/png';
  return `data:${type};base64,${toBase64(new Uint8Array(await res.arrayBuffer()))}`;
}

/** 火山方舟（豆包 / Seedream）走的是另一套接口，特征很明显 */
function isArk(baseUrl, model) {
  if (/^(doubao|seedream)/i.test(model)) return true;
  try {
    return /(^|\.)volces\.com$/i.test(new URL(baseUrl).hostname);
  } catch {
    return false;
  }
}

function parseJson(raw, status) {
  let payload;
  try {
    payload = JSON.parse(raw);
  } catch {
    throw new StyleError(502, `上游返回的不是 JSON：${truncate(raw)}`);
  }
  if (status >= 400) {
    // 火山方舟把可读原因放在 error.message，OpenAI 兼容站放在 error.message 或 error
    const detail = payload?.error?.message ?? payload?.error ?? payload?.message ?? raw;
    throw new StyleError(502, `上游返回 ${status}：${truncate(String(detail))}`);
  }
  return payload;
}

/** 把一轮响应里的图片统一转成 data URL（上游图片域名通常没有 CORS 头） */
async function collectImages(payload) {
  const items = Array.isArray(payload?.data) ? payload.data : [];
  const images = [];
  for (const item of items) {
    if (item?.b64_json) images.push(`data:image/png;base64,${item.b64_json}`);
    else if (item?.url) images.push(await urlToDataUrl(item.url));
  }
  return images;
}

/**
 * 火山方舟：POST /images/generations，JSON 体里 image 传 base64 data URL。
 * 该接口不支持一次出多张，候选按次串行调用（并发容易触发限流）。
 */
async function callArk({ baseUrl, apiKey, model, prompt, image, count }) {
  const endpoint = `${baseUrl.replace(/\/+$/, '')}/images/generations`;
  const imageDataUrl = await blobToDataUrl(image);
  const images = [];

  for (let i = 0; i < count; i++) {
    let res;
    try {
      res = await fetch(endpoint, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${apiKey}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          model,
          prompt,
          image: imageDataUrl,
          size: SQUARE_SIZE,
          response_format: 'url',
          // 豆包默认会给成图打「AI 生成」角标，拼豆图纸不需要
          watermark: false,
        }),
      });
    } catch (error) {
      throw new StyleError(
        502,
        `连接上游失败：${error instanceof Error ? error.message : '网络错误'}`,
      );
    }
    const payload = parseJson(await res.text(), res.status);
    images.push(...(await collectImages(payload)));
  }
  return images;
}

/** OpenAI 兼容中转站：POST /images/edits，multipart 一次可出 n 张 */
async function callOpenAiCompatible({ baseUrl, apiKey, model, prompt, image, count }) {
  const form = new FormData();
  form.append('model', model);
  form.append('prompt', prompt);
  form.append('image', image, 'source.png');
  form.append('n', String(count));
  form.append('size', SQUARE_SIZE);

  const endpoint = `${baseUrl.replace(/\/+$/, '')}/images/edits`;
  let res;
  try {
    res = await fetch(endpoint, {
      method: 'POST',
      headers: { authorization: `Bearer ${apiKey}` },
      body: form,
    });
  } catch (error) {
    throw new StyleError(
      502,
      `连接上游失败：${error instanceof Error ? error.message : '网络错误'}`,
    );
  }

  const payload = parseJson(await res.text(), res.status);
  return collectImages(payload);
}

/**
 * 拉取上游模型列表（OpenAI 兼容的 GET /models，火山方舟同样支持）。
 * 由前端通过服务端代理调用，避免浏览器直连上游被 CORS 拦截。
 *
 * @param {{ baseUrl: string, apiKey: string }} input
 * @returns {Promise<string[]>}
 */
export async function listModels({ baseUrl, apiKey }) {
  if (!baseUrl) throw new StyleError(400, '未填写 API 地址');
  if (!apiKey) throw new StyleError(400, '未填写 API Key');

  let endpoint;
  try {
    endpoint = new URL(`${baseUrl.replace(/\/+$/, '')}/models`);
  } catch {
    throw new StyleError(400, 'API 地址不是合法 URL');
  }
  if (endpoint.protocol !== 'https:' && endpoint.protocol !== 'http:') {
    throw new StyleError(400, 'API 地址只支持 http(s)');
  }

  let res;
  try {
    res = await fetch(endpoint, { headers: { authorization: `Bearer ${apiKey}` } });
  } catch (error) {
    throw new StyleError(
      502,
      `连接上游失败：${error instanceof Error ? error.message : '网络错误'}`,
    );
  }
  const payload = parseJson(await res.text(), res.status);
  const items = Array.isArray(payload?.data) ? payload.data : [];
  return items.map((m) => m?.id).filter(Boolean).sort();
}

/**
 * 调用风格化接口，返回 data URL 数组。
 *
 * @param {{
 *   baseUrl: string, apiKey: string, model: string, style: string,
 *   image: Blob, count: number,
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

  const count = Math.min(4, Math.max(1, Math.round(input.count) || 1));
  const args = {
    baseUrl: input.baseUrl,
    apiKey: input.apiKey,
    model: input.model,
    prompt: preset.prompt,
    image: input.image,
    count,
  };

  const images = isArk(input.baseUrl, input.model)
    ? await callArk(args)
    : await callOpenAiCompatible(args);

  if (images.length === 0) {
    throw new StyleError(502, '上游没有返回任何图片');
  }
  return images;
}
