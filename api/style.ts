/**
 * Vercel Serverless Function: POST /api/style
 *
 * 与 Cloudflare Worker 的 /api/style 保持同一行为：
 * 接收前端上传的 PNG，用请求头或环境变量里的上游配置转发给 AI 服务。
 */
import { StyleError, callStyleApi } from '../worker/style-core.mjs';
import { readBody, resolveUpstream, sendJson } from '../worker/vercel-utils.mjs';

export default async function handler(req: any, res: any) {
  if (req.method === 'OPTIONS') {
    res.statusCode = 204;
    res.end();
    return;
  }
  if (req.method !== 'POST') {
    sendJson(res, { error: '只支持 POST' }, 405);
    return;
  }

  try {
    const url = new URL(req.url ?? '/api/style', 'http://localhost');
    const style = url.searchParams.get('style') ?? '';
    const count = Number(url.searchParams.get('count') ?? 2);

    const body = await readBody(req);
    if (body.length === 0) throw new StyleError(400, '没有收到图片数据');

    const rawType = req.headers?.['content-type'];
    const contentType = (Array.isArray(rawType) ? rawType[0] : rawType) || 'image/png';

    const images = await callStyleApi({
      ...resolveUpstream(req),
      style,
      image: new Blob([body], { type: contentType }),
      count: Math.min(4, Math.max(1, Math.round(count) || 2)),
    });
    sendJson(res, { images });
  } catch (error) {
    const status = error instanceof StyleError ? error.status : 500;
    const message = error instanceof Error ? error.message : '风格化失败';
    sendJson(res, { error: message }, status);
  }
}
