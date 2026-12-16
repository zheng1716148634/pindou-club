/**
 * Vercel Serverless Functions 共用小工具。
 *
 * 与 Cloudflare Worker（worker/index.ts）、本地 dev 中间件共用
 * worker/style-core.mjs 的提示词与上游调用逻辑，只维护一份。
 */

/** 浏览器同源调用，不需要 CORS 头；仅返回 JSON */
export function sendJson(res, payload, status = 200) {
  res.statusCode = status;
  res.setHeader('content-type', 'application/json; charset=utf-8');
  res.end(JSON.stringify(payload));
}

/**
 * 上游配置：前端「API 设置」通过 x-style-* 头覆盖；
 * 没带则回落到 Vercel 项目环境变量里的系统默认。
 */
export function resolveUpstream(req) {
  const header = (name) => {
    const raw = req.headers?.[name];
    const value = Array.isArray(raw) ? raw[0] : raw;
    return typeof value === 'string' ? value.trim() : '';
  };
  return {
    baseUrl: header('x-style-base-url') || process.env.STYLE_API_BASE_URL || '',
    apiKey: header('x-style-api-key') || process.env.STYLE_API_KEY || '',
    model: header('x-style-model') || process.env.STYLE_MODEL || 'gpt-image-1',
  };
}

/** 读取原始请求体（/api/style 上传的是 PNG 二进制） */
export async function readBody(req) {
  if (req.body != null) {
    if (Buffer.isBuffer(req.body)) return req.body;
    if (typeof req.body === 'string') return Buffer.from(req.body);
    if (req.body instanceof Uint8Array) return Buffer.from(req.body);
  }
  const chunks = [];
  for await (const chunk of req) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
  }
  return Buffer.concat(chunks);
}
