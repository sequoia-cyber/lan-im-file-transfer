const { app, BrowserWindow, Tray, Menu, shell, dialog } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const { spawn } = require('node:child_process');
const { loadConfig } = require('../src/config.js');
const { loadIdentity } = require('../src/identity.js');
const { LanChatServer } = require('../src/server.js');

const singleInstance = app.requestSingleInstanceLock();
if (!singleInstance) {
  app.quit();
  process.exit(0);
}

let mainWindow = null;
let tray = null;
let server = null;
let serverProcess = null;
let isQuitting = false;

function userDataPath() {
  return app.getPath('userData');
}

function ensurePortFree(port) {
  return new Promise((resolve) => {
    const tester = require('node:net').createServer();
    tester.once('error', () => resolve(false));
    tester.once('listening', () => tester.close(() => resolve(true)));
    tester.listen(port, '127.0.0.1');
  });
}

async function startBuiltInService() {
  const dataDir = path.join(userDataPath(), 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  const config = loadConfig({
    ...process.env,
    LAN_CHAT_DATA_DIR: dataDir,
    LAN_CHAT_DOWNLOAD_DIR: path.join(app.getPath('downloads'), 'LanChat'),
    LAN_CHAT_HOST: '0.0.0.0',
  });
  const identity = loadIdentity(config.dataDir, config.deviceName);

  try {
    server = new LanChatServer({ config, identity });
    await server.start();
    return config;
  } catch (error) {
    if (error.code === 'EADDRINUSE') {
      const free = await ensurePortFree(config.port);
      if (!free) {
        dialog.showErrorBox('端口被占用', `本地界面端口 ${config.port} 已被其他程序占用，请关闭后重试。`);
      }
    }
    throw error;
  }
}

function createWindow(config) {
  mainWindow = new BrowserWindow({
    width: 1180,
    height: 780,
    minWidth: 760,
    minHeight: 560,
    show: false,
    title: '局域网通信台',
    icon: path.join(__dirname, '..', 'build', 'icon.png'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  mainWindow.loadURL(`http://127.0.0.1:${config.port}/`);
  mainWindow.once('ready-to-show', () => mainWindow.show());
  mainWindow.on('close', (event) => {
    if (!isQuitting) {
      event.preventDefault();
      mainWindow.hide();
    }
  });
  mainWindow.on('closed', () => { mainWindow = null; });
}

function createTray() {
  const iconPath = path.join(__dirname, '..', 'build', 'icon.png');
  tray = new Tray(iconPath);
  const menu = Menu.buildFromTemplate([
    { label: '打开界面', click: showWindow },
    { label: '退出', click: () => { isQuitting = true; app.quit(); } },
  ]);
  tray.setToolTip('局域网通信台');
  tray.setContextMenu(menu);
  tray.on('click', showWindow);
}

function showWindow() {
  if (!mainWindow) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

app.on('second-instance', () => showWindow());

app.whenReady().then(async () => {
  try {
    const config = await startBuiltInService();
    createWindow(config);
    createTray();
  } catch (error) {
    dialog.showErrorBox('启动失败', error.message || String(error));
    app.quit();
  }
});

app.on('activate', () => {
  if (BrowserWindow.getAllWindows().length === 0 && server) createWindow(server.config);
  else showWindow();
});

app.on('before-quit', async (event) => {
  if (isQuitting) return;
  event.preventDefault();
  isQuitting = true;
  try {
    await server?.stop();
  } finally {
    app.quit();
  }
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
