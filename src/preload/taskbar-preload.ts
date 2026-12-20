import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron';
import type { TaskbarApi, Unsubscribe } from '../shared/types.js';

function subscribe<T>(channel: string, callback: (payload: T) => void): Unsubscribe {
  if (typeof callback !== 'function') return () => {};
  const listener = (_event: IpcRendererEvent, payload: T) => callback(payload);
  ipcRenderer.on(channel, listener);
  return () => {
    ipcRenderer.removeListener(channel, listener);
  };
}

// 任务栏歌词条的最小桥接面：只接收主进程下发的配置/文档/播放状态，
// 并把内容宽度回报给主进程用于计算窗口尺寸。
const taskbarApi: TaskbarApi = {
  onConfig: (callback) => subscribe('taskbar:config', callback),
  onDocument: (callback) => subscribe('taskbar:document', callback),
  onPlayback: (callback) => subscribe('taskbar:playback', callback),
  onCover: (callback) => subscribe('taskbar:cover', callback),
  reportWidth: (px) => ipcRenderer.send('taskbar:width', px),
  ready: () => ipcRenderer.send('taskbar:ready'),
};

contextBridge.exposeInMainWorld('taskbarApi', taskbarApi);
