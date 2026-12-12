// 预加载脚本：只暴露必要的能力，渲染进程不开 node 权限
const { contextBridge, ipcRenderer, webUtils } = require('electron');

contextBridge.exposeInMainWorld('electronAPI', {
  isElectron: true,
  // 原生文件选择框
  openFile: () => ipcRenderer.invoke('dialog:openFile'),
  // 从拖拽的 File 对象反查真实磁盘路径（Electron 32+ 已移除 File.path）
  pathForFile: (file) => {
    try { return webUtils.getPathForFile(file) || ''; } catch (_) { return ''; }
  },
  info: () => ipcRenderer.invoke('app:info'),
  // 主进程菜单事件
  onMenu: (channel, cb) => {
    const allow = ['menu:open', 'menu:analyze', 'menu:export', 'menu:undo'];
    if (!allow.includes(channel)) return () => {};
    const h = (_e, ...args) => cb(...args);
    ipcRenderer.on(channel, h);
    return () => ipcRenderer.removeListener(channel, h);
  },
});