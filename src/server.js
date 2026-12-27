import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import { createReadStream, statSync } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import { EventEmitter } from 'node:events';
import { ensureCertificate } from './cert.js';
import { loadConfig } from './config.js';
import { Discovery } from './discovery.js';
import { Store } from './store.js';
import {
  MIME_BY_EXT,
  formatBytes,
  normalizeBaseUrl,
  readBody,
  readJson,
  safeFilename,
  sendError,
  sendJson,
  uniqueFilename,
} from './http-utils.js';
import {
  acceptIncoming,
  createIncomingOffer,
  createTransferMessage,
  declineIncoming,
  cancelIncoming,
  computeTotalChunks,
  receiveChunk,
  transferFileView,
} from './transfers.js';

const PUBLIC_DIR = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..', 'public');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
};

export class LanChatServer extends EventEmitter {
  constructor(options = {}) {
    super();
    this.config = options.config || loadConfig(options.env);
    this.identity = options.identity;
    if (!this.identity) throw new Error('identity 必须提供');
    this.store = options.store || new Store(this.config.dataDir);
    this.discovery = new Discovery({ config: this.config, identity: this.identity });
    this.peers = new Map();
    this.outgoing = new Map();
    this.httpsServer = null;
    this.httpServer = null;
    this.startedAt = null;
    this.discovery.on('device', (event) => this.handleDiscovery(event));
  }

  get deviceInfo() {
    return {
      id: this.identity.id,
      name: this.identity.name,
      addresses: this.discovery ? undefined : [],
      httpPort: this.config.port,
      httpsPort: this.config.tlsPort,
      udpPort: this.config.udpPort,
      version: '0.1.0',
    };
  }

  start() {
    const cert = ensureCertificate(this.config);
    this.httpsServer = https.createServer(cert, (req, res) => this.handleHttps(req, res));
    this.httpServer = http.createServer((req, res) => this.handleLocalHttp(req, res));

    return new Promise((resolve, reject) => {
      this.httpsServer.once('error', reject);
      this.httpServer.once('error', reject);
      this.httpsServer.listen(this.config.tlsPort, this.config.host, () => {
        this.httpServer.listen(this.config.port, '127.0.0.1', () => {
          this.startedAt = new Date().toISOString();
          this.discovery.start();
          resolve(this.status());
        });
      });
    });
  }

  async stop() {
    this.discovery.stop();
    await Promise.all([
      new Promise((resolve) => this.httpsServer?.close(resolve)),
      new Promise((resolve) => this.httpServer?.close(resolve)),
    ]);
    this.httpsServer = null;
    this.httpServer = null;
  }

  status() {
    return {
      ok: true,
      startedAt: this.startedAt,
      device: {
        id: this.identity.id,
        name: this.identity.name,
        httpPort: this.config.port,
        httpsPort: this.config.tlsPort,
        udpPort: this.config.udpPort,
        addresses: [...new Set([
          ...this.peers.values().flatMap((peer) => peer.addresses || []),
        ])],
      },
      localAddresses: this.discovery ? this.getLocalAddresses() : [],
      settings: this.store.settings,
      counts: {
        messages: this.store.messages.length,
        transfers: this.store.transfers.length,
        peers: this.peers.size,
      },
    };
  }

  getLocalAddresses() {
    try {
      const { localInterfaces } = await import('./network.js');
      return localInterfaces();
    } catch {
      return [];
    }
  }

  handleDiscovery(event) {
    const { device, sourceAddress } = event;
    if (!device?.id || device.id === this.identity.id) return;
    const addresses = [...new Set([...(device.addresses || []), sourceAddress].filter(Boolean))];
    const existing = this.peers.get(device.id);
    const peer = {
      id: device.id,
      name: device.name || '未知设备',
      port: device.port || this.config.tlsPort,
      addresses,
      sourceAddress,
      lastSeen: new Date().toISOString(),
      online: true,
      version: device.version || 'unknown',
      manual: existing?.manual || false,
    };
    this.peers.set(device.id, peer);
    this.emit('peer', peer);
  }

  upsertManualPeer(input) {
    const id = input.id || crypto.randomUUID();
    const addresses = [...new Set((input.addresses || [input.address]).filter(Boolean))];
    const peer = {
      id,
      name: input.name || '手动添加的设备',
      port: Number(input.port) || this.config.tlsPort,
      addresses,
      sourceAddress: addresses[0],
      lastSeen: new Date().toISOString(),
      online: true,
      version: 'manual',
      manual: true,
    };
    this.peers.set(id, peer);
    this.emit('peer', peer);
    return peer;
  }

  async handleLocalHttp(req, res) {
    try {
      const url = new URL(req.url, 'http://127.0.0.1');
      if (req.method === 'GET' && url.pathname === '/api/status') {
        return sendJson(res, 200, this.status());
      }
      if (req.method === 'GET' && url.pathname === '/api/peers') {
        return sendJson(res, 200, { peers: [...this.peers.values()] });
      }
      if (req.method === 'GET' && url.pathname === '/api/messages') {
        return sendJson(res, 200, { messages: this.store.messages });
      }
      if (req.method === 'GET' && url.pathname === '/api/transfers') {
        return sendJson(res, 200, { transfers: this.store.transfers.map(transferFileView) });
      }
      if (req.method === 'GET' && url.pathname === '/api/settings') {
        return sendJson(res, 200, { settings: this.store.settings });
      }
      if (req.method === 'POST' && url.pathname === '/api/peers') {
        const body = await readJson(req);
        if (!body.address) return sendError(res, 400, '请填写设备 IP 或地址');
        const normalized = normalizeBaseUrl(body.address, this.config.tlsPort);
        const peer = this.upsertManualPeer({
          id: body.id,
          name: body.name,
          address: new URL(normalized).hostname,
          addresses: [new URL(normalized).hostname],
          port: body.port || new URL(normalized).port || this.config.tlsPort,
        });
        return sendJson(res, 200, { ok: true, peer });
      }
      if (req.method === 'POST' && url.pathname === '/api/settings') {
        const body = await readJson(req);
        const settings = this.store.updateSettings({
          autoSave: Boolean(body.autoSave),
        });
        return sendJson(res, 200, { ok: true, settings });
      }
      if (req.method === 'POST' && url.pathname === '/api/messages') {
        const body = await readJson(req);
        return this.sendTextFromLocal(body, res);
      }
      if (req.method === 'POST' && url.pathname === '/api/files') {
        return this.uploadFileFromLocal(req, res);
      }
      if (req.method === 'POST' && url.pathname.startsWith('/api/transfers/')) {
        return this.handleTransferAction(req, res, url);
      }
      if (req.method === 'GET' && url.pathname.startsWith('/api/files/')) {
        return this.handleFileContent(req, res, url);
      }
      if (req.method === 'GET') return this.serveStatic(url.pathname, res);
      return sendError(res, 405, '方法不允许');
    } catch (error) {
      return sendError(res, error.statusCode || 500, error.message);
    }
  }

  async handleHttps(req, res) {
    try {
      const url = new URL(req.url, 'https://lan-chat.local');
      if (req.method === 'GET' && url.pathname === '/api/hello') {
        return sendJson(res, 200, { ok: true, device: this.deviceInfo, serverTime: new Date().toISOString() });
      }
      if (req.method === 'POST' && url.pathname === '/api/messages') {
        const body = await readJson(req);
        return this.receiveRemoteMessage(body, res);
      }
      if (req.method === 'POST' && url.pathname === '/api/files/offer') {
        const body = await readJson(req, 8 * 1024 * 1024);
        return this.receiveFileOffer(body, res);
      }
      if (req.method === 'POST' && url.pathname.startsWith('/api/files/')) {
        return this.receiveChunk(req, res, url);
      }
      if (req.method === 'POST' && url.pathname.startsWith('/api/transfers/')) {
        return this.handleRemoteTransferAction(req, res, url);
      }
      return sendError(res, 404, '接口不存在');
    } catch (error) {
      return sendError(res, error.statusCode || 500, error.message);
    }
  }

  async sendTextFromLocal(body, res) {
    const peer = this.resolvePeer(body.targetId, body.targetAddress);
    if (!peer) return sendError(res, 404, '目标设备不在线，请先发现或手动添加');
    const text = String(body.text || '').trim();
    if (!text) return sendError(res, 400, '消息不能为空');
    const message = {
      id: crypto.randomUUID(),
      conversationId: peer.id,
      senderId: this.identity.id,
      senderName: this.identity.name,
      direction: 'outgoing',
      type: 'text',
      text,
      createdAt: new Date().toISOString(),
      status: 'sending',
    };
    this.store.addMessage(message);
    try {
      await this.postToPeer(peer, '/api/messages', {
        type: 'text',
        sender: this.deviceInfo,
        text,
        sentAt: message.createdAt,
      });
      this.store.updateMessage(message.id, { status: 'sent' });
      return sendJson(res, 200, { ok: true, message: this.store.messages.find((m) => m.id === message.id) });
    } catch (error) {
      this.store.updateMessage(message.id, { status: 'failed', error: error.message });
      return sendError(res, 502, `发送失败：${error.message}`);
    }
  }

  async uploadFileFromLocal(req, res) {
    const contentType = req.headers['content-type'] || '';
    if (!contentType.includes('multipart/form-data')) {
      return sendError(res, 400, '请使用 multipart/form-data 上传文件');
    }
    const boundary = this.getBoundary(contentType);
    if (!boundary) return sendError(res, 400, '缺少 multipart boundary');
    const body = await readBody(req, { limit: 20 * 1024 * 1024 * 1024 });
    const parts = this.parseMultipart(body, boundary);
    const fields = {};
    let filePart = null;
    for (const part of parts) {
      if (part.filename) filePart = part;
      else fields[part.name] = part.content.toString('utf8');
    }
    if (!filePart) return sendError(res, 400, '未找到文件');
    const peer = this.resolvePeer(fields.targetId, fields.targetAddress);
    if (!peer) return sendError(res, 404, '目标设备不在线，请先发现或手动添加');

    const kind = fields.kind || this.guessKind(filePart.filename, filePart.contentType);
    const size = filePart.content.length;
    const totalChunks = computeTotalChunks(size, this.config.chunkSize);
    const transferId = crypto.randomUUID();
    const now = new Date().toISOString();
    const message = createTransferMessage(this.store, {
      conversationId: peer.id,
      senderId: this.identity.id,
      senderName: this.identity.name,
      direction: 'outgoing',
      kind,
      transferId,
      file: {
        name: filePart.filename,
        size,
        mime: filePart.contentType || 'application/octet-stream',
        duration: fields.duration ? Number(fields.duration) : null,
        status: 'sending',
      },
      now,
    });
    const transfer = {
      id: transferId,
      direction: 'outgoing',
      targetId: peer.id,
      targetName: peer.name,
      name: safeFilename(filePart.filename),
      size,
      mime: filePart.contentType || 'application/octet-stream',
      kind,
      duration: fields.duration ? Number(fields.duration) : null,
      totalChunks,
      chunkSize: this.config.chunkSize,
      status: 'sending',
      bytesSent: 0,
      createdAt: now,
      updatedAt: now,
      messageId: message.id,
    };
    this.store.addTransfer(transfer);

    try {
      await this.postToPeer(peer, '/api/files/offer', {
        transferId,
        sender: this.deviceInfo,
        file: {
          name: transfer.name,
          size,
          mime: transfer.mime,
          kind,
          duration: transfer.duration,
          totalChunks,
          chunkSize: this.config.chunkSize,
        },
      });

      for (let index = 0; index < totalChunks; index += 1) {
        const start = index * this.config.chunkSize;
        const chunk = filePart.content.subarray(start, Math.min(size, start + this.config.chunkSize));
        await this.postChunk(peer, transferId, index, chunk);
        transfer.bytesSent = Math.min(size, start + chunk.length);
        this.store.updateTransfer(transferId, { bytesSent: transfer.bytesSent, updatedAt: new Date().toISOString() });
        this.store.updateMessage(message.id, {
          file: { ...transferFileView(this.store.getTransfer(transferId)), status: 'sending' },
        });
      }

      this.store.updateTransfer(transferId, { status: 'completed', updatedAt: new Date().toISOString() });
      this.store.updateMessage(message.id, {
        file: { ...transferFileView(this.store.getTransfer(transferId)), status: 'completed' },
      });
      return sendJson(res, 200, { ok: true, transferId, messageId: message.id });
    } catch (error) {
      this.store.updateTransfer(transferId, { status: 'failed', error: error.message });
      this.store.updateMessage(message.id, {
        file: { ...transferFileView(this.store.getTransfer(transferId)), status: 'failed', error: error.message },
      });
      return sendError(res, 502, `文件发送失败：${error.message}`);
    }
  }

  async receiveRemoteMessage(body, res) {
    const sender = body.sender || {};
    if (!sender.id) return sendError(res, 400, '缺少发送方信息');
    this.rememberSender(sender);
    if (body.type === 'text') {
      const message = {
        id: crypto.randomUUID(),
        conversationId: sender.id,
        senderId: sender.id,
        senderName: sender.name || '未知设备',
        direction: 'incoming',
        type: 'text',
        text: String(body.text || ''),
        createdAt: body.sentAt || new Date().toISOString(),
        status: 'received',
      };
      this.store.addMessage(message);
      return sendJson(res, 200, { ok: true });
    }
    return sendError(res, 400, '暂不支持的消息类型');
  }

  async receiveFileOffer(body, res) {
    const sender = body.sender || {};
    const file = body.file || {};
    if (!sender.id || !file.name || !file.size) return sendError(res, 400, '文件要约不完整');
    this.rememberSender(sender);
    const transfer = createIncomingOffer(this.store, this.config, {
      transferId: body.transferId,
      sender,
      file,
    });
    return sendJson(res, 200, {
      ok: true,
      transferId: transfer.id,
      status: transfer.status,
      autoSave: this.store.settings.autoSave,
    });
  }

  async receiveChunk(req, res, url) {
    const match = url.pathname.match(/^\/api\/files\/([^/]+)\/chunks\/(\d+)$/);
    if (!match) return sendError(res, 404, '分块接口不存在');
    const [, transferId, indexText] = match;
    const index = Number(indexText);
    const body = await readBody(req, { limit: this.config.chunkSize + 1024 * 1024 });
    const result = await receiveChunk(this.store, this.config, transferId, index, body);
    return sendJson(res, 200, { ok: true, index, status: result.transfer.status });
  }

  async handleTransferAction(req, res, url) {
    const match = url.pathname.match(/^\/api\/transfers\/([^/]+)\/(accept|decline|cancel)$/);
    if (!match) return sendError(res, 404, '操作不存在');
    const [, id, action] = match;
    const transfer = this.store.getTransfer(id);
    if (!transfer) return sendError(res, 404, '传输不存在');

    if (action === 'accept') {
      const updated = acceptIncoming(this.store, id);
      return sendJson(res, 200, { ok: true, transfer: transferFileView(updated) });
    }
    if (action === 'decline') {
      const updated = declineIncoming(this.store, this.config, id);
      await this.notifyRemoteAction(transfer, 'decline');
      return sendJson(res, 200, { ok: true, transfer: transferFileView(updated) });
    }
    const updated = cancelIncoming(this.store, this.config, id);
    await this.notifyRemoteAction(transfer, 'cancel');
    return sendJson(res, 200, { ok: true, transfer: transferFileView(updated) });
  }

  async handleRemoteTransferAction(req, res, url) {
    const match = url.pathname.match(/^\/api\/transfers\/([^/]+)\/(decline|cancel|progress)$/);
    if (!match) return sendError(res, 404, '操作不存在');
    const [, id, action] = match;
    const transfer = this.store.getTransfer(id);
    if (!transfer || transfer.direction !== 'outgoing') return sendError(res, 404, '传输不存在');
    if (action === 'decline') {
      this.store.updateTransfer(id, { status: 'declined', error: '对方拒绝接收' });
      this.store.updateMessage(transfer.messageId, {
        file: { ...transferFileView(this.store.getTransfer(id)), status: 'declined' },
      });
    } else if (action === 'cancel') {
      this.store.updateTransfer(id, { status: 'cancelled', error: '对方取消接收' });
      this.store.updateMessage(transfer.messageId, {
        file: { ...transferFileView(this.store.getTransfer(id)), status: 'cancelled' },
      });
    }
    return sendJson(res, 200, { ok: true });
  }

  async notifyRemoteAction(transfer, action) {
    if (transfer.direction !== 'incoming') return;
    const peer = this.peers.get(transfer.senderId);
    if (!peer) return;
    try {
      await this.postToPeer(peer, `/api/transfers/${transfer.id}/${action}`, {});
    } catch {
      // 通知失败不影响本地状态。
    }
  }

  async handleFileContent(req, res, url) {
    const match = url.pathname.match(/^\/api\/files\/([^/]+)\/content$/);
    if (!match) return sendError(res, 404, '文件不存在');
    const transfer = this.store.getTransfer(match[1]);
    if (!transfer || transfer.direction !== 'incoming' || transfer.status !== 'completed' || !transfer.savedPath) {
      return sendError(res, 404, '文件尚未完成');
    }
    if (!fs.existsSync(transfer.savedPath)) return sendError(res, 404, '文件已被移动或删除');
    const stat = statSync(transfer.savedPath);
    res.writeHead(200, {
      'content-type': transfer.mime || 'application/octet-stream',
      'content-length': stat.size,
      'content-disposition': `attachment; filename*=UTF-8''${encodeURIComponent(transfer.savedName || transfer.name)}`,
    });
    createReadStream(transfer.savedPath).pipe(res);
  }

  resolvePeer(targetId, targetAddress) {
    if (targetId && this.peers.has(targetId)) return this.peers.get(targetId);
    if (targetAddress) {
      const normalized = normalizeBaseUrl(targetAddress, this.config.tlsPort);
      const host = new URL(normalized).hostname;
      for (const peer of this.peers.values()) {
        if (peer.addresses?.includes(host) || peer.sourceAddress === host) return peer;
      }
      return this.upsertManualPeer({
        id: targetId || crypto.randomUUID(),
        name: host,
        address: host,
        addresses: [host],
        port: new URL(normalized).port || this.config.tlsPort,
      });
    }
    return null;
  }

  rememberSender(sender) {
    const existing = this.peers.get(sender.id) || {
      id: sender.id,
      name: sender.name || '未知设备',
      port: sender.port || this.config.tlsPort,
      addresses: [],
      lastSeen: null,
      online: true,
      version: sender.version || 'unknown',
      manual: false,
    };
    existing.name = sender.name || existing.name;
    existing.port = sender.port || existing.port;
    existing.lastSeen = new Date().toISOString();
    existing.online = true;
    this.peers.set(sender.id, existing);
  }

  async postToPeer(peer, requestPath, body) {
    const errors = [];
    for (const address of peer.addresses || [peer.sourceAddress]) {
      if (!address) continue;
      const base = normalizeBaseUrl(`https://${address}:${peer.port || this.config.tlsPort}`, this.config.tlsPort);
      try {
        const { httpsRequest } = await import('./http-utils.js');
        const result = await httpsRequest(base, 'POST', requestPath, {
          body: JSON.stringify(body),
          headers: { 'content-type': 'application/json' },
          timeoutMs: this.config.requestTimeoutMs,
        });
        if (result.status >= 200 && result.status < 300) return result.json;
        errors.push(`${address}: HTTP ${result.status}`);
      } catch (error) {
        errors.push(`${address}: ${error.message}`);
      }
    }
    throw new Error(errors.join('；') || '没有可用地址');
  }

  async postChunk(peer, transferId, index, chunk) {
    const errors = [];
    for (const address of peer.addresses || [peer.sourceAddress]) {
      if (!address) continue;
      const base = normalizeBaseUrl(`https://${address}:${peer.port || this.config.tlsPort}`, this.config.tlsPort);
      try {
        const { httpsRequest } = await import('./http-utils.js');
        const result = await httpsRequest(base, 'POST', `/api/files/${transferId}/chunks/${index}`, {
          body: chunk,
          headers: { 'content-type': 'application/octet-stream' },
          timeoutMs: Math.max(30000, this.config.requestTimeoutMs),
        });
        if (result.status >= 200 && result.status < 300) return result.json;
        errors.push(`${address}: HTTP ${result.status}`);
      } catch (error) {
        errors.push(`${address}: ${error.message}`);
      }
    }
    throw new Error(errors.join('；') || '没有可用地址');
  }

  getBoundary(contentType) {
    const match = contentType.match(/boundary=(?:"([^"]+)"|([^;]+))/i);
    return match ? (match[1] || match[2]).trim() : null;
  }

  parseMultipart(buffer, boundary) {
    const delimiter = Buffer.from(`--${boundary}`);
    const parts = [];
    let start = buffer.indexOf(delimiter);
    if (start < 0) return parts;
    start += delimiter.length;
    while (true) {
      if (buffer[start] === 0x2d && buffer[start + 1] === 0x2d) break;
      if (buffer[start] === 0x0d && buffer[start + 1] === 0x0a) start += 2;
      const next = buffer.indexOf(delimiter, start);
      if (next < 0) break;
      const section = buffer.subarray(start, next);
      const headerEnd = section.indexOf(Buffer.from('\r\n\r\n'));
      if (headerEnd >= 0) {
        const headerText = section.subarray(0, headerEnd).toString('utf8');
        const content = section.subarray(headerEnd + 4);
        const disposition = /content-disposition:\s*form-data;\s*name="([^"]+)"(?:;\s*filename="([^"]*)")?/i.exec(headerText);
        const typeMatch = /content-type:\s*([^\r\n]+)/i.exec(headerText);
        if (disposition) {
          parts.push({
            name: disposition[1],
            filename: disposition[2] || null,
            contentType: typeMatch ? typeMatch[1].trim() : 'application/octet-stream',
            content: content.subarray(0, content.length - 2),
          });
        }
      }
      start = next + delimiter.length;
    }
    return parts;
  }

  guessKind(filename, mime) {
    if (mime.startsWith('image/') || /\.(jpe?g|png|gif|webp|bmp|svg)$/i.test(filename)) return 'image';
    if (mime.startsWith('audio/') || /\.(mp3|m4a|aac|wav|ogg|webm)$/i.test(filename)) return 'voice';
    return 'file';
  }

  serveStatic(requestPath, res) {
    let relative = decodeURIComponent(requestPath.split('?')[0]);
    if (relative === '/') relative = '/index.html';
    const filePath = path.resolve(PUBLIC_DIR, `.${relative}`);
    if (!filePath.startsWith(PUBLIC_DIR)) return sendError(res, 403, '禁止访问');
    if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
      const fallback = path.join(PUBLIC_DIR, 'index.html');
      res.writeHead(200, { 'content-type': MIME['.html'] });
      return createReadStream(fallback).pipe(res);
    }
    const ext = path.extname(filePath).toLowerCase();
    res.writeHead(200, { 'content-type': MIME[ext] || 'application/octet-stream' });
    createReadStream(filePath).pipe(res);
  }
}

export { formatBytes };
