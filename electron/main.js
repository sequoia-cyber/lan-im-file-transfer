import {
  app, BrowserWindow, Tray, Menu, nativeImage, dialog, shell,
} from 'electron';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';

const isWindows = process.platform === 'win32';
const gotSingleInstanceLock = app.requestSingleInstanceLock();

if (!gotSingleInstanceLock) {
  app.quit();
}

let mainWindow = null;
let tray = null;
let serverApp = null;
let isQuitting = false;

app.setAppUserModelId('com.lanchat.desktop');

app.on('second-instance', () => {
  showMainWindow();
});

function iconFile() {
  const buildDir = path.join(app.getAppPath(), 'build');
  return isWindows ? path.join(buildDir, 'icon.ico') : path.join(buildDir, 'icon.png');
}

function showMainWindow() {
  if (!mainWindow) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

function createMainWindow(port) {
  mainWindow = new BrowserWindow({
    width: 1320,
    height: 860,
    minWidth: 980,
    minHeight: 640,
    title: '局域网通信台',
    icon: iconFile(),
    backgroundColor: '#f4f7f7',
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  mainWindow.loadURL(`http://127.0.0.1:${port}`);

  mainWindow.on('close', (event) => {
    if (!isQuitting) {
      event.preventDefault();
      mainWindow.hide();
    }
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
  });

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
}

function createTray() {
  const icon = nativeImage.createFromPath(iconFile());
  tray = new Tray(icon);
  tray.setToolTip('局域网通信台');

  tray.on('click', () => {
    if (mainWindow?.isVisible()) mainWindow.hide();
    else showMainWindow();
  });

  tray.setContextMenu(Menu.buildFromTemplate([
    {
      label: '显示主窗口',
      click: showMainWindow,
    },
    { type: 'separator' },
    {
      label: '退出',
      click: async () => {
        isQuitting = true;
        await stopServer();
        app.quit();
      },
    },
  ]));
}

async function stopServer() {
  if (!serverApp) return;
  try {
    await serverApp.stop();
  } catch (error) {
    console.error('停止内置服务失败:', error);
  }
  serverApp = null;
}

async function startServerWithPortRetry() {
  const basePort = Number(process.env.LAN_CHAT_PORT || 53317);
  let lastError = null;

  for (let offset = 0; offset < 10; offset += 1) {
    const port = basePort + offset;
    process.env.LAN_CHAT_PORT = String(port);
    process.env.LAN_CHAT_TLS_PORT = String(port + 1);
    process.env.LAN_CHAT_UDP_PORT = String(port);

    try {
      const serverModule = await import('../src/server.js');
      const server = await serverModule.startServer();
      return { server, port };
    } catch (error) {
      lastError = error;
      if (error?.code !== 'EADDRINUSE') throw error;
      await new Promise((resolve) => setTimeout(resolve, 300));
    }
  }

  throw lastError || new Error('没有可用端口');
}

app.whenReady().then(async () => {
  try {
    const userDataDir = app.getPath('userData');
    const dataDir = path.join(userDataDir, 'data');
    const downloadDir = path.join(app.getPath('downloads'), 'LanChat');
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(downloadDir, { recursive: true });

    process.env.LAN_CHAT_DATA_DIR = dataDir;
    process.env.LAN_CHAT_DOWNLOAD_DIR = downloadDir;
    process.env.LAN_CHAT_DEVICE_NAME = process.env.LAN_CHAT_DEVICE_NAME || os.hostname();

    const bundledCert = path.join(app.getAppPath(), 'build', 'cert.pem');
    const bundledKey = path.join(app.getAppPath(), 'build', 'key.pem');
    if (fs.existsSync(bundledCert) && fs.existsSync(bundledKey)) {
      process.env.LAN_CHAT_CERT_FILE = bundledCert;
      process.env.LAN_CHAT_KEY_FILE = bundledKey;
    }

    const result = await startServerWithPortRetry();
    serverApp = result.server;
    createMainWindow(result.port);
    createTray();
  } catch (error) {
    console.error(error);
    dialog.showErrorBox(
      '局域网通信台启动失败',
      `内置服务未能启动：\n\n${error?.message || error}\n\n请检查端口占用、防火墙或数据目录权限。`,
    );
    app.quit();
  }
});

app.on('before-quit', async (event) => {
  if (!serverApp) return;
  event.preventDefault();
  await stopServer();
  app.quit();
});

app.on('window-all-closed', () => {
  // 托盘程序在 Windows 上关闭窗口后继续驻留。
});
