/**
 * Cloudflare Worker 入口。
 *
 * 只接管 /api/style（见 wrangler.toml 的 run_worker_first），其余请求交给
 * 静态资源。API Key 只存在 Worker 环境变量里，永远不会下发到浏览器。
 */

import { StyleError, callStyleApi, listModels } from './style-core.mjs';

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

/** 前端可视化配置通过 x-style-* 头覆盖；没带则回落到 Worker 环境变量的系统默认 */
function resolveUpstream(request: Request, env: Env) {
  const header = (name: string) => request.headers.get(name)?.trim() ?? '';
  return {
    baseUrl: header('x-style-base-url') || env.STYLE_API_BASE_URL || '',
    apiKey: header('x-style-api-key') || env.STYLE_API_KEY || '',
    model: header('x-style-model') || env.STYLE_MODEL || 'gpt-image-1',
  };
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === '/api/models') {
      // 浏览器同源调用，不需要 CORS 头；预检留个空实现避免调试时踩坑
      if (request.method === 'OPTIONS') return new Response(null, { status: 204 });
      if (request.method !== 'GET') return json({ error: '只支持 GET' }, 405);
      try {
        const { baseUrl, apiKey } = resolveUpstream(request, env);
        return json({ models: await listModels({ baseUrl, apiKey }) });
      } catch (error) {
        const status = error instanceof StyleError ? error.status : 500;
        const message = error instanceof Error ? error.message : '获取模型失败';
        return json({ error: message }, status);
      }
    }

    if (url.pathname !== '/api/style') {
      return env.ASSETS ? env.ASSETS.fetch(request) : json({ error: 'Not found' }, 404);
    }

    // 浏览器同源调用，不需要 CORS 头；预检留个空实现避免调试时踩坑
    if (request.method === 'OPTIONS') return new Response(null, { status: 204 });
    if (request.method !== 'POST') return json({ error: '只支持 POST' }, 405);

    try {
      const style = url.searchParams.get('style') ?? '';
      const count = Number(url.searchParams.get('count') ?? 2);

      const image = await request.blob();
      if (image.size === 0) throw new StyleError(400, '没有收到图片数据');

      const images = await callStyleApi({
        ...resolveUpstream(request, env),
        style,
        image,
        count: Math.min(4, Math.max(1, Math.round(count) || 2)),
      });
      return json({ images });
    } catch (error) {
      const status = error instanceof StyleError ? error.status : 500;
      const message = error instanceof Error ? error.message : '风格化失败';
      return json({ error: message }, status);
    }
  },
};
