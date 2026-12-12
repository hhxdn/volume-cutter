// Electron 主进程：起一个 Python 分析服务子进程，再用窗口加载现有页面
const { app, BrowserWindow, ipcMain, dialog, Menu, shell } = require('electron');
const { spawn } = require('child_process');
const http = require('http');
const net = require('net');
const path = require('path');
const fs = require('fs');

const ROOT = __dirname;
const PY = process.env.PYTHON_BIN || '/usr/bin/python3';

let win = null;
let serverProc = null;
let serverPort = 0;
let serverLog = [];

/* ---------- 找一个空闲端口，避免和已在跑的 8765 冲突 ---------- */
function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const p = srv.address().port;
      srv.close(() => resolve(p));
    });
  });
}

/* ---------- 轮询直到服务能返回 200 ---------- */
function waitServer(port, timeoutMs = 30000) {
  const t0 = Date.now();
  return new Promise((resolve, reject) => {
    const tick = () => {
      if (Date.now() - t0 > timeoutMs) return reject(new Error('Python 服务启动超时'));
      const req = http.get({ host: '127.0.0.1', port, path: '/', timeout: 1200 }, (res) => {
        res.resume();
        if (res.statusCode === 200) return resolve();
        retry();
      });
      req.on('error', retry);
      req.on('timeout', () => { req.destroy(); retry(); });
    };
    const retry = () => setTimeout(tick, 250);
    tick();
  });
}

async function startServer() {
  serverPort = await freePort();
  serverProc = spawn(PY, ['server.py'], {
    cwd: ROOT,
    env: {
      ...process.env,
      PORT: String(serverPort),
      PYTHONUNBUFFERED: '1',
      VOLCUT_PARENT_PID: String(process.pid),
      VOLCUT_NO_BROWSER: '1',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const collect = (buf) => {
    serverLog.push(buf.toString());
    if (serverLog.length > 200) serverLog.shift();
  };
  serverProc.stdout.on('data', collect);
  serverProc.stderr.on('data', collect);
  serverProc.on('exit', (code) => {
    if (code !== 0 && !app.isQuiting) {
      dialog.showErrorBox('分析服务异常退出', serverLog.slice(-12).join(''));
    }
  });
  await waitServer(serverPort);
  return serverPort;
}

function createWindow() {
  win = new BrowserWindow({
    width: 1440,
    height: 940,
    minWidth: 960,
    minHeight: 660,
    backgroundColor: '#0b0e13',
    titleBarStyle: 'hiddenInset',
    trafficLightPosition: { x: 14, y: 19 },
    title: '音量剪辑器',
    webPreferences: {
      preload: path.join(ROOT, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      spellcheck: false,
    },
  });

  win.loadURL(`http://127.0.0.1:${serverPort}/?electron=1`);

  // 自我检查用：SHOT=/path/x.png 时加载完成后截图并退出；OPEN=视频路径 可自动打开
  if (process.env.SHOT || process.env.OPEN) {
    win.webContents.once('did-finish-load', () => {
      if (process.env.OPEN) {
        setTimeout(() => win.webContents.send('menu:open', process.env.OPEN), 500);
      }
      if (process.env.TEST_EXPORT) {
        setTimeout(() => win.webContents.send('menu:export'), 3000);
      }
      // 自测用：EVAL_JS 在页面加载后执行一段脚本并打印返回值
      if (process.env.EVAL_JS) {
        setTimeout(async () => {
          try {
            const out = await win.webContents.executeJavaScript(process.env.EVAL_JS);
            console.log('EVAL_OK ' + JSON.stringify(out));
          } catch (e) { console.log('EVAL_FAIL ' + e.message); }
        }, Number(process.env.EVAL_DELAY || 2600));
      }
      if (process.env.SHOT) {
        setTimeout(async () => {
          try {
            const img = await win.webContents.capturePage();
            fs.writeFileSync(process.env.SHOT, img.toPNG());
            console.log('SHOT_SAVED ' + process.env.SHOT);
          } catch (e) {
            console.log('SHOT_FAIL ' + e.message);
          }
          app.isQuiting = true;
          app.quit();
        }, Number(process.env.SHOT_DELAY || 2500));
      }
    });
  }

  win.webContents.setWindowOpenHandler(({ url }) => {
    shell.openExternal(url);
    return { action: 'deny' };
  });
}

/* ---------- 菜单：快捷键只抢必须由主进程做的那几个 ---------- */
function buildMenu() {
  const tpl = [
    {
      label: app.name,
      submenu: [
        { role: 'about', label: '关于音量剪辑器' },
        { type: 'separator' },
        { role: 'hide', label: '隐藏' },
        { role: 'hideOthers', label: '隐藏其他' },
        { role: 'unhide', label: '全部显示' },
        { type: 'separator' },
        { role: 'quit', label: '退出' },
      ],
    },
    {
      label: '文件',
      submenu: [
        {
          label: '打开视频…',
          accelerator: 'CmdOrCtrl+O',
          click: () => pickAndSend(),
        },
        {
          label: '重新分析',
          accelerator: 'CmdOrCtrl+Return',
          click: () => win && win.webContents.send('menu:analyze'),
        },
        { type: 'separator' },
        {
          label: '导出剪辑后的视频',
          accelerator: 'CmdOrCtrl+E',
          click: () => win && win.webContents.send('menu:export'),
        },
        { type: 'separator' },
        {
          label: '打开输出目录',
          click: async () => {
            const dir = await win.webContents.executeJavaScript(
              "document.getElementById('log').textContent.replace('已导出：','')"
            );
            const target = (dir || '').trim();
            if (target && fs.existsSync(target)) shell.showItemInFolder(target);
          },
        },
      ],
    },
    {
      label: '编辑',
      submenu: [
        { label: '撤销手动修改', accelerator: 'CmdOrCtrl+Z', click: () => win.webContents.send('menu:undo') },
        { type: 'separator' },
        { role: 'cut', label: '剪切' },
        { role: 'copy', label: '复制' },
        { role: 'paste', label: '粘贴' },
        { role: 'selectAll', label: '全选' },
      ],
    },
    {
      label: '视图',
      submenu: [
        { role: 'reload', label: '重新加载' },
        { role: 'toggleDevTools', label: '开发者工具' },
        { type: 'separator' },
        { role: 'togglefullscreen', label: '全屏' },
      ],
    },
    { role: 'windowMenu', label: '窗口' },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(tpl));
}

async function pickAndSend() {
  const r = await dialog.showOpenDialog(win, {
    title: '选择视频文件',
    properties: ['openFile'],
    filters: [
      { name: '视频', extensions: ['mp4', 'mov', 'm4v', 'mkv', 'avi', 'webm', 'flv', 'wmv'] },
      { name: '全部文件', extensions: ['*'] },
    ],
  });
  if (!r.canceled && r.filePaths[0]) win.webContents.send('menu:open', r.filePaths[0]);
}

/* ---------- IPC ---------- */
ipcMain.handle('dialog:openFile', async () => {
  const r = await dialog.showOpenDialog(win, {
    title: '选择视频文件',
    properties: ['openFile'],
    filters: [
      { name: '视频', extensions: ['mp4', 'mov', 'm4v', 'mkv', 'avi', 'webm', 'flv', 'wmv'] },
      { name: '全部文件', extensions: ['*'] },
    ],
  });
  return r.canceled ? '' : r.filePaths[0];
});

ipcMain.handle('app:info', () => ({ version: app.getVersion(), port: serverPort }));

/* ---------- 生命周期 ---------- */
app.whenReady().then(async () => {
  // 开发模式下 Dock 显示自定义图标（打包后由 .icns 生效）
  if (process.platform === 'darwin' && app.dock) {
    const png = path.join(ROOT, 'build', 'icon_1024.png');
    if (fs.existsSync(png)) {
      try { app.dock.setIcon(png); } catch (_) {}
    }
  }
  try {
    await startServer();
  } catch (e) {
    dialog.showErrorBox('启动失败', String(e.message) + '\n\n' + serverLog.slice(-12).join(''));
    app.quit();
    return;
  }
  buildMenu();
  createWindow();
  app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
});

function killServer() {
  if (!serverProc) return;
  try { serverProc.kill('SIGTERM'); } catch (_) {}
  serverProc = null;
}

app.on('before-quit', () => { app.isQuiting = true; killServer(); });
app.on('will-quit', killServer);
process.on('exit', killServer);
process.on('SIGINT', () => { killServer(); process.exit(0); });
process.on('SIGTERM', () => { killServer(); process.exit(0); });

app.on('window-all-closed', () => {
  app.isQuiting = true;
  killServer();
  app.quit();
});