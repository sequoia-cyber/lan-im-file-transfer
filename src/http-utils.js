import http from 'node:http';
import https from 'node:https';
import fs from 'node:fs';
import path from 'node:path';
import { Buffer } from 'node:buffer';

export function readBody(req, { limit = 16 * 1024 * 1024 } = {}) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(new Error(`请求体超过 ${limit} 字节限制`));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

export async function readJson(req, limit = 2 * 1024 * 1024) {
  const body = await readBody(req, { limit });
  if (!body.length) return {};
  return JSON.parse(body.toString('utf8'));
}

export function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
  });
  res.end(body);
}

export function sendError(res, status, message) {
  sendJson(res, status, { ok: false, error: message });
}

export function normalizeBaseUrl(input, defaultPort) {
  if (!input) throw new Error('IP 或地址不能为空');
  let value = String(input).trim();
  if (!/^https?:\/\//i.test(value)) value = `https://${value}`;
  const url = new URL(value);
  if (!['https:', 'http:'].includes(url.protocol)) throw new Error('仅支持 http/https 地址');
  if (!url.port && defaultPort && url.protocol === 'https:') url.port = String(defaultPort);
  return url.origin;
}

export function httpsRequest(baseUrl, method, requestPath, {
  body,
  headers = {},
  timeoutMs = 15000,
} = {}) {
  return new Promise((resolve, reject) => {
    const url = new URL(requestPath, baseUrl);
    const payload = body === undefined ? null : Buffer.isBuffer(body) ? body : Buffer.from(String(body));
    const reqHeaders = { ...headers };
    if (payload) reqHeaders['content-length'] = payload.length;

    const transport = url.protocol === 'http:' ? http : https;
    const req = transport.request({
      protocol: url.protocol,
      hostname: url.hostname,
      port: url.port,
      path: `${url.pathname}${url.search}`,
      method,
      headers: reqHeaders,
      rejectUnauthorized: false, // 局域网自签名证书；设备身份与网络信任在后续版本加强。
      timeout: timeoutMs,
    }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        const raw = Buffer.concat(chunks);
        let json;
        const contentType = res.headers['content-type'] || '';
        if (contentType.includes('application/json') && raw.length) {
          try { json = JSON.parse(raw.toString('utf8')); } catch { json = undefined; }
        }
        resolve({ status: res.statusCode, headers: res.headers, body: raw, json });
      });
    });

    req.on('timeout', () => {
      req.destroy(new Error('请求超时'));
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

export function safeFilename(name, fallback = 'file') {
  const base = String(name || fallback)
    .split(/[\\/]/).pop()
    .replace(/[\x00-\x1f]/g, '')
    .replace(/[<>"|?*]/g, '_')
    .trim()
    .slice(0, 180) || fallback;
  return base;
}

export function uniqueFilename(directory, filename) {
  const ext = path.extname(filename);
  const stem = path.basename(filename, ext);
  let candidate = filename;
  let index = 1;
  while (fs.existsSync(path.join(directory, candidate))) {
    candidate = `${stem} (${index})${ext}`;
    index += 1;
  }
  return candidate;
}

export function formatBytes(bytes) {
  const value = Number(bytes) || 0;
  if (value < 1024) return `${value} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let n = value / 1024;
  let i = 0;
  while (n >= 1024 && i < units.length - 1) { n /= 1024; i += 1; }
  return `${n.toFixed(n >= 100 ? 0 : 1)} ${units[i]}`;
}

export const MIME_BY_EXT = {
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png',
  '.gif': 'image/gif', '.webp': 'image/webp', '.svg': 'image/svg+xml',
  '.bmp': 'image/bmp', '.mp3': 'audio/mpeg', '.m4a': 'audio/mp4',
  '.aac': 'audio/aac', '.wav': 'audio/wav', '.ogg': 'audio/ogg',
  '.webm': 'audio/webm', '.mp4': 'video/mp4', '.txt': 'text/plain; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.pdf': 'application/pdf',
  '.zip': 'application/zip',
};
