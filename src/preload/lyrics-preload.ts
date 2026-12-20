import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron';
import type { LyricsApi, Unsubscribe } from '../shared/types.js';

function subscribe<T>(channel: string, callback: (payload: T) => void): Unsubscribe {
  if (typeof callback !== 'function') return () => {};
  const listener = (_event: IpcRendererEvent, payload: T) => callback(payload);
  ipcRenderer.on(channel, listener);
  return () => {
    ipcRenderer.removeListener(channel, listener);
  };
}

const lyricsApi: LyricsApi = {
  onText: (callback) => subscribe('lyrics:text', callback),
  onStyle: (callback) => subscribe('lyrics:style', callback),
  onLang: (callback) => subscribe('lyrics:lang', callback),
  onPlayback: (callback) => subscribe('lyrics:playback', callback),
};

contextBridge.exposeInMainWorld('lyricsApi', lyricsApi);
