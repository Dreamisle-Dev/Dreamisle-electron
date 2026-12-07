const { contextBridge, ipcRenderer } = require('electron');

function subscribe(channel, callback) {
  if (typeof callback !== 'function') return () => {};
  const listener = (_event, payload) => callback(payload);
  ipcRenderer.on(channel, listener);
  return () => {
    ipcRenderer.removeListener(channel, listener);
  };
}

contextBridge.exposeInMainWorld('trayMenuApi', {
  onState: (callback) => subscribe('tray-menu:state', callback),
  onShown: (callback) => subscribe('tray-menu:shown', callback),
  ready: (metrics) => ipcRenderer.send('tray-menu:ready', metrics),
  action: (name) => ipcRenderer.send('tray-menu:action', name),
  close: () => ipcRenderer.send('tray-menu:close'),
});
