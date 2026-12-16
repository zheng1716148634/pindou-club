/**
 * 本地开发用的 /api/style 接口。
 *
 * 生产环境由 worker/index.ts 提供同一接口，两边共用 worker/style-core.mjs，
 * 提示词与上游调用只维护一份。
 *
 * 实现方式：接管 http server 的 request 监听器，把 /api/style 拦在最前面。
 * 之所以不写成 connect 中间件：Astro dev 自己的路由处理会先一步把 /api/*
 * 吞成 404，普通中间件拿不到请求；而单纯 prependListener 又挡不住后续
 * 监听器继续回 404，所以这里必须先摘掉原有监听器再按需转交。
 *
 * 配置在每次请求时从 .env 现读：改完 Key 不用重启 dev server。
 */

import fs from 'node:fs';
import path from 'node:path';
import { StyleError, callStyleApi, listModels } from '../../worker/style-core.mjs';

/** 命令行的同名变量优先，其次读仓库根 .env */
function pickEnv(root, key, fallback = '') {
  const fromProc = process.env[key];
  if (fromProc) return fromProc;

  try {
    const file = path.join(root, '.env');
    if (!fs.existsSync(file)) return fallback;
    for (const raw of fs.readFileSync(file, 'utf8').split(/\n/)) {
      const line = raw.trim();
      if (!line || line.startsWith('#')) continue;
      const i = line.indexOf('=');
      if (i <= 0) continue;
      if (line.slice(0, i).trim() !== key) continue;
      let value = line.slice(i + 1).trim();
      if (
        (value.startsWith('"') && value.endsWith('"')) ||
        (value.startsWith("'") && value.endsWith("'"))
      ) {
        value = value.slice(1, -1);
      }
      return value || fallback;
    }
  } catch {
    return fallback;
  }
  return fallback;
}

/** 前端可视化配置的覆盖头；没有头时回落到 .env 的系统默认 */
function headerValue(req, name) {
  const value = req.headers[name];
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : '';
}

/** 请求头优先于 .env：用户在页面上配了自己的 Key 就用他的 */
function resolveUpstream(req, root) {
  return {
    baseUrl: headerValue(req, 'x-style-base-url') || pickEnv(root, 'STYLE_API_BASE_URL', ''),
    apiKey: headerValue(req, 'x-style-api-key') || pickEnv(root, 'STYLE_API_KEY', ''),
    model: headerValue(req, 'x-style-model') || pickEnv(root, 'STYLE_MODEL', 'gpt-image-1'),
  };
}

/** @returns {Promise<void>} */
async function handleStyleRequest(req, res, url, root) {
  res.setHeader('content-type', 'application/json; charset=utf-8');
  if (req.method !== 'POST') {
    res.statusCode = 405;
    res.end(JSON.stringify({ error: '只支持 POST' }));
    return;
  }

  try {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const contentType =
      typeof req.headers['content-type'] === 'string'
        ? req.headers['content-type']
        : 'image/png';

    const images = await callStyleApi({
      ...resolveUpstream(req, root),
      style: url.searchParams.get('style') ?? '',
      image: new Blob([Buffer.concat(chunks)], { type: contentType }),
      count: Number(url.searchParams.get('count') ?? 2),
    });

    res.statusCode = 200;
    res.end(JSON.stringify({ images }));
  } catch (error) {
    res.statusCode = error instanceof StyleError ? error.status : 500;
    res.end(
      JSON.stringify({
        error: error instanceof Error ? error.message : '风格化失败',
      }),
    );
  }
}

/** GET /api/models：代理上游的模型列表，供前端「获取模型」按钮使用 */
async function handleModelsRequest(req, res, root) {
  res.setHeader('content-type', 'application/json; charset=utf-8');
  if (req.method !== 'GET') {
    res.statusCode = 405;
    res.end(JSON.stringify({ error: '只支持 GET' }));
    return;
  }

  try {
    const { baseUrl, apiKey } = resolveUpstream(req, root);
    const models = await listModels({ baseUrl, apiKey });
    res.statusCode = 200;
    res.end(JSON.stringify({ models }));
  } catch (error) {
    res.statusCode = error instanceof StyleError ? error.status : 500;
    res.end(
      JSON.stringify({
        error: error instanceof Error ? error.message : '获取模型失败',
      }),
    );
  }
}

/**
 * @param {{ root: string }} config 仓库根目录（.env 所在处）
 */
export function styleApiDev(config) {
  return {
    name: 'aipindou-style-api',
    hooks: {
      /** @param {{ server: any }} options */
      'astro:server:setup': ({ server }) => {
        const httpServer = server.httpServer;
        if (!httpServer) return;

        const previous = httpServer.listeners('request');
        httpServer.removeAllListeners('request');
        httpServer.on('request', (req, res) => {
          if (req.url) {
            const url = new URL(req.url, 'http://localhost');
            if (url.pathname === '/api/style') {
              void handleStyleRequest(req, res, url, config.root);
              return;
            }
            if (url.pathname === '/api/models') {
              void handleModelsRequest(req, res, config.root);
              return;
            }
          }
          for (const listener of previous) listener.call(httpServer, req, res);
        });
      },
    },
  };
}
