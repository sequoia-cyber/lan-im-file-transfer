const state = {
  peers: new Map(),
  messages: [],
  transfers: new Map(),
  selectedPeerId: null,
  selectedPeerAddress: null,
  sending: new Set(),
  recorder: null,
  recorderChunks: [],
  recordTimer: null,
  recordStartedAt: 0,
};

const $ = (id) => document.getElementById(id);
const els = {
  connectionState: $('connectionState'),
  localIp: $('localIp'),
  deviceName: $('deviceName'),
  localAddresses: $('localAddresses'),
  peerCount: $('peerCount'),
  peerList: $('peerList'),
  manualForm: $('manualPeerForm'),
  manualAddress: $('manualAddress'),
  chatTitle: $('chatTitle'),
  chatSubtitle: $('chatSubtitle'),
  messages: $('messages'),
  composer: $('composer'),
  messageInput: $('messageInput'),
  sendBtn: $('sendBtn'),
  attachBtn: $('attachBtn'),
  imageBtn: $('imageBtn'),
  fileBtn: $('fileBtn'),
  voiceBtn: $('voiceBtn'),
  fileInput: $('fileInput'),
  imageInput: $('imageInput'),
  refreshBtn: $('refreshBtn'),
  settingsBtn: $('settingsBtn'),
  settingsDialog: $('settingsDialog'),
  autoSaveToggle: $('autoSaveToggle'),
  toast: $('toast'),
};

function escapeHtml(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;').replaceAll("'", '&#039;');
}

function formatBytes(bytes) {
  const value = Number(bytes) || 0;
  if (value < 1024) return `${value} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let n = value / 1024;
  let i = 0;
  while (n >= 1024 && i < units.length - 1) { n /= 1024; i += 1; }
  return `${n.toFixed(n >= 100 ? 0 : 1)} ${units[i]}`;
}

function formatTime(iso) {
  const date = iso ? new Date(iso) : new Date();
  return date.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' });
}

function initials(name) {
  return String(name || '?').trim().slice(0, 1).toUpperCase();
}

function toast(message, duration = 2600) {
  els.toast.textContent = message;
  els.toast.hidden = false;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => { els.toast.hidden = true; }, duration);
}

async function api(path, options = {}) {
  const response = await fetch(path, {
    headers: options.body instanceof FormData ? {} : { 'content-type': 'application/json' },
    ...options,
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || `HTTP ${response.status}`);
  return data;
}

async function refreshStatus() {
  try {
    const status = await api('/api/status');
    els.connectionState.textContent = `已连接 · ${status.device.name}`;
    els.deviceName.textContent = status.device.name;
    const addresses = status.localAddresses || [];
    els.localIp.textContent = addresses[0]?.address || '127.0.0.1';
    els.localAddresses.textContent = addresses.length
      ? `局域网地址：${addresses.map((item) => item.address).join('、')}（端口 ${status.device.httpsPort}）`
      : '未检测到局域网地址';
    els.autoSaveToggle.checked = Boolean(status.settings?.autoSave);
  } catch (error) {
    els.connectionState.textContent = '本地服务未连接';
    console.error(error);
  }
}

async function refreshPeers() {
  const data = await api('/api/peers');
  state.peers = new Map((data.peers || []).map((peer) => [peer.id, peer]));
  renderPeers();
}

function renderPeers() {
  const peers = [...state.peers.values()].sort((a, b) => (b.lastSeen || '').localeCompare(a.lastSeen || ''));
  els.peerCount.textContent = String(peers.length);
  if (!peers.length) {
    els.peerList.innerHTML = '<div class="muted small">暂未发现设备。请确认双方在同一 WiFi，或手动输入 IP。</div>';
    return;
  }
  els.peerList.innerHTML = peers.map((peer) => `
    <button class="peer ${state.selectedPeerId === peer.id ? 'active' : ''}" data-id="${escapeHtml(peer.id)}" type="button">
      <span class="avatar">${escapeHtml(initials(peer.name))}</span>
      <span class="peer-info">
        <span class="peer-name">${escapeHtml(peer.name)}</span>
        <span class="peer-meta">${escapeHtml((peer.addresses || []).join('、') || peer.sourceAddress || '地址未知')}</span>
      </span>
      <span class="status-dot"></span>
    </button>`).join('');
  els.peerList.querySelectorAll('.peer').forEach((button) => {
    button.addEventListener('click', () => selectPeer(button.dataset.id));
  });
}

function selectPeer(id) {
  const peer = state.peers.get(id);
  if (!peer) return;
  state.selectedPeerId = id;
  state.selectedPeerAddress = peer.addresses?.[0] || peer.sourceAddress || null;
  els.chatTitle.textContent = peer.name;
  els.chatSubtitle.textContent = `${(peer.addresses || []).join('、') || peer.sourceAddress || ''} · 同一局域网可直接传输`;
  els.messageInput.disabled = false;
  els.sendBtn.disabled = false;
  els.attachBtn.disabled = false;
  els.imageBtn.disabled = false;
  els.fileBtn.disabled = false;
  els.voiceBtn.disabled = false;
  renderPeers();
  renderMessages();
  els.messageInput.focus();
}

async function refreshMessages() {
  const data = await api('/api/messages');
  state.messages = data.messages || [];
  renderMessages();
}

async function refreshTransfers() {
  const data = await api('/api/transfers');
  state.transfers = new Map((data.transfers || []).map((item) => [item.id, item]));
  renderMessages();
}

function messageForCurrent(message) {
  return message.conversationId === state.selectedPeerId || message.senderId === state.selectedPeerId;
}

function renderMessages() {
  if (!state.selectedPeerId) {
    els.messages.innerHTML = '<div class="empty">选择左侧设备后开始聊天。文本、图片、语音和文件均通过局域网直连传输。</div>';
    return;
  }
  const messages = state.messages.filter(messageForCurrent);
  if (!messages.length) {
    els.messages.innerHTML = '<div class="empty">还没有消息。发送第一条消息，或直接拖入图片/文件。</div>';
    return;
  }
  els.messages.innerHTML = messages.map(renderMessage).join('');
  els.messages.scrollTop = els.messages.scrollHeight;
}

function renderMessage(message) {
  const mine = message.direction === 'outgoing';
  const meta = `${escapeHtml(message.senderName || '我')} · ${formatTime(message.createdAt)}${message.status ? ` · ${escapeHtml(message.status)}` : ''}`;
  let body = '';
  if (message.type === 'text') {
    body = `<div class="bubble">${escapeHtml(message.text)}</div>`;
  } else if (message.file) {
    body = renderFileCard(message);
  } else {
    body = `<div class="bubble">${escapeHtml(message.text || '不支持的消息')}</div>`;
  }
  return `<div class="message ${mine ? 'outgoing' : 'incoming'}">${body}<div class="message-meta">${meta}</div></div>`;
}

function renderFileCard(message) {
  const file = message.file;
  const transfer = state.transfers.get(file.transferId || file.id) || file;
  const progress = Math.round((transfer.progress || 0) * 100);
  const isImage = file.kind === 'image' || file.mime?.startsWith('image/');
  const isVoice = file.kind === 'voice' || file.mime?.startsWith('audio/');
  let preview = '';
  if (transfer.status === 'completed' && transfer.url) {
    if (isImage) preview = `<img src="${escapeHtml(transfer.url)}" alt="${escapeHtml(file.name)}" loading="lazy" />`;
    else if (isVoice) preview = `<audio controls src="${escapeHtml(transfer.url)}"></audio>`;
  }
  const actions = [];
  if (transfer.direction === 'incoming' && transfer.status === 'offered') {
    actions.push(`<button data-action="accept" data-id="${escapeHtml(transfer.id)}">接收</button>`);
    actions.push(`<button class="danger" data-action="decline" data-id="${escapeHtml(transfer.id)}">拒绝</button>`);
  }
  if (transfer.direction === 'incoming' && ['accepted', 'downloading'].includes(transfer.status)) {
    actions.push(`<button class="danger" data-action="cancel" data-id="${escapeHtml(transfer.id)}">取消</button>`);
  }
  if (transfer.status === 'completed' && transfer.url) {
    actions.push(`<a href="${escapeHtml(transfer.url)}" download="${escapeHtml(transfer.savedName || file.name)}">下载/打开</a>`);
  }
  if (transfer.status === 'failed' || transfer.status === 'error') {
    actions.push(`<span class="muted small">${escapeHtml(transfer.error || '传输失败')}</span>`);
  }
  return `
    <div class="bubble media-bubble">
      ${preview}
      <div class="file-card">
        <div class="file-title">${escapeHtml(file.name || '文件')}</div>
        <div class="file-sub">${formatBytes(file.size)} · ${escapeHtml(file.status || transfer.status || '')} ${progress}%</div>
        <div class="progress"><span style="width:${progress}%"></span></div>
        <div class="file-actions">${actions.join('')}</div>
      </div>
    </div>`;
}

async function sendText(event) {
  event.preventDefault();
  const text = els.messageInput.value.trim();
  if (!text || !state.selectedPeerId) return;
  els.sendBtn.disabled = true;
  try {
    await api('/api/messages', {
      method: 'POST',
      body: JSON.stringify({ targetId: state.selectedPeerId, text }),
    });
    els.messageInput.value = '';
    autoResize();
    await refreshMessages();
  } catch (error) {
    toast(error.message);
  } finally {
    els.sendBtn.disabled = false;
  }
}

function autoResize() {
  els.messageInput.style.height = 'auto';
  els.messageInput.style.height = `${Math.min(120, els.messageInput.scrollHeight)}px`;
}

async function uploadFiles(files, kindOverride) {
  if (!state.selectedPeerId || !files?.length) return;
  for (const file of files) {
    const form = new FormData();
    form.append('file', file);
    form.append('targetId', state.selectedPeerId);
    if (state.selectedPeerAddress) form.append('targetAddress', state.selectedPeerAddress);
    if (kindOverride) form.append('kind', kindOverride);
    try {
      toast(`正在发送 ${file.name}`);
      await api('/api/files', { method: 'POST', body: form });
      await refreshMessages();
      await refreshTransfers();
    } catch (error) {
      toast(`${file.name} 发送失败：${error.message}`);
    }
  }
}

async function handleTransferAction(action, id) {
  try {
    await api(`/api/transfers/${id}/${action}`, { method: 'POST' });
    await refreshTransfers();
  } catch (error) {
    toast(error.message);
  }
}

async function startRecording() {
  if (!navigator.mediaDevices?.getUserMedia) {
    toast('当前浏览器不支持录音，或未获得麦克风权限');
    return;
  }
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    const mimeType = MediaRecorder.isTypeSupported('audio/webm;codecs=opus') ? 'audio/webm;codecs=opus' : '';
    state.recorder = new MediaRecorder(stream, mimeType ? { mimeType } : undefined);
    state.recorderChunks = [];
    state.recordStartedAt = Date.now();
    state.recorder.ondataavailable = (event) => {
      if (event.data.size) state.recorderChunks.push(event.data);
    };
    state.recorder.onstop = async () => {
      stream.getTracks().forEach((track) => track.stop());
      clearInterval(state.recordTimer);
      const duration = Math.round((Date.now() - state.recordStartedAt) / 1000);
      const blob = new Blob(state.recorderChunks, { type: state.recorder.mimeType || 'audio/webm' });
      const file = new File([blob], `voice-${new Date().toISOString().replace(/[:.]/g, '-')}.webm`, { type: blob.type });
      await uploadFiles([file], 'voice');
      els.voiceBtn.textContent = '语音';
      els.voiceBtn.classList.remove('danger');
    };
    state.recorder.start();
    els.voiceBtn.textContent = '停止 0s';
    els.voiceBtn.classList.add('danger');
    state.recordTimer = setInterval(() => {
      const seconds = Math.round((Date.now() - state.recordStartedAt) / 1000);
      els.voiceBtn.textContent = `停止 ${seconds}s`;
    }, 250);
  } catch (error) {
    toast(`无法录音：${error.message}`);
  }
}

function stopRecording() {
  if (state.recorder && state.recorder.state !== 'inactive') state.recorder.stop();
}

async function saveSettings() {
  await api('/api/settings', {
    method: 'POST',
    body: JSON.stringify({ autoSave: els.autoSaveToggle.checked }),
  });
  toast('设置已保存');
}

function setupEvents() {
  els.composer.addEventListener('submit', sendText);
  els.messageInput.addEventListener('input', autoResize);
  els.refreshBtn.addEventListener('click', async () => {
    await Promise.all([refreshStatus(), refreshPeers(), refreshMessages(), refreshTransfers()]);
    toast('已刷新');
  });
  els.manualForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    const address = els.manualAddress.value.trim();
    if (!address) return;
    try {
      await api('/api/peers', { method: 'POST', body: JSON.stringify({ address }) });
      els.manualAddress.value = '';
      await refreshPeers();
      toast('已添加或正在连接');
    } catch (error) {
      toast(error.message);
    }
  });
  els.imageBtn.addEventListener('click', () => els.imageInput.click());
  els.fileBtn.addEventListener('click', () => els.fileInput.click());
  els.attachBtn.addEventListener('click', () => els.fileInput.click());
  els.imageInput.addEventListener('change', () => uploadFiles(els.imageInput.files, 'image').finally(() => { els.imageInput.value = ''; }));
  els.fileInput.addEventListener('change', () => uploadFiles(els.fileInput.files).finally(() => { els.fileInput.value = ''; }));
  els.voiceBtn.addEventListener('click', () => {
    if (state.recorder?.state === 'recording') stopRecording();
    else startRecording();
  });
  els.messages.addEventListener('click', (event) => {
    const button = event.target.closest('button[data-action]');
    if (button) handleTransferAction(button.dataset.action, button.dataset.id);
  });
  els.settingsBtn.addEventListener('click', () => els.settingsDialog.showModal());
  els.autoSaveToggle.addEventListener('change', saveSettings);
  document.addEventListener('dragover', (event) => event.preventDefault());
  document.addEventListener('drop', (event) => {
    event.preventDefault();
    const files = [...(event.dataTransfer?.files || [])];
    if (files.length) uploadFiles(files);
  });
}

async function init() {
  setupEvents();
  await refreshStatus();
  await Promise.all([refreshPeers(), refreshMessages(), refreshTransfers()]);
  setInterval(() => {
    refreshStatus().catch(() => {});
    refreshPeers().catch(() => {});
    refreshMessages().catch(() => {});
    refreshTransfers().catch(() => {});
  }, 3000);
}

init().catch((error) => toast(error.message));
