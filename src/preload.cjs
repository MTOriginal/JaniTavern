const { contextBridge, ipcRenderer } = require('electron');

const CHANNELS = ['state:update', 'log:line'];

contextBridge.exposeInMainWorld('janitavern', {
  getState: () => ipcRenderer.invoke('app:get-state'),
  getLogs: () => ipcRenderer.invoke('app:get-logs'),
  openJanitor: () => ipcRenderer.invoke('app:open-janitor'),
  clearSession: () => ipcRenderer.invoke('app:clear-session'),
  updateSettings: (patch) => ipcRenderer.invoke('settings:update', patch),
  onState: (listener) => {
    const wrapped = (_event, state) => listener(state);
    ipcRenderer.on('state:update', wrapped);
    return () => ipcRenderer.removeListener('state:update', wrapped);
  },
  onLog: (listener) => {
    const wrapped = (_event, line) => listener(line);
    ipcRenderer.on('log:line', wrapped);
    return () => ipcRenderer.removeListener('log:line', wrapped);
  },
});

module.exports = { CHANNELS };
