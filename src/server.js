'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { Stack, HttpError } = require('./stack');
const { encodeGray8 } = require('./png');
const config = require('./config');

const PUBLIC_DIR = path.join(__dirname, 'public');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};

function sendJson(res, status, body) {
  const data = Buffer.from(JSON.stringify(body));
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': data.length,
    'cache-control': 'no-store',
  });
  res.end(data);
}

function sendError(res, err) {
  if (res.headersSent) {
    res.destroy();
    return;
  }
  if (err instanceof HttpError) {
    sendJson(res, err.status, { error: err.message, code: err.code });
    return;
  }
  const status = err && err.statusCode ? err.statusCode : 500;
  const message = status === 500 ? '服务器内部错误' : err.message;
  if (status === 500) console.error(err);
  sendJson(res, status, { error: message, code: 'server_error' });
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const declared = Number(req.headers['content-length']);
    if (Number.isFinite(declared) && declared > limit) {
      const err = new HttpError(413, `上传体积超过上限 ${limit} 字节`, 'too_large');
      req.resume();
      reject(err);
      return;
    }
    const chunks = [];
    let size = 0;
    let settled = false;
    req.on('data', (chunk) => {
      if (settled) return;
      size += chunk.length;
      if (size > limit) {
        settled = true;
        // 丢弃剩余请求体，避免连接一直挂住
        chunks.length = 0;
        req.resume();
        reject(new HttpError(413, `上传体积超过上限 ${limit} 字节`, 'too_large'));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (!settled) {
        settled = true;
        resolve(Buffer.concat(chunks, size));
      }
    });
    req.on('error', (err) => {
      if (!settled) {
        settled = true;
        reject(err);
      }
    });
  });
}

function parseName(req) {
  const raw = req.headers['x-frame-name'];
  if (typeof raw !== 'string' || raw.trim() === '') return '';
  try {
    return decodeURIComponent(raw).slice(0, 120);
  } catch {
    return raw.slice(0, 120);
  }
}

function serveStatic(req, res, pathname) {
  const rel = pathname === '/' ? 'index.html' : pathname.slice(1);
  const resolved = path.resolve(PUBLIC_DIR, rel);
  if (!resolved.startsWith(PUBLIC_DIR + path.sep)) {
    sendJson(res, 404, { error: '页面不存在', code: 'not_found' });
    return;
  }
  let data;
  try {
    data = fs.readFileSync(resolved);
  } catch {
    sendJson(res, 404, { error: '页面不存在', code: 'not_found' });
    return;
  }
  res.writeHead(200, {
    'content-type': MIME[path.extname(resolved)] || 'application/octet-stream',
    'content-length': data.length,
    'cache-control': 'no-cache',
  });
  if (req.method === 'HEAD') {
    res.end();
    return;
  }
  res.end(data);
}

function createHandler(stack) {
  return async function handler(req, res) {
    const url = new URL(req.url, 'http://localhost');
    const pathname = url.pathname;
    const method = req.method;

    try {
      if (method === 'GET' && pathname === '/api/state') {
        sendJson(res, 200, stack.state());
        return;
      }

      if (method === 'POST' && pathname === '/api/frames') {
        const body = await readBody(req, config.MAX_UPLOAD_BYTES);
        const controller = new AbortController();
        // 客户端断开时取消尚未提交的写入
        const onClose = () => controller.abort();
        res.on('close', onClose);
        if (res.writableEnded) controller.abort();
        const state = await stack.ingest(body, parseName(req), controller.signal);
        res.off('close', onClose);
        sendJson(res, 201, state);
        return;
      }

      if (method === 'GET' && pathname === '/api/pixel') {
        const x = Number(url.searchParams.get('x'));
        const y = Number(url.searchParams.get('y'));
        if (url.searchParams.get('x') === null || url.searchParams.get('y') === null || !Number.isInteger(x) || !Number.isInteger(y)) {
          throw new HttpError(400, '需要整数坐标参数 x 与 y', 'bad_pixel');
        }
        sendJson(res, 200, stack.pixel(x, y));
        return;
      }

      if (method === 'GET' && pathname === '/api/render.png') {
        const png = stack.renderPng();
        res.writeHead(200, {
          'content-type': 'image/png',
          'content-length': png.length,
          'cache-control': 'no-store',
          'x-stack-rev': String(stack.rev),
          'x-frozen-index': String(stack.frozenIndex),
        });
        res.end(png);
        return;
      }

      if (method === 'GET' && pathname === '/api/stats') {
        sendJson(res, 200, stack.state());
        return;
      }

      if (method === 'GET' && pathname === '/api/coverage.png') {
        const seq = Number(url.searchParams.get('seq'));
        if (!Number.isInteger(seq)) throw new HttpError(400, '需要整数照片序号 seq', 'bad_seq');
        const mask = stack.coverage(seq);
        // 单通道掩码按灰度 PNG 输出，客户端着色叠加
        const png = encodeGray8(mask, stack.width, stack.height);
        res.writeHead(200, {
          'content-type': 'image/png',
          'content-length': png.length,
          'cache-control': 'no-store',
        });
        res.end(png);
        return;
      }

      if (method === 'POST' && pathname === '/api/pause') {
        const changed = stack.pause();
        sendJson(res, 200, { ...stack.state(), changed });
        return;
      }

      if (method === 'POST' && pathname === '/api/resume') {
        const changed = stack.resume();
        sendJson(res, 200, { ...stack.state(), changed });
        return;
      }

      const excludeMatch = /^\/api\/frames\/(\d+)\/exclude$/.exec(pathname);
      if (method === 'POST' && excludeMatch) {
        const state = stack.exclude(Number(excludeMatch[1]));
        sendJson(res, 200, state);
        return;
      }

      if (method === 'POST' && pathname === '/api/exclude') {
        const body = await readBody(req, 64 * 1024);
        let payload;
        try {
          payload = JSON.parse(body.toString('utf8') || '{}');
        } catch {
          throw new HttpError(400, '请求体必须是 JSON', 'bad_json');
        }
        const seq = Number(payload.seq);
        if (!Number.isInteger(seq)) throw new HttpError(400, '需要整数照片序号 seq', 'bad_seq');
        sendJson(res, 200, stack.exclude(seq));
        return;
      }

      if (pathname.startsWith('/api/')) {
        sendJson(res, 404, { error: '接口不存在', code: 'not_found' });
        return;
      }

      if (method === 'GET' || method === 'HEAD') {
        serveStatic(req, res, pathname);
        return;
      }

      sendJson(res, 405, { error: '方法不允许', code: 'method_not_allowed' });
    } catch (err) {
      sendError(res, err);
    }
  };
}

function createServer(stack) {
  return http.createServer(createHandler(stack));
}

function main() {
  const stack = new Stack(config);
  try {
    stack.load();
  } catch (err) {
    console.error(`启动失败：${err.message}`);
    process.exit(1);
  }
  const server = createServer(stack);
  server.listen(config.PORT, config.HOST, () => {
    const used = (stack.committedBytes / 1024).toFixed(1);
    console.log(`星轨叠图已启动 http://${config.HOST}:${config.PORT} 已提交 ${stack.frozenIndex} 张，占用 ${used} KiB`);
  });
  const shutdown = (signal) => {
    console.log(`收到 ${signal}，正在关闭`);
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 2000).unref();
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
  return server;
}

if (require.main === module) main();

module.exports = { createServer, createHandler, main };
