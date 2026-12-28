#!/usr/bin/env node
'use strict';

const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { Store } = require('./lib/store');
const { createHandlers, writeErr } = require('./lib/handlers');
const { createMcpServer } = require('./lib/mcp');

const USAGE = `用法: node server.js [-port 10030]

  -port, --port   监听端口（默认取环境变量 PORT，否则 10030）
  -h, --help      显示帮助

环境变量:
  PORT                    监听端口（-port 优先级更高）
  SCOREMOTION_STORE       设为 memory 时不落盘，仅内存保存乐谱库
  SCOREMOTION_DATA_FILE   乐谱库 JSON 文件路径（默认 server.js 同目录 scoremotion.node.json）
  WEB_DIR                 前端静态资源目录（默认 server.js 同目录 web，或上一级 web）`;

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.txt': 'text/plain; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.wasm': 'application/wasm',
};

function parsePort(argv) {
  let port = null;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    let val = null;
    if (a === '-port' || a === '--port') {
      val = argv[++i];
    } else if (a.startsWith('-port=') || a.startsWith('--port=')) {
      val = a.slice(a.indexOf('=') + 1);
    } else if (a === '-h' || a === '--help') {
      console.log(USAGE);
      process.exit(0);
    } else {
      console.error(`未知参数: ${a}`);
      console.error(USAGE);
      process.exit(2);
    }
    const n = Number(val);
    if (!Number.isInteger(n) || n < 1 || n > 65535) {
      console.error(`无效端口: ${val}`);
      process.exit(2);
    }
    port = n;
  }
  if (port !== null) return port;
  const envPort = Number(process.env.PORT || '');
  if (Number.isInteger(envPort) && envPort >= 1 && envPort <= 65535) return envPort;
  return 10030;
}

function resolveWebRoot() {
  const candidates = [];
  if (process.env.WEB_DIR) candidates.push(path.resolve(process.env.WEB_DIR));
  candidates.push(path.join(__dirname, 'web'));
  candidates.push(path.join(__dirname, '..', 'web'));
  for (const dir of candidates) {
    try {
      if (fs.statSync(path.join(dir, 'index.html')).isFile()) return dir;
    } catch (_) {
      // 尝试下一个候选目录
    }
  }
  return null;
}

function resolveDataFile() {
  if (String(process.env.SCOREMOTION_STORE || '').toLowerCase() === 'memory') return null;
  const df = process.env.SCOREMOTION_DATA_FILE;
  if (df === ':memory:' || df === 'memory') return null;
  if (df) return path.resolve(df);
  return path.join(__dirname, 'scoremotion.node.json');
}

function detectLANIP() {
  const ifs = os.networkInterfaces();
  for (const name of Object.keys(ifs)) {
    for (const info of ifs[name] || []) {
      const v4 = info.family === 'IPv4' || info.family === 4;
      if (v4 && !info.internal && !info.address.startsWith('169.254.')) return info.address;
    }
  }
  return '127.0.0.1';
}

function safelyDecode(s) {
  try {
    return decodeURIComponent(s);
  } catch (_) {
    return s;
  }
}

function writeText(res, status, text, extraHeaders) {
  if (res.headersSent) return;
  const headers = {
    'Content-Type': 'text/plain; charset=utf-8',
    'Content-Length': Buffer.byteLength(text),
    ...(extraHeaders || {}),
  };
  res.writeHead(status, headers);
  res.end(text);
}

function methodNotAllowed(res, allow) {
  writeText(res, 405, 'Method Not Allowed\n', { Allow: allow });
}

function serveIndex(req, res, webRoot) {
  let data;
  try {
    data = fs.readFileSync(path.join(webRoot, 'index.html'));
  } catch (_) {
    writeText(res, 500, 'index.html missing\n');
    return;
  }
  res.writeHead(200, {
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Length': data.length,
    'Cache-Control': 'no-cache',
  });
  res.end(req.method === 'HEAD' ? undefined : data);
}

function serveStatic(req, res, pathname, webRoot) {
  let decoded = safelyDecode(pathname);
  if (decoded.includes('\0')) {
    writeText(res, 400, 'Bad Request\n');
    return;
  }
  if (decoded === '/favicon.ico') decoded = '/assets/icon.svg';
  if (decoded === '/' || decoded === '') {
    serveIndex(req, res, webRoot);
    return;
  }
  const rel = decoded.replace(/^\/+/, '');
  const filePath = path.resolve(webRoot, rel);
  const rootWithSep = webRoot.endsWith(path.sep) ? webRoot : webRoot + path.sep;
  if (filePath !== webRoot && !filePath.startsWith(rootWithSep)) {
    writeText(res, 404, '404 page not found\n');
    return;
  }
  let stat;
  try {
    stat = fs.statSync(filePath);
  } catch (_) {
    writeText(res, 404, '404 page not found\n');
    return;
  }
  if (!stat.isFile()) {
    writeText(res, 404, '404 page not found\n');
    return;
  }
  const headers = {
    'Content-Type': MIME[path.extname(filePath).toLowerCase()] || 'application/octet-stream',
    'Content-Length': stat.size,
  };
  if (decoded.startsWith('/assets/')) {
    // 扁平化 SVG 图标长期缓存到浏览器本地，其余静态资源与主程序保持一致走协商缓存
    headers['Cache-Control'] = decoded.endsWith('.svg') ? 'public, max-age=604800' : 'no-cache';
  }
  res.writeHead(200, headers);
  if (req.method === 'HEAD') {
    res.end();
    return;
  }
  const stream = fs.createReadStream(filePath);
  stream.on('error', () => res.destroy());
  stream.pipe(res);
}

function main() {
  const port = parsePort(process.argv.slice(2));
  const webRoot = resolveWebRoot();
  if (!webRoot) {
    console.error('启动失败: 找不到前端资源 web/index.html（可通过 WEB_DIR 指定）');
    process.exit(1);
  }

  let store;
  try {
    store = new Store(resolveDataFile());
  } catch (err) {
    console.error('打开乐谱库失败: ' + err.message);
    process.exit(1);
  }

  const handlers = createHandlers(store);
  const mcp = createMcpServer(store, { port });

  async function handleRequest(req, res) {
    let pathname;
    try {
      pathname = new URL(req.url, 'http://0.0.0.0').pathname;
    } catch (_) {
      writeText(res, 400, 'Bad Request\n');
      return;
    }
    const method = (req.method || 'GET').toUpperCase();

    if (pathname === '/mcp') {
      if (method === 'POST') return mcp.handleRPC(req, res);
      if (method === 'GET') return mcp.handleDocs(req, res);
      if (method === 'OPTIONS') return mcp.handleOptions(req, res);
      return methodNotAllowed(res, 'GET, POST, OPTIONS');
    }

    if (pathname === '/api/scores') {
      if (method === 'GET') return handlers.listScores(req, res);
      return methodNotAllowed(res, 'GET');
    }
    if (pathname === '/api/scores/midi') {
      if (method === 'POST') return handlers.uploadMIDI(req, res);
      return methodNotAllowed(res, 'POST');
    }
    if (pathname === '/api/scores/text') {
      if (method === 'POST') return handlers.importText(req, res);
      return methodNotAllowed(res, 'POST');
    }
    if (pathname === '/api/scores/generate') {
      if (method === 'POST') return handlers.generate(req, res);
      return methodNotAllowed(res, 'POST');
    }
    if (pathname === '/api/scores/demo') {
      if (method === 'POST') return handlers.importDemo(req, res);
      return methodNotAllowed(res, 'POST');
    }

    const mPlays = /^\/api\/scores\/([^/]+)\/plays$/.exec(pathname);
    if (mPlays) {
      if (method === 'POST') return handlers.addPlay(req, res, safelyDecode(mPlays[1]));
      return methodNotAllowed(res, 'POST');
    }
    const mItem = /^\/api\/scores\/([^/]+)$/.exec(pathname);
    if (mItem) {
      const idRaw = safelyDecode(mItem[1]);
      if (method === 'GET') return handlers.getScore(req, res, idRaw);
      if (method === 'DELETE') return handlers.deleteScore(req, res, idRaw);
      return methodNotAllowed(res, 'GET, DELETE');
    }
    if (pathname.startsWith('/api/')) {
      writeErr(res, 404, '接口不存在');
      return;
    }

    if (method !== 'GET' && method !== 'HEAD') {
      methodNotAllowed(res, 'GET, HEAD');
      return;
    }
    serveStatic(req, res, pathname, webRoot);
  }

  const server = http.createServer((req, res) => {
    const start = Date.now();
    let pathname = '';
    try {
      pathname = new URL(req.url, 'http://0.0.0.0').pathname;
    } catch (_) {
      pathname = req.url || '';
    }
    if (!pathname.startsWith('/assets/')) {
      res.on('finish', () => {
        console.log(`${req.method} ${pathname} ${Math.round(Date.now() - start)}ms`);
      });
    }
    handleRequest(req, res).catch((err) => {
      console.error('请求处理异常:', err);
      if (!res.headersSent) writeErr(res, 500, err.message || '服务器内部错误');
      else res.end();
    });
  });

  server.on('error', (err) => {
    console.error('监听失败: ' + err.message);
    process.exit(1);
  });

  server.listen(port, '0.0.0.0', () => {
    console.log('========================================');
    console.log('  可视化音符跳动系统 ScoreMotion (Node.js)');
    console.log(`  本机访问:   http://localhost:${port}`);
    console.log(`  局域网访问: http://${detectLANIP()}:${port}`);
    console.log(`  数据存储:   ${store.file ? store.file : '内存模式（不持久化）'}`);
    console.log('========================================');
  });

  let closing = false;
  const shutdown = () => {
    if (closing) return;
    closing = true;
    console.log('正在退出...');
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 3000).unref();
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main();
