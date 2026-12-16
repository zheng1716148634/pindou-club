/**
 * Vercel Serverless Function: GET /api/models
 *
 * 代理上游模型列表，供前端「API 设置」里的「获取模型」按钮使用，
 * 避免浏览器直连上游被 CORS 拦截。
 */
import { StyleError, listModels } from '../worker/style-core.mjs';
import { resolveUpstream, sendJson } from '../worker/vercel-utils.mjs';

export default async function handler(req: any, res: any) {
  if (req.method === 'OPTIONS') {
    res.statusCode = 204;
    res.end();
    return;
  }
  if (req.method !== 'GET') {
    sendJson(res, { error: '只支持 GET' }, 405);
    return;
  }

  try {
    const { baseUrl, apiKey } = resolveUpstream(req);
    sendJson(res, { models: await listModels({ baseUrl, apiKey }) });
  } catch (error) {
    const status = error instanceof StyleError ? error.status : 500;
    const message = error instanceof Error ? error.message : '获取模型失败';
    sendJson(res, { error: message }, status);
  }
}
