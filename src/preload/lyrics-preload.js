const { contextBridge, ipcRenderer } = require('electron');

function subscribe(channel, callback) {
  if (typeof callback !== 'function') return () => {};
  const listener = (_event, payload) => callback(payload);
  ipcRenderer.on(channel, listener);
  return () => {
    ipcRenderer.removeListener(channel, listener);
  };
}

contextBridge.exposeInMainWorld('lyricsApi', {
  onText: (callback) => subscribe('lyrics:text', callback),
  onStyle: (callback) => subscribe('lyrics:style', callback),
  onLang: (callback) => subscribe('lyrics:lang', callback),
  onPlayback: (callback) => subscribe('lyrics:playback', callback),
});
