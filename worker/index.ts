/**
 * Cloudflare Worker 入口。
 *
 * 只接管 /api/style（见 wrangler.toml 的 run_worker_first），其余请求交给
 * 静态资源。API Key 只存在 Worker 环境变量里，永远不会下发到浏览器。
 */

import { StyleError, callStyleApi } from './style-core.mjs';

interface Env {
  STYLE_API_BASE_URL?: string;
  STYLE_API_KEY?: string;
  STYLE_MODEL?: string;
  ASSETS?: { fetch(request: Request): Promise<Response> };
}

function json(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8' },
  });
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname !== '/api/style') {
      return env.ASSETS ? env.ASSETS.fetch(request) : json({ error: 'Not found' }, 404);
    }

    // 浏览器同源调用，不需要 CORS 头；预检留个空实现避免调试时踩坑
    if (request.method === 'OPTIONS') return new Response(null, { status: 204 });
    if (request.method !== 'POST') return json({ error: '只支持 POST' }, 405);

    try {
      const style = url.searchParams.get('style') ?? '';
      const size = url.searchParams.get('size') ?? '1024x1024';
      const count = Number(url.searchParams.get('count') ?? 2);

      const image = await request.blob();
      if (image.size === 0) throw new StyleError(400, '没有收到图片数据');

      const images = await callStyleApi({
        baseUrl: env.STYLE_API_BASE_URL ?? '',
        apiKey: env.STYLE_API_KEY ?? '',
        model: env.STYLE_MODEL ?? 'gpt-image-1',
        style,
        image,
        count: Math.min(4, Math.max(1, Math.round(count) || 2)),
        size,
      });
      return json({ images });
    } catch (error) {
      const status = error instanceof StyleError ? error.status : 500;
      const message = error instanceof Error ? error.message : '风格化失败';
      return json({ error: message }, status);
    }
  },
};
