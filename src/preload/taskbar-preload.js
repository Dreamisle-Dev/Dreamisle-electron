const { contextBridge, ipcRenderer } = require('electron');

function subscribe(channel, callback) {
  if (typeof callback !== 'function') return () => {};
  const listener = (_event, payload) => callback(payload);
  ipcRenderer.on(channel, listener);
  return () => {
    ipcRenderer.removeListener(channel, listener);
  };
}

// 任务栏歌词条的最小桥接面：只接收主进程下发的配置/文档/播放状态，
// 并把内容宽度回报给主进程用于计算窗口尺寸。
contextBridge.exposeInMainWorld('taskbarApi', {
  onConfig: (callback) => subscribe('taskbar:config', callback),
  onDocument: (callback) => subscribe('taskbar:document', callback),
  onPlayback: (callback) => subscribe('taskbar:playback', callback),
  onCover: (callback) => subscribe('taskbar:cover', callback),
  reportWidth: (px) => ipcRenderer.send('taskbar:width', px),
  ready: () => ipcRenderer.send('taskbar:ready'),
});
