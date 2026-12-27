import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';

const MAX_MESSAGES = 1000;

function readJsonFile(file, fallback) {
  try {
    if (!fs.existsSync(file)) return fallback;
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

export class Store extends EventEmitter {
  constructor(dataDir) {
    super();
    this.dataDir = dataDir;
    this.messagesFile = path.join(dataDir, 'messages.json');
    this.transfersFile = path.join(dataDir, 'transfers.json');
    this.settingsFile = path.join(dataDir, 'settings.json');

    this.messages = readJsonFile(this.messagesFile, []);
    this.transfers = readJsonFile(this.transfersFile, []);
    this.settings = {
      autoSave: false,
      ...readJsonFile(this.settingsFile, {}),
    };
    this.saveTimer = null;
  }

  scheduleSave() {
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => this.save(), 250);
  }

  save() {
    fs.mkdirSync(this.dataDir, { recursive: true });
    fs.writeFileSync(this.messagesFile, JSON.stringify(this.messages.slice(-MAX_MESSAGES), null, 2));
    fs.writeFileSync(this.transfersFile, JSON.stringify(this.transfers.slice(-500), null, 2));
    fs.writeFileSync(this.settingsFile, JSON.stringify(this.settings, null, 2));
  }

  addMessage(message) {
    this.messages.push(message);
    if (this.messages.length > MAX_MESSAGES) this.messages = this.messages.slice(-MAX_MESSAGES);
    this.scheduleSave();
    this.emit('change', { type: 'message', message });
    return message;
  }

  updateMessage(id, patch) {
    const message = this.messages.find((item) => item.id === id);
    if (!message) return null;
    Object.assign(message, patch);
    this.scheduleSave();
    this.emit('change', { type: 'message', message });
    return message;
  }

  addTransfer(transfer) {
    this.transfers.push(transfer);
    this.scheduleSave();
    this.emit('change', { type: 'transfer', transfer });
    return transfer;
  }

  updateTransfer(id, patch) {
    const transfer = this.transfers.find((item) => item.id === id);
    if (!transfer) return null;
    Object.assign(transfer, patch);
    this.scheduleSave();
    this.emit('change', { type: 'transfer', transfer });
    return transfer;
  }

  getTransfer(id) {
    return this.transfers.find((item) => item.id === id);
  }

  updateSettings(patch) {
    Object.assign(this.settings, patch);
    this.scheduleSave();
    this.emit('change', { type: 'settings', settings: this.settings });
    return this.settings;
  }
}
