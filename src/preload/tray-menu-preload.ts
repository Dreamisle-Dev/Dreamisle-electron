import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron';
import type { TrayMenuApi, Unsubscribe } from '../shared/types.js';

function subscribe<T>(channel: string, callback: (payload: T) => void): Unsubscribe {
  if (typeof callback !== 'function') return () => {};
  const listener = (_event: IpcRendererEvent, payload: T) => callback(payload);
  ipcRenderer.on(channel, listener);
  return () => {
    ipcRenderer.removeListener(channel, listener);
  };
}

const trayMenuApi: TrayMenuApi = {
  onState: (callback) => subscribe('tray-menu:state', callback),
  onShown: (callback) => subscribe('tray-menu:shown', callback),
  ready: (metrics) => ipcRenderer.send('tray-menu:ready', metrics),
  action: (name) => ipcRenderer.send('tray-menu:action', name),
  close: () => ipcRenderer.send('tray-menu:close'),
};

contextBridge.exposeInMainWorld('trayMenuApi', trayMenuApi);
