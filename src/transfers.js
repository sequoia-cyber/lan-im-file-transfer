import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { createHash } from 'node:crypto';
import { safeFilename, uniqueFilename } from './http-utils.js';

export function computeTotalChunks(size, chunkSize) {
  return Math.max(1, Math.ceil(Number(size || 0) / Number(chunkSize || 1)));
}

export function createTransferMessage(store, {
  conversationId, senderId, senderName, direction, kind, file, transferId, now = new Date().toISOString(),
}) {
  const messageType = kind === 'image' ? 'image' : kind === 'voice' ? 'voice' : 'file';
  const message = {
    id: crypto.randomUUID(),
    conversationId,
    senderId,
    senderName,
    direction,
    type: messageType,
    text: '',
    createdAt: now,
    file: {
      transferId,
      name: file.name,
      size: file.size,
      mime: file.mime,
      kind,
      duration: file.duration || null,
      status: file.status,
      progress: 0,
      url: null,
    },
  };
  store.addMessage(message);
  return message;
}

export function createIncomingOffer(store, config, { transferId, sender, file }) {
  const id = transferId || crypto.randomUUID();
  const existing = store.getTransfer(id);
  if (existing) return existing;

  const now = new Date().toISOString();
  const autoSave = Boolean(store.settings.autoSave);
  const totalChunks = Number(file.totalChunks) || computeTotalChunks(file.size, config.chunkSize);
  const transfer = {
    id,
    direction: 'incoming',
    senderId: sender.id,
    senderName: sender.name,
    name: safeFilename(file.name),
    size: Number(file.size) || 0,
    mime: file.mime || 'application/octet-stream',
    kind: file.kind || 'file',
    duration: file.duration || null,
    totalChunks,
    chunkSize: Number(file.chunkSize) || config.chunkSize,
    status: autoSave ? 'accepted' : 'offered',
    bytesReceived: 0,
    receivedChunks: [],
    chunkSizes: {},
    createdAt: now,
    updatedAt: now,
    savedPath: null,
    savedName: null,
    error: null,
  };

  const message = createTransferMessage(store, {
    conversationId: sender.id,
    senderId: sender.id,
    senderName: sender.name,
    direction: 'incoming',
    kind: transfer.kind,
    file: { ...transfer, status: transfer.status },
    transferId: id,
    now,
  });
  transfer.messageId = message.id;
  store.addTransfer(transfer);
  return transfer;
}

export function acceptIncoming(store, id) {
  const transfer = store.getTransfer(id);
  if (!transfer || transfer.direction !== 'incoming') return null;
  if (transfer.status !== 'offered') return transfer;
  const updated = store.updateTransfer(id, { status: 'accepted', updatedAt: new Date().toISOString() });
  store.updateMessage(transfer.messageId, {
    file: { ...transferFileView(updated), status: 'accepted', progress: 0 },
  });
  return updated;
}

export function declineIncoming(store, config, id) {
  const transfer = store.getTransfer(id);
  if (!transfer || transfer.direction !== 'incoming') return null;
  removePartial(config, id);
  const updated = store.updateTransfer(id, { status: 'declined', updatedAt: new Date().toISOString() });
  store.updateMessage(transfer.messageId, {
    file: { ...transferFileView(updated), status: 'declined' },
  });
  return updated;
}

export function cancelIncoming(store, config, id) {
  const transfer = store.getTransfer(id);
  if (!transfer || transfer.direction !== 'incoming') return null;
  removePartial(config, id);
  const updated = store.updateTransfer(id, { status: 'cancelled', updatedAt: new Date().toISOString() });
  store.updateMessage(transfer.messageId, {
    file: { ...transferFileView(updated), status: 'cancelled' },
  });
  return updated;
}

function removePartial(config, id) {
  const dir = path.join(config.partialDir, id);
  fs.rmSync(dir, { recursive: true, force: true });
}

export async function receiveChunk(store, config, id, index, body) {
  const transfer = store.getTransfer(id);
  if (!transfer || transfer.direction !== 'incoming') {
    const error = new Error('传输不存在');
    error.statusCode = 404;
    throw error;
  }
  if (!['accepted', 'downloading'].includes(transfer.status)) {
    const error = new Error(`当前状态不能接收分块: ${transfer.status}`);
    error.statusCode = 409;
    throw error;
  }
  if (!Number.isInteger(index) || index < 0 || index >= transfer.totalChunks) {
    const error = new Error('分块序号无效');
    error.statusCode = 400;
    throw error;
  }

  const dir = path.join(config.partialDir, id);
  fs.mkdirSync(dir, { recursive: true });
  const chunkFile = path.join(dir, `chunk-${String(index).padStart(8, '0')}`);

  if (fs.existsSync(chunkFile) && fs.statSync(chunkFile).size === body.length) {
    // 幂等：断点续传时重复块直接确认。
  } else {
    fs.writeFileSync(chunkFile, body);
  }

  const received = new Set(transfer.receivedChunks);
  const chunkSizes = { ...(transfer.chunkSizes || {}) };
  if (!received.has(index)) {
    received.add(index);
    chunkSizes[index] = body.length;
  }

  const bytesReceived = [...received].reduce((sum, chunkIndex) => sum + (chunkSizes[chunkIndex] || 0), 0);
  const complete = received.size === transfer.totalChunks;
  const updated = store.updateTransfer(id, {
    status: complete ? 'assembling' : 'downloading',
    receivedChunks: [...received].sort((a, b) => a - b),
    chunkSizes,
    bytesReceived,
    updatedAt: new Date().toISOString(),
  });
  store.updateMessage(transfer.messageId, {
    file: { ...transferFileView(updated), status: updated.status, progress: bytesReceived / Math.max(1, transfer.size) },
  });

  if (complete) {
    await assembleTransfer(store, config, updated);
  }
  return { transfer: store.getTransfer(id), duplicate: false };
}

export async function assembleTransfer(store, config, transfer) {
  const dir = path.join(config.partialDir, transfer.id);
  const finalName = uniqueFilename(config.downloadDir, transfer.name);
  const finalPath = path.join(config.downloadDir, finalName);
  const hash = createHash('sha256');

  try {
    fs.mkdirSync(config.downloadDir, { recursive: true });
    const output = fs.createWriteStream(finalPath);
    for (let i = 0; i < transfer.totalChunks; i += 1) {
      const chunkFile = path.join(dir, `chunk-${String(i).padStart(8, '0')}`);
      const input = fs.createReadStream(chunkFile);
      input.on('data', (chunk) => hash.update(chunk));
      await pipeline(input, output, { end: false });
    }
    await new Promise((resolve, reject) => output.end(resolve));

    const stat = fs.statSync(finalPath);
    if (stat.size !== transfer.size) {
      throw new Error(`文件大小不一致: 期望 ${transfer.size}, 实际 ${stat.size}`);
    }

    const updated = store.updateTransfer(transfer.id, {
      status: 'completed',
      bytesReceived: stat.size,
      savedPath: finalPath,
      savedName: finalName,
      sha256: hash.digest('hex'),
      completedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });
    store.updateMessage(transfer.messageId, {
      file: {
        ...transferFileView(updated),
        status: 'completed',
        progress: 1,
        url: `/api/files/${transfer.id}/content`,
      },
    });
    fs.rmSync(dir, { recursive: true, force: true });
    return updated;
  } catch (error) {
    store.updateTransfer(transfer.id, {
      status: 'error',
      error: error.message,
      updatedAt: new Date().toISOString(),
    });
    store.updateMessage(transfer.messageId, {
      file: { ...transferFileView(store.getTransfer(transfer.id)), status: 'error', error: error.message },
    });
    throw error;
  }
}

export function transferFileView(transfer) {
  if (!transfer) return null;
  return {
    id: transfer.id,
    transferId: transfer.id,
    direction: transfer.direction,
    targetId: transfer.targetId,
    targetName: transfer.targetName,
    name: transfer.name,
    size: transfer.size,
    mime: transfer.mime,
    kind: transfer.kind,
    duration: transfer.duration,
    status: transfer.status,
    progress: transfer.size ? Math.min(1, transfer.bytesReceived / transfer.size) : 0,
    bytesReceived: transfer.bytesReceived,
    totalChunks: transfer.totalChunks,
    receivedChunks: transfer.receivedChunks,
    url: transfer.status === 'completed' ? `/api/files/${transfer.id}/content` : null,
    savedName: transfer.savedName,
    error: transfer.error,
  };
}
