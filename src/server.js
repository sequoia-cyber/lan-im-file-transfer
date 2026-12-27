import http from 'node:http';
import https from 'node:https';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { loadConfig } from './config.js';
import { loadIdentity, updateIdentityName } from './identity.js';
import { Store } from './store.js';
import { ensureCertificate } from './cert.js';
import { Discovery } from './discovery.js';
import { localAddresses } from './network.js';
import {
  readBody, readJson, sendJson, sendError, normalizeBaseUrl,
  httpsRequest, safeFilename, MIME_BY_EXT,
} from './http-utils.js';
import {
  createIncomingOffer, acceptIncoming, declineIncoming, cancelIncoming,
  receiveChunk, transferFileView, createTransferMessage, computeTotalChunks,
} from './transfers.js';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function createApp(config, identity, store, logger = console) {
  const devices = new Map();
  const sseClients = new Set();
  const publicDir = path.join(config.root, 'public');

  function infoPayload() {
    return {
      id: identity.id,
      name: identity.name,
      port: config.tlsPort,
      addresses: localAddresses(),
      version: '0.1.0',
    };
  }

  function publicDevice(device) {
    return {
      id: device.id,
      name: device.name,
      port: device.port,
      addresses: device.addresses,
      baseUrl: device.baseUrl,
      source: device.source,
      online: device.online,
      lastSeen: device.lastSeen,
    };
  }

  function upsertDevice(device, sourceAddress) {
    if (!device?.id) return null;
    const existing = devices.get(device.id) || {};
    const addresses = Array.isArray(device.addresses) ? device.addresses : [];
    const fallbackIp = sourceAddress && !sourceAddress.includes(':') ? sourceAddress : (addresses[0] || null);
    const baseUrl = existing.baseUrl || (fallbackIp ? `https://${fallbackIp}:${device.port || config.tlsPort}` : null);
    const updated = {
      id: device.id,
      name: device.name || existing.name || '未知设备',
      port: device.port || existing.port || config.tlsPort,
      addresses,
      baseUrl,
      source: existing.source || 'udp',
      online: true,
      lastSeen: new Date().toISOString(),
    };
    devices.set(device.id, updated);
    broadcastState();
    return updated;
  }

  function networkStatus() {
    const online = [...devices.values()].filter((item) => item.online);
    if (!online.length) {
      return { mode: 'standalone', label: '未发现设备 · 可手动输入 IP 连接', onlineCount: 0 };
    }
    return {
      mode: 'lan',
      label: `局域网直连 · ${online.length} 台设备在线`,
      onlineCount: online.length,
    };
  }

  function snapshot() {
    return {
      device: { ...infoPayload(), uiPort: config.port, tlsPort: config.tlsPort },
      devices: [...devices.values()].map(publicDevice),
      messages: store.messages,
      transfers: store.transfers.map(transferFileView),
      settings: store.settings,
      network: networkStatus(),
      config: {
        chunkSize: config.chunkSize,
        udpPort: config.udpPort,
        tlsPort: config.tlsPort,
      },
    };
  }

  function broadcast(event, data) {
    const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const client of sseClients) {
      try { client.write(payload); } catch { /* 客户端已断开 */ }
    }
  }

  function broadcastState() {
    broadcast('state', snapshot());
  }

  store.on('change', () => broadcastState());

  function findTarget(targetId) {
    return devices.get(targetId) || null;
  }

  async function handleTextMessage(req, res) {
    const body = await readJson(req);
    const senderHeaderId = req.headers['x-device-id'];

    // 远端设备发来的消息。
    if (!body.targetId) {
      const sender = body.sender || { id: senderHeaderId, name: '未知设备' };
      upsertDevice(sender, req.socket.remoteAddress);
      const message = {
        id: crypto.randomUUID(),
        conversationId: sender.id,
        senderId: sender.id,
        senderName: sender.name,
        direction: 'incoming',
        type: 'text',
        text: String(body.text || ''),
        status: 'received',
        createdAt: new Date().toISOString(),
      };
      store.addMessage(message);
      sendJson(res, 200, { ok: true, message });
      return;
    }

    const target = findTarget(body.targetId);
    if (!target?.baseUrl) {
      sendError(res, 404, '目标设备不在线或缺少连接地址');
      return;
    }

    const message = {
      id: crypto.randomUUID(),
      conversationId: target.id,
      senderId: identity.id,
      senderName: identity.name,
      direction: 'outgoing',
      type: 'text',
      text: String(body.text || ''),
      status: 'sending',
      createdAt: new Date().toISOString(),
    };
    store.addMessage(message);

    try {
      const response = await httpsRequest(target.baseUrl, 'POST', '/api/messages', {
        body: JSON.stringify({ text: message.text, sender: infoPayload() }),
        headers: { 'x-device-id': identity.id },
        timeoutMs: config.requestTimeoutMs,
      });
      if (response.status >= 400) {
        throw new Error(response.json?.error || `远端返回 ${response.status}`);
      }
      store.updateMessage(message.id, { status: 'sent' });
      sendJson(res, 200, { ok: true, message: store.messages.find((item) => item.id === message.id) });
    } catch (error) {
      store.updateMessage(message.id, { status: 'failed', error: error.message });
      sendError(res, 502, `消息发送失败: ${error.message}`);
    }
  }

  function startAcceptancePolling(transferId, target) {
    const startedAt = Date.now();
    const timer = setInterval(async () => {
      const transfer = store.getTransfer(transferId);
      if (!transfer || ['completed', 'declined', 'cancelled', 'error'].includes(transfer.status)) {
        clearInterval(timer);
        return;
      }
      if (Date.now() - startedAt > 5 * 60 * 1000) {
        clearInterval(timer);
        store.updateTransfer(transferId, { status: 'error', error: '等待对方确认超时' });
        return;
      }
      try {
        const response = await httpsRequest(target.baseUrl, 'GET', `/api/files/${transferId}/status`, {
          headers: { 'x-device-id': identity.id },
          timeoutMs: 5000,
        });
        if (response.status !== 200) return;
        const remote = response.json || {};
        if (['accepted', 'downloading', 'assembling', 'completed'].includes(remote.status)) {
          clearInterval(timer);
          store.updateTransfer(transferId, { status: remote.status === 'completed' ? 'completed' : 'accepted' });
        } else if (['declined', 'cancelled', 'error'].includes(remote.status)) {
          clearInterval(timer);
          store.updateTransfer(transferId, { status: remote.status, error: remote.error || '对方拒绝或取消了传输' });
        }
      } catch {
        // 轮询失败不立即终止，下一轮继续。
      }
    }, 1000);
  }

  async function handleOutgoingPrepare(req, res) {
    const body = await readJson(req);
    const target = findTarget(body.targetId);
    if (!target?.baseUrl) {
      sendError(res, 404, '目标设备不在线或缺少连接地址');
      return;
    }
    const file = body.file || {};
    if (!file.name || !file.size) {
      sendError(res, 400, '文件元数据不完整');
      return;
    }

    const id = file.transferId || crypto.randomUUID();
    const now = new Date().toISOString();
    const totalChunks = Number(file.totalChunks) || computeTotalChunks(file.size, config.chunkSize);
    const transfer = {
      id,
      direction: 'outgoing',
      targetId: target.id,
      targetName: target.name,
      targetBaseUrl: target.baseUrl,
      name: safeFilename(file.name),
      size: Number(file.size),
      mime: file.mime || 'application/octet-stream',
      kind: file.kind || 'file',
      duration: file.duration || null,
      totalChunks,
      chunkSize: Number(file.chunkSize) || config.chunkSize,
      status: 'pending',
      bytesSent: 0,
      receivedChunks: [],
      chunkSizes: {},
      createdAt: now,
      updatedAt: now,
      savedPath: null,
      savedName: null,
      error: null,
    };

    const message = createTransferMessage(store, {
      conversationId: target.id,
      senderId: identity.id,
      senderName: identity.name,
      direction: 'outgoing',
      kind: transfer.kind,
      file: { ...transfer, status: 'pending' },
      transferId: id,
      now,
    });
    transfer.messageId = message.id;
    store.addTransfer(transfer);

    try {
      const response = await httpsRequest(target.baseUrl, 'POST', '/api/files/offers', {
        body: JSON.stringify({
          transferId: id,
          sender: infoPayload(),
          file: {
            name: transfer.name,
            size: transfer.size,
            mime: transfer.mime,
            kind: transfer.kind,
            duration: transfer.duration,
            totalChunks,
            chunkSize: transfer.chunkSize,
          },
        }),
        headers: { 'x-device-id': identity.id },
        timeoutMs: config.requestTimeoutMs,
      });
      if (response.status >= 400) {
        throw new Error(response.json?.error || `远端返回 ${response.status}`);
      }
      const remote = response.json || {};
      if (remote.status === 'accepted') {
        store.updateTransfer(id, { status: 'accepted', updatedAt: new Date().toISOString() });
      } else {
        store.updateTransfer(id, { status: 'pending', updatedAt: new Date().toISOString() });
        startAcceptancePolling(id, target);
      }
      sendJson(res, 200, { ok: true, transfer: transferFileView(store.getTransfer(id)) });
    } catch (error) {
      store.updateTransfer(id, { status: 'error', error: error.message, updatedAt: new Date().toISOString() });
      store.updateMessage(message.id, {
        file: { ...transferFileView(store.getTransfer(id)), status: 'error', error: error.message },
      });
      sendError(res, 502, `创建文件传输失败: ${error.message}`);
    }
  }

  async function handleOutgoingChunk(req, res, id, index) {
    const transfer = store.getTransfer(id);
    if (!transfer || transfer.direction !== 'outgoing') {
      sendError(res, 404, '本地传输不存在');
      return;
    }
    if (transfer.status === 'pending') {
      sendError(res, 409, '等待对方确认接收');
      return;
    }
    if (!['accepted', 'uploading'].includes(transfer.status)) {
      sendError(res, 409, `当前状态不能上传: ${transfer.status}`);
      return;
    }
    if (!Number.isInteger(index) || index < 0 || index >= transfer.totalChunks) {
      sendError(res, 400, '分块序号无效');
      return;
    }

    const body = await readBody(req, { limit: transfer.chunkSize + 2 * 1024 * 1024 });
    const dir = path.join(config.outgoingDir, id);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `chunk-${String(index).padStart(8, '0')}`), body);

    const target = findTarget(transfer.targetId) || { baseUrl: transfer.targetBaseUrl };
    if (!target?.baseUrl) {
      sendError(res, 502, '目标设备地址缺失');
      return;
    }

    try {
      const sha256 = crypto.createHash('sha256').update(body).digest('hex');
      const response = await httpsRequest(target.baseUrl, 'PUT', `/api/files/${id}/chunks/${index}`, {
        body,
        headers: {
          'x-device-id': identity.id,
          'x-chunk-index': String(index),
          'x-chunk-sha256': sha256,
        },
        timeoutMs: 60000,
      });
      if (response.status === 409) {
        throw new Error(response.json?.error || '对方尚未接受传输');
      }
      if (response.status >= 400) {
        throw new Error(response.json?.error || `远端返回 ${response.status}`);
      }

      const received = new Set(transfer.receivedChunks);
      const chunkSizes = { ...(transfer.chunkSizes || {}) };
      if (!received.has(index)) {
        received.add(index);
        chunkSizes[index] = body.length;
      }
      const bytesSent = [...received].reduce((sum, chunkIndex) => sum + (chunkSizes[chunkIndex] || 0), 0);
      const remoteStatus = response.json?.status;
      const completed = remoteStatus === 'completed' || received.size === transfer.totalChunks;
      const updated = store.updateTransfer(id, {
        status: completed ? 'completed' : 'uploading',
        receivedChunks: [...received].sort((a, b) => a - b),
        chunkSizes,
        bytesSent: completed ? transfer.size : bytesSent,
        completedAt: completed ? new Date().toISOString() : null,
        updatedAt: new Date().toISOString(),
      });
      store.updateMessage(transfer.messageId, {
        file: {
          ...transferFileView(updated),
          status: updated.status,
          progress: updated.size ? updated.bytesSent / updated.size : 0,
        },
      });
      sendJson(res, 200, { ok: true, index, bytesSent: updated.bytesSent, status: updated.status });
    } catch (error) {
      store.updateTransfer(id, { status: 'error', error: error.message, updatedAt: new Date().toISOString() });
      sendError(res, 502, `分块上传失败: ${error.message}`);
    }
  }

  async function handleIncomingOffer(req, res) {
    const body = await readJson(req);
    const sender = body.sender || { id: req.headers['x-device-id'], name: '未知设备' };
    upsertDevice(sender, req.socket.remoteAddress);
    if (!body.file?.name || !body.file?.size) {
      sendError(res, 400, '文件元数据不完整');
      return;
    }
    const transfer = createIncomingOffer(store, config, {
      transferId: body.transferId,
      sender,
      file: body.file,
    });
    sendJson(res, 200, {
      ok: true,
      transferId: transfer.id,
      status: transfer.status,
      accepted: transfer.status === 'accepted',
      chunkSize: config.chunkSize,
    });
  }

  async function handleIncomingChunk(req, res, id, index) {
    const body = await readBody(req, { limit: config.chunkSize + 2 * 1024 * 1024 });
    const result = await receiveChunk(store, config, id, index, body);
    sendJson(res, 200, {
      ok: true,
      index,
      bytesReceived: result.transfer.bytesReceived,
      complete: result.transfer.status === 'completed',
      status: result.transfer.status,
    });
  }

  function serveStatic(req, res, pathname) {
    const publicRoot = path.resolve(publicDir);
    const relative = pathname === '/' ? 'index.html' : decodeURIComponent(pathname.replace(/^\/+/, ''));
    const filePath = path.resolve(publicRoot, relative);
    if (!filePath.startsWith(`${publicRoot}${path.sep}`) && filePath !== publicRoot) {
      sendError(res, 403, '禁止访问');
      return;
    }
    if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
      const indexFile = path.join(publicRoot, 'index.html');
      if (!fs.existsSync(indexFile)) {
        sendError(res, 404, '前端未构建');
        return;
      }
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      fs.createReadStream(indexFile).pipe(res);
      return;
    }
    const ext = path.extname(filePath).toLowerCase();
    res.writeHead(200, {
      'content-type': MIME_BY_EXT[ext] || 'application/octet-stream',
      'content-length': fs.statSync(filePath).size,
    });
    fs.createReadStream(filePath).pipe(res);
  }

  async function handleApi(req, res, pathname) {
    const method = req.method.toUpperCase();
    const query = new URL(req.url, 'http://localhost').searchParams;

    if (method === 'GET' && pathname === '/api/health') {
      sendJson(res, 200, { ok: true, device: identity.id, time: new Date().toISOString() });
      return;
    }

    if (method === 'GET' && pathname === '/api/info') {
      sendJson(res, 200, infoPayload());
      return;
    }

    if (method === 'GET' && pathname === '/api/state') {
      sendJson(res, 200, snapshot());
      return;
    }

    if (method === 'POST' && pathname === '/api/devices/manual') {
      const body = await readJson(req);
      const baseUrl = normalizeBaseUrl(body.address, config.tlsPort);
      const response = await httpsRequest(baseUrl, 'GET', '/api/info', { timeoutMs: 5000 });
      if (response.status !== 200 || !response.json?.id) {
        throw new Error(response.json?.error || '无法连接目标设备');
      }
      const device = upsertDevice(response.json, new URL(baseUrl).hostname);
      device.baseUrl = baseUrl;
      devices.set(device.id, device);
      broadcastState();
      sendJson(res, 200, { ok: true, device: publicDevice(device) });
      return;
    }

    let match = pathname.match(/^\/api\/devices\/([^/]+)$/);
    if (method === 'DELETE' && match) {
      devices.delete(match[1]);
      broadcastState();
      sendJson(res, 200, { ok: true });
      return;
    }

    if (method === 'POST' && pathname === '/api/messages') {
      await handleTextMessage(req, res);
      return;
    }

    if (method === 'POST' && pathname === '/api/outgoing/prepare') {
      await handleOutgoingPrepare(req, res);
      return;
    }

    match = pathname.match(/^\/api\/outgoing\/([^/]+)\/chunks\/(\d+)$/);
    if (method === 'PUT' && match) {
      await handleOutgoingChunk(req, res, match[1], Number(match[2]));
      return;
    }

    match = pathname.match(/^\/api\/outgoing\/([^/]+)$/);
    if (method === 'GET' && match) {
      const transfer = store.getTransfer(match[1]);
      if (!transfer) return sendError(res, 404, '传输不存在');
      sendJson(res, 200, transferFileView(transfer));
      return;
    }
    match = pathname.match(/^\/api\/outgoing\/([^/]+)\/cancel$/);
    if (method === 'POST' && match) {
      const transfer = store.getTransfer(match[1]);
      if (!transfer) return sendError(res, 404, '传输不存在');
      fs.rmSync(path.join(config.outgoingDir, transfer.id), { recursive: true, force: true });
      store.updateTransfer(transfer.id, { status: 'cancelled', updatedAt: new Date().toISOString() });
      if (transfer.targetBaseUrl) {
        httpsRequest(transfer.targetBaseUrl, 'POST', `/api/files/${transfer.id}/cancel`, {
          body: '{}', headers: { 'x-device-id': identity.id }, timeoutMs: 3000,
        }).catch(() => {});
      }
      sendJson(res, 200, { ok: true });
      return;
    }

    if (method === 'POST' && pathname === '/api/files/offers') {
      await handleIncomingOffer(req, res);
      return;
    }

    match = pathname.match(/^\/api\/files\/([^/]+)\/chunks\/(\d+)$/);
    if (method === 'PUT' && match) {
      await handleIncomingChunk(req, res, match[1], Number(match[2]));
      return;
    }

    match = pathname.match(/^\/api\/files\/([^/]+)\/status$/);
    if (method === 'GET' && match) {
      const transfer = store.getTransfer(match[1]);
      if (!transfer) return sendError(res, 404, '传输不存在');
      sendJson(res, 200, transferFileView(transfer));
      return;
    }

    match = pathname.match(/^\/api\/files\/([^/]+)\/(accept|decline|cancel)$/);
    if (method === 'POST' && match) {
      const [, id, action] = match;
      if (action === 'accept') acceptIncoming(store, id);
      if (action === 'decline') declineIncoming(store, config, id);
      if (action === 'cancel') cancelIncoming(store, config, id);
      sendJson(res, 200, { ok: true });
      return;
    }

    match = pathname.match(/^\/api\/files\/([^/]+)\/content$/);
    if (method === 'GET' && match) {
      const transfer = store.getTransfer(match[1]);
      if (!transfer || transfer.status !== 'completed' || !transfer.savedPath || !fs.existsSync(transfer.savedPath)) {
        sendError(res, 404, '文件尚未准备好');
        return;
      }
      const stat = fs.statSync(transfer.savedPath);
      res.writeHead(200, {
        'content-type': transfer.mime || 'application/octet-stream',
        'content-length': stat.size,
        'content-disposition': `${query.get('download') === '1' ? 'attachment' : 'inline'}; filename*=UTF-8''${encodeURIComponent(transfer.savedName || transfer.name)}`,
      });
      fs.createReadStream(transfer.savedPath).pipe(res);
      return;
    }

    if (method === 'POST' && pathname === '/api/settings') {
      const body = await readJson(req);
      if (typeof body.autoSave === 'boolean') store.updateSettings({ autoSave: body.autoSave });
      if (typeof body.deviceName === 'string' && body.deviceName.trim()) {
        updateIdentityName(config.dataDir, identity, body.deviceName);
      }
      broadcastState();
      sendJson(res, 200, { ok: true, settings: store.settings, device: infoPayload() });
      return;
    }

    sendError(res, 404, '接口不存在');
  }

  async function router(req, res) {
    try {
      const url = new URL(req.url, 'http://localhost');
      const pathname = url.pathname;

      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PUT,DELETE,OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type,X-Device-Id,X-Chunk-Index,X-Chunk-Sha256');
      res.setHeader('Access-Control-Max-Age', '86400');

      if (req.method === 'OPTIONS') {
        res.writeHead(204);
        res.end();
        return;
      }

      if (pathname === '/api/events' && req.method === 'GET') {
        res.writeHead(200, {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-cache',
          connection: 'keep-alive',
          'x-accel-buffering': 'no',
        });
        res.write(`event: state\ndata: ${JSON.stringify(snapshot())}\n\n`);
        sseClients.add(res);
        req.on('close', () => sseClients.delete(res));
        return;
      }

      if (pathname.startsWith('/api/')) {
        await handleApi(req, res, pathname);
        return;
      }

      if (req.method === 'GET' || req.method === 'HEAD') {
        serveStatic(req, res, pathname);
        return;
      }

      sendError(res, 405, '方法不允许');
    } catch (error) {
      logger.error?.(error);
      if (!res.headersSent) {
        sendError(res, error.statusCode || 500, error.message || '服务器内部错误');
      } else {
        res.end();
      }
    }
  }

  const httpServer = http.createServer(router);
  const httpsServer = https.createServer(ensureCertificate(config), router);
  let discovery = null;
  let cleanupTimer = null;

  function start() {
    return new Promise((resolve, reject) => {
      httpServer.once('error', reject);
      httpsServer.once('error', reject);
      httpServer.listen(config.port, '127.0.0.1', () => {
        httpsServer.listen(config.tlsPort, config.host, () => {
          cleanupTimer = setInterval(() => {
            const now = Date.now();
            let changed = false;
            for (const device of devices.values()) {
              if (device.online && now - new Date(device.lastSeen).getTime() > 15000) {
                device.online = false;
                changed = true;
              }
            }
            if (changed) broadcastState();
          }, 5000);
          resolve();
        });
      });
    });
  }

  function attachDiscovery() {
    if (!config.discoveryEnabled) return;
    discovery = new Discovery({ config, identity, logger });
    discovery.on('device', ({ device, sourceAddress }) => upsertDevice(device, sourceAddress));
    discovery.start();
  }

  async function stop() {
    if (cleanupTimer) clearInterval(cleanupTimer);
    discovery?.stop();
    await new Promise((resolve) => {
      httpServer.close(resolve);
      httpServer.closeAllConnections?.();
    });
    await new Promise((resolve) => {
      httpsServer.close(resolve);
      httpsServer.closeAllConnections?.();
    });
  }

  return {
    start, stop, attachDiscovery, router,
    get devices() { return devices; },
    snapshot,
  };
}

export async function startServer() {
  const config = loadConfig();
  const identity = loadIdentity(config.dataDir, config.deviceName);
  const store = new Store(config.dataDir);
  const app = createApp(config, identity, store);
  try {
    await app.start();
    app.attachDiscovery();
  } catch (error) {
    await app.stop().catch(() => {});
    throw error;
  }
  app.config = config;

  console.log(`[lan-chat] 设备名称: ${identity.name} (${identity.id})`);
  console.log(`[lan-chat] 本地界面: http://127.0.0.1:${config.port}`);
  console.log(`[lan-chat] 设备间 HTTPS: https://<本机IP>:${config.tlsPort}`);
  console.log(`[lan-chat] UDP 发现端口: ${config.udpPort}`);
  if (!config.discoveryEnabled) console.log('[lan-chat] 自动发现已禁用');

  return app;
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  startServer().catch((error) => {
    console.error(error);
    process.exit(1);
  });
}
