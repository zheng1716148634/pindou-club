/**
 * AI 风格化客户端。
 *
 * 图片会以 PNG 二进制 POST 到 /api/style，服务端（Cloudflare Worker 或本地
 * dev 中间件）再用它自己的密钥转发给 OpenAI 兼容中转站。API Key 不经过浏览器。
 */

import { isCustomActive, loadStyleApiSettings } from './apiSettings.js';

export type StyleId = 'chibi' | 'cartoon' | 'pixel';

export interface StyleOption {
  id: StyleId;
  label: string;
  hint: string;
}

/** 「真实」不调 AI，所以不在这个列表里——它走原图直出 */
export const STYLE_OPTIONS: StyleOption[] = [
  { id: 'chibi', label: 'Q 版', hint: '大头小身、五官简化，人物和宠物都合适' },
  { id: 'cartoon', label: '卡通', hint: '扁平色块、轮廓清晰，照片转色块最稳' },
  { id: 'pixel', label: '像素风', hint: '复古像素画、粗色块硬边缘，拼豆味最足' },
];

/** 一次生成几张候选，供用户挑一张转图纸 */
export const STYLE_CANDIDATES = 2;

const ENDPOINT =
  (import.meta.env.PUBLIC_STYLE_API_BASE as string | undefined) ?? '/api/style';

export class StyleRequestError extends Error {}

function drawToCanvas(image: ImageData): HTMLCanvasElement {
  const canvas = document.createElement('canvas');
  canvas.width = image.width;
  canvas.height = image.height;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new StyleRequestError('浏览器不支持 Canvas，无法处理图片。');
  ctx.putImageData(image, 0, 0);
  return canvas;
}

export function imageDataToDataUrl(image: ImageData): string {
  return drawToCanvas(image).toDataURL('image/png');
}

async function imageDataToPngBlob(image: ImageData): Promise<Blob> {
  const canvas = drawToCanvas(image);
  return new Promise((resolve, reject) => {
    canvas.toBlob((blob) => {
      if (blob) resolve(blob);
      else reject(new StyleRequestError('图片编码失败，请换一张试试。'));
    }, 'image/png');
  });
}

function dataUrlToBlob(dataUrl: string): Blob {
  const [meta, base64] = dataUrl.split(',');
  if (!meta || base64 === undefined) {
    throw new StyleRequestError('上游返回的图片格式无法解析');
  }
  const type = meta.match(/data:([^;]+)/)?.[1] ?? 'image/png';
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return new Blob([bytes], { type });
}

/** 用户在「API 设置」里配了自定义上游时，通过请求头让服务端代理转发过去 */
function customApiHeaders(): Record<string, string> {
  const settings = loadStyleApiSettings();
  if (!isCustomActive(settings)) return {};
  return {
    'x-style-base-url': settings.baseUrl.trim(),
    'x-style-api-key': settings.apiKey.trim(),
    'x-style-model': settings.model.trim(),
  };
}

/** 调用风格化接口，返回候选图片 */
export async function requestStyledImages(
  image: ImageData,
  style: StyleId,
  count = STYLE_CANDIDATES,
): Promise<Blob[]> {
  const body = await imageDataToPngBlob(image);
  const url = `${ENDPOINT}?style=${style}&count=${count}`;

  let res: Response;
  try {
    res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'image/png', ...customApiHeaders() },
      body,
    });
  } catch {
    throw new StyleRequestError('连不上风格化服务，请检查网络或后端是否已启动。');
  }

  const isJson = (res.headers.get('content-type') ?? '').includes('application/json');
  if (!isJson) {
    throw new StyleRequestError(
      '风格化服务没有响应。本地开发需要配置 STYLE_API_BASE_URL / STYLE_API_KEY，线上需要部署 Worker。',
    );
  }

  const data = (await res.json().catch(() => null)) as
    | { images?: string[]; error?: string }
    | null;
  if (!res.ok) {
    throw new StyleRequestError(data?.error ?? `风格化失败（HTTP ${res.status}）`);
  }

  const images = (data?.images ?? []).map(dataUrlToBlob);
  if (images.length === 0) throw new StyleRequestError('风格化没有返回任何图片');
  return images;
}
