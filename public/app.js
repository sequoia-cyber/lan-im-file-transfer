const $ = (selector) => document.querySelector(selector);

// 手机/PWA 或 Capacitor 中可连接到运行 Node 服务的主机；普通浏览器同源时为空。
const API_BASE = (localStorage.getItem('lanChat.serverUrl') || '').replace(/\/+$/, '');
const seenMessageIds = new Set();
let sseConnection = null;

function assetUrl(url) {
  if (!url) return '';
  if (/^https?:\/\//i.test(url)) return url;
  return `${API_BASE}${url.startsWith('/') ? url : `/${url}`}`;
}

const state = {
  device: null,
  devices: [],
  messages: [],
  transfers: [],
  settings: {},
  network: { label: '正在检测网络…', onlineCount: 0 },
  config: { chunkSize: 4 * 1024 * 1024 },
};
const currentPeerId = { value: null };
const previewUrls = new Map();
let toastTimer = null;
let mediaStream = null;
let mediaRecorder = null;
let recordStartedAt = 0;
let recordTimer = null;

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (char) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[char]));
}

function formatBytes(bytes) {
  const value = Number(bytes) || 0;
  if (value < 1024) return `${value} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let result = value / 1024;
  let index = 0;
  while (result >= 1024 && index < units.length - 1) {
    result /= 1024;
    index += 1;
  }
  return `${result.toFixed(result >= 100 ? 0 : 1)} ${units[index]}`;
}

function initials(name) {
  return String(name || '?').trim().slice(0, 2).toUpperCase();
}

function timeLabel(iso) {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' });
}

function toast(message) {
  const el = $('#toast');
  el.textContent = message;
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.hidden = true; }, 2600);
}

async function api(path, options = {}) {
  const response = await fetch(`${API_BASE}${path}`, {
    ...options,
    headers: { 'content-type': 'application/json', ...(options.headers || {}) },
  });
  const text = await response.text();
  const data = text ? JSON.parse(text) : {};
  if (!response.ok) throw new Error(data.error || `请求失败 (${response.status})`);
  return data;
}

function statusText(status) {
  return {
    offered: '等待对方确认接收',
    pending: '等待对方确认接收',
    accepted: '已接受，等待传输',
    downloading: '正在接收',
    uploading: '正在发送',
    assembling: '正在组装文件',
    completed: '已完成',
    declined: '对方已拒绝',
    cancelled: '已取消',
    error: '传输失败',
  }[status] || status;
}

function renderNetwork() {
  const dot = $('#network-dot');
  dot.className = `status-dot ${state.network.onlineCount > 0 ? 'online' : 'offline'}`;
  $('#network-label').textContent = state.network.label || '网络状态未知';
  const addresses = state.device?.addresses || [];
  $('#local-addresses').textContent = addresses.length
    ? `本机 IP：${addresses.join('、')}`
    : '本机地址尚未就绪';
}

function renderDevices() {
  $('#device-count').textContent = state.devices.length;
  const list = $('#device-list');
  if (!state.devices.length) {
    list.innerHTML = '<li class="device-empty">暂无设备，可手动输入对方 IP。</li>';
    return;
  }
  list.innerHTML = state.devices.map((device) => {
    const host = (() => {
      try { return new URL(device.baseUrl).host; } catch { return device.baseUrl || '地址未知'; }
    })();
    return `
      <li>
        <button class="device-item ${currentPeerId.value === device.id ? 'active' : ''}" data-device-id="${escapeHtml(device.id)}" type="button">
          <span class="device-avatar">${escapeHtml(initials(device.name))}</span>
          <span class="device-meta">
            <strong>${escapeHtml(device.name)}</strong>
            <small>${escapeHtml(host)} · ${device.online ? '在线' : '离线'}</small>
          </span>
          <span class="device-state ${device.online ? '' : 'offline'}"></span>
        </button>
      </li>`;
  }).join('');
}

function fileCardHtml(message, file) {
  const progress = Math.max(0, Math.min(1, Number(file.progress) || 0));
  const percent = Math.round(progress * 100);
  const icon = file.kind === 'image' ? 'IMG' : file.kind === 'voice' ? 'AUD' : 'FILE';
  const actions = [];

  if (file.status === 'offered' && message.direction === 'incoming') {
    actions.push(`<button class="primary" data-action="accept" data-id="${escapeHtml(file.transferId)}" type="button">接受</button>`);
    actions.push(`<button class="danger" data-action="decline" data-id="${escapeHtml(file.transferId)}" type="button">拒绝</button>`);
  }
  if (['pending', 'uploading', 'accepted'].includes(file.status) && message.direction === 'outgoing') {
    actions.push(`<button class="secondary" data-action="cancel-out" data-id="${escapeHtml(file.transferId)}" type="button">取消</button>`);
  }
  if (file.status === 'completed' && file.url) {
    actions.push(`<a class="primary" href="${escapeHtml(assetUrl(file.url))}?download=1" download>保存</a>`);
  }

  return `
    <div class="file-card">
      <div class="file-head">
        <span class="file-icon">${icon}</span>
        <div style="min-width:0">
          <div class="file-name">${escapeHtml(file.name)}</div>
          <div class="file-meta">${formatBytes(file.size)}${file.duration ? ` · ${Math.round(file.duration)} 秒` : ''}</div>
        </div>
      </div>
      <div class="progress-track"><div class="progress-bar" style="width:${percent}%"></div></div>
      <div class="file-status">${escapeHtml(statusText(file.status))} · ${percent}%</div>
      ${actions.length ? `<div class="file-actions">${actions.join('')}</div>` : ''}
    </div>`;
}

function messageContentHtml(message) {
  const file = message.file;
  if (message.type === 'text' || !file) {
    return `<div class="message-text">${escapeHtml(message.text)}</div>`;
  }

  const previewUrl = previewUrls.get(message.id);
  const mediaUrl = assetUrl(file.url) || previewUrl;

  if (file.kind === 'image' && mediaUrl && file.status === 'completed') {
    return `<img data-lightbox="${escapeHtml(mediaUrl)}" src="${escapeHtml(mediaUrl)}" alt="${escapeHtml(file.name)}" />`;
  }
  if (file.kind === 'voice' && mediaUrl && file.status === 'completed') {
    return `<audio controls preload="none" playsinline src="${escapeHtml(mediaUrl)}"></audio>`;
  }
  if (file.kind === 'image' && previewUrl && ['uploading', 'pending', 'accepted'].includes(file.status)) {
    return `<img src="${escapeHtml(previewUrl)}" alt="${escapeHtml(file.name)}" />`;
  }
  if (file.kind === 'voice' && previewUrl && ['uploading', 'pending', 'accepted'].includes(file.status)) {
    return `<audio controls playsinline src="${escapeHtml(previewUrl)}"></audio>`;
  }
  return fileCardHtml(message, file);
}

function renderMessages() {
  const container = $('#messages');
  const peer = state.devices.find((device) => device.id === currentPeerId.value);
  $('#peer-name').textContent = peer ? peer.name : '选择一台设备';
  $('#peer-status').textContent = peer
    ? `${peer.baseUrl ? new URL(peer.baseUrl).host : '地址未知'} · ${peer.online ? '在线' : '离线'}`
    : '同一 WiFi 或子网内的设备会自动出现';

  if (!currentPeerId.value) {
    container.innerHTML = `
      <div class="empty-chat">
        <strong>从左侧选择一台设备开始聊天</strong>
        <span>如果没有自动发现，可手动输入对方 IP。图片和文件会按原文件传输，不做压缩。</span>
      </div>`;
    return;
  }

  const messages = state.messages.filter((item) => item.conversationId === currentPeerId.value);
  if (!messages.length) {
    container.innerHTML = `<div class="empty-chat"><strong>还没有消息</strong><span>发送第一条文本、图片、语音或文件吧。</span></div>`;
    return;
  }

  const nearBottom = container.scrollHeight - container.scrollTop - container.clientHeight < 120;
  container.innerHTML = messages.map((message) => {
    const mine = message.direction === 'outgoing';
    const imageBubble = message.type === 'image' && message.file?.status === 'completed';
    const voiceBubble = message.type === 'voice' && message.file?.status === 'completed';
    const bubbleClass = `bubble ${imageBubble ? 'image-bubble' : ''} ${voiceBubble ? 'audio-bubble' : ''}`;
    return `
      <div class="message-row ${mine ? 'mine' : 'incoming'}">
        <span class="message-avatar">${escapeHtml(initials(message.senderName))}</span>
        <div class="${bubbleClass}">
          ${!mine ? `<div class="message-sender">${escapeHtml(message.senderName)}</div>` : ''}
          ${messageContentHtml(message)}
          <div class="message-time">${timeLabel(message.createdAt)}</div>
          ${message.status === 'failed' ? `<div class="message-error">${escapeHtml(message.error || '发送失败')}</div>` : ''}
        </div>
      </div>`;
  }).join('');

  if (nearBottom) container.scrollTop = container.scrollHeight;
}

function renderSettings() {
  $('#auto-save').checked = Boolean(state.settings.autoSave);
  if (document.activeElement !== $('#device-name')) {
    $('#device-name').value = state.device?.name || '';
  }
}

function renderAll() {
  renderNetwork();
  renderDevices();
  renderMessages();
  renderSettings();
}

async function sendText() {
  const input = $('#text-input');
  const text = input.value.trim();
  if (!text) return;
  if (!currentPeerId.value) {
    toast('请先选择一台设备');
    return;
  }
  input.value = '';
  input.style.height = 'auto';
  try {
    await api('/api/messages', {
      method: 'POST',
      body: JSON.stringify({ targetId: currentPeerId.value, text }),
    });
  } catch (error) {
    toast(error.message);
    input.value = text;
  }
}

async function waitTransfer(id, acceptedStatuses, badStatuses) {
  while (true) {
    const transfer = await api(`/api/outgoing/${id}`);
    if (acceptedStatuses.includes(transfer.status)) return transfer;
    if (badStatuses.includes(transfer.status)) {
      throw new Error(transfer.error || `传输状态为 ${transfer.status}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 700));
  }
}

async function uploadChunks(file, transfer) {
  const chunkSize = state.config.chunkSize || 4 * 1024 * 1024;
  const totalChunks = Math.ceil(file.size / chunkSize);
  for (let index = 0; index < totalChunks; index += 1) {
    const current = await api(`/api/outgoing/${transfer.id}`);
    if (['declined', 'cancelled', 'error'].includes(current.status)) {
      throw new Error(current.error || '传输已终止');
    }
    if (current.receivedChunks?.includes(index)) continue;

    const start = index * chunkSize;
    const end = Math.min(file.size, start + chunkSize);
    const chunk = file.slice(start, end);
    const response = await fetch(`/api/outgoing/${transfer.id}/chunks/${index}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/octet-stream' },
      body: chunk,
    });
    if (!response.ok) {
      const data = await response.json().catch(() => ({}));
      throw new Error(data.error || `分块 ${index + 1} 上传失败`);
    }
  }
}

async function sendFile(file, kind = 'file', duration = null) {
  if (!currentPeerId.value) {
    toast('请先选择一台设备');
    return;
  }
  const chunkSize = state.config.chunkSize || 4 * 1024 * 1024;
  const meta = {
    name: file.name,
    size: file.size,
    mime: file.type || 'application/octet-stream',
    kind,
    duration,
    totalChunks: Math.ceil(file.size / chunkSize),
    chunkSize,
  };

  try {
    const prepared = await api('/api/outgoing/prepare', {
      method: 'POST',
      body: JSON.stringify({ targetId: currentPeerId.value, file: meta }),
    });
    const messageId = prepared.transfer.messageId;
    if (messageId) previewUrls.set(messageId, URL.createObjectURL(file));

    let transfer = prepared.transfer;
    if (transfer.status === 'pending') {
      transfer = await waitTransfer(
        transfer.id,
        ['accepted', 'uploading', 'completed'],
        ['declined', 'cancelled', 'error'],
      );
    }
    await uploadChunks(file, transfer);
    toast('文件已发送');
  } catch (error) {
    toast(error.message);
  }
}

async function startRecording() {
  if (!navigator.mediaDevices?.getUserMedia) {
    toast('当前浏览器不支持录音，请使用最新版 Chrome/Edge');
    return;
  }
  try {
    mediaStream = await navigator.mediaDevices.getUserMedia({ audio: true });
    const mimeType = MediaRecorder.isTypeSupported('audio/webm;codecs=opus')
      ? 'audio/webm;codecs=opus'
      : MediaRecorder.isTypeSupported('audio/mp4')
        ? 'audio/mp4'
        : '';
    mediaRecorder = mimeType ? new MediaRecorder(mediaStream, { mimeType }) : new MediaRecorder(mediaStream);
    const chunks = [];
    recordStartedAt = Date.now();

    mediaRecorder.ondataavailable = (event) => {
      if (event.data.size) chunks.push(event.data);
    };
    mediaRecorder.onstop = () => {
      const duration = (Date.now() - recordStartedAt) / 1000;
      const actualMime = mediaRecorder.mimeType || mimeType || 'audio/webm';
      const ext = actualMime.includes('mp4') ? 'm4a' : 'webm';
      const blob = new Blob(chunks, { type: actualMime });
      const file = new File([blob], `voice-${new Date().toISOString().replace(/[:.]/g, '-')}.${ext}`, {
        type: actualMime,
      });
      mediaStream?.getTracks().forEach((track) => track.stop());
      mediaStream = null;
      clearInterval(recordTimer);
      $('#voice-btn').classList.remove('recording');
      $('#voice-btn').textContent = '语音';
      sendFile(file, 'voice', duration);
    };

    mediaRecorder.start();
    $('#voice-btn').classList.add('recording');
    $('#voice-btn').textContent = '停止 0s';
    recordTimer = setInterval(() => {
      const seconds = Math.round((Date.now() - recordStartedAt) / 1000);
      $('#voice-btn').textContent = `停止 ${seconds}s`;
    }, 500);
  } catch (error) {
    mediaStream?.getTracks().forEach((track) => track.stop());
    toast(`无法开始录音：${error.message}`);
  }
}

function showIncomingNotification(message) {
  if (!('Notification' in window) || Notification.permission !== 'granted' || document.visibilityState === 'visible') return;
  const body = message.type === 'text'
    ? message.text
    : message.type === 'image'
      ? '收到一张图片'
      : message.type === 'voice'
        ? '收到一条语音'
        : `收到文件：${message.file?.name || ''}`;
  try {
    new Notification(message.senderName || '局域网通信台', {
      body,
      icon: assetUrl('/icon-192.png'),
    });
  } catch (error) {
    console.warn('通知显示失败', error);
  }
}

function applyState(nextState) {
  const isInitial = seenMessageIds.size === 0;
  for (const message of nextState.messages || []) {
    if (!seenMessageIds.has(message.id)) {
      if (!isInitial && message.direction === 'incoming') showIncomingNotification(message);
      seenMessageIds.add(message.id);
    }
  }
  state = nextState;
  renderAll();
}

function connectSse() {
  if (sseConnection) sseConnection.close();
  sseConnection = new EventSource(`${API_BASE}/api/events`);
  sseConnection.addEventListener('state', (event) => {
    try {
      applyState(JSON.parse(event.data));
    } catch (error) {
      console.error(error);
    }
  });
  sseConnection.onerror = () => {
    // EventSource 会自动重连；回到前台时若连接已关闭则主动重建。
  };
}

async function requestNotificationPermission() {
  if (!('Notification' in window)) {
    toast('当前浏览器不支持系统通知');
    return;
  }
  if (Notification.permission === 'granted') {
    toast('通知权限已开启');
    return;
  }
  const permission = await Notification.requestPermission();
  toast(permission === 'granted' ? '通知权限已开启' : '未获得通知权限');
}

function bindEvents() {
  $('#manual-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    const input = $('#manual-address');
    const address = input.value.trim();
    if (!address) return;
    try {
      const result = await api('/api/devices/manual', {
        method: 'POST',
        body: JSON.stringify({ address }),
      });
      currentPeerId.value = result.device.id;
      input.value = '';
      $('#sidebar').classList.remove('open');
      toast('已连接设备');
    } catch (error) {
      toast(error.message);
    }
  });

  $('#device-list').addEventListener('click', (event) => {
    const button = event.target.closest('[data-device-id]');
    if (!button) return;
    currentPeerId.value = button.dataset.deviceId;
    $('#sidebar').classList.remove('open');
    renderMessages();
    renderDevices();
  });

  $('#send-btn').addEventListener('click', sendText);
  $('#text-input').addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      sendText();
    }
  });
  $('#text-input').addEventListener('input', (event) => {
    event.target.style.height = 'auto';
    event.target.style.height = `${Math.min(event.target.scrollHeight, 120)}px`;
  });

  $('#image-btn').addEventListener('click', () => $('#image-input').click());
  $('#file-btn').addEventListener('click', () => $('#file-input').click());
  $('#image-input').addEventListener('change', (event) => {
    [...event.target.files].forEach((file) => sendFile(file, 'image'));
    event.target.value = '';
  });
  $('#file-input').addEventListener('change', (event) => {
    [...event.target.files].forEach((file) => sendFile(file, 'file'));
    event.target.value = '';
  });

  $('#voice-btn').addEventListener('click', () => {
    if (mediaRecorder?.state === 'recording') mediaRecorder.stop();
    else startRecording();
  });

  $('#messages').addEventListener('click', async (event) => {
    const lightbox = event.target.closest('[data-lightbox]');
    if (lightbox) {
      $('#lightbox-image').src = lightbox.dataset.lightbox;
      $('#lightbox').hidden = false;
      return;
    }

    const button = event.target.closest('button[data-action]');
    if (!button) return;
    const id = button.dataset.id;
    const action = button.dataset.action;
    try {
      if (action === 'accept') await api(`/api/files/${id}/accept`, { method: 'POST' });
      if (action === 'decline') await api(`/api/files/${id}/decline`, { method: 'POST' });
      if (action === 'cancel-out') await api(`/api/outgoing/${id}/cancel`, { method: 'POST' });
    } catch (error) {
      toast(error.message);
    }
  });

  $('#lightbox').addEventListener('click', () => {
    $('#lightbox').hidden = true;
    $('#lightbox-image').src = '';
  });

  $('#auto-save').addEventListener('change', async (event) => {
    try {
      await api('/api/settings', {
        method: 'POST',
        body: JSON.stringify({ autoSave: event.target.checked }),
      });
    } catch (error) {
      toast(error.message);
      event.target.checked = !event.target.checked;
    }
  });

  $('#save-name').addEventListener('click', async () => {
    const name = $('#device-name').value.trim();
    if (!name) return toast('名称不能为空');
    try {
      await api('/api/settings', { method: 'POST', body: JSON.stringify({ deviceName: name }) });
      toast('名称已保存');
    } catch (error) {
      toast(error.message);
    }
  });

  $('#mobile-toggle').addEventListener('click', () => $('#sidebar').classList.toggle('open'));

  $('#save-server').addEventListener('click', () => {
    const input = $('#server-url');
    const value = input.value.trim();
    if (!value) {
      localStorage.removeItem('lanChat.serverUrl');
      location.reload();
      return;
    }
    try {
      const url = new URL(/^https?:\/\//i.test(value) ? value : `https://${value}`);
      if (!['http:', 'https:'].includes(url.protocol)) throw new Error('仅支持 http/https');
      localStorage.setItem('lanChat.serverUrl', url.origin);
      location.reload();
    } catch (error) {
      toast(`主机地址无效：${error.message}`);
    }
  });

  $('#notify-btn').addEventListener('click', requestNotificationPermission);

  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && sseConnection?.readyState === EventSource.CLOSED) connectSse();
  });

  let dragDepth = 0;
  document.addEventListener('dragenter', (event) => {
    event.preventDefault();
    dragDepth += 1;
    $('#dropzone').hidden = false;
  });
  document.addEventListener('dragover', (event) => event.preventDefault());
  document.addEventListener('dragleave', (event) => {
    event.preventDefault();
    dragDepth = Math.max(0, dragDepth - 1);
    if (!dragDepth) $('#dropzone').hidden = true;
  });
  document.addEventListener('drop', (event) => {
    event.preventDefault();
    dragDepth = 0;
    $('#dropzone').hidden = true;
    [...(event.dataTransfer?.files || [])].forEach((file) => {
      const kind = file.type.startsWith('image/') ? 'image' : 'file';
      sendFile(file, kind);
    });
  });
}

async function init() {
  bindEvents();
  $('#server-url').value = API_BASE;
  try {
    const initial = await api('/api/state');
    applyState(initial);
  } catch (error) {
    toast(`加载状态失败：${error.message}`);
  }
  connectSse();

  if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost')) {
    navigator.serviceWorker.register('/sw.js').catch((error) => {
      console.warn('Service Worker 注册失败', error);
    });
  }
}

init();
