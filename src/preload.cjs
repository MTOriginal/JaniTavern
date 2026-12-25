const { contextBridge, ipcRenderer } = require('electron');

const CHANNELS = ['state:update', 'log:line', 'console:entry', 'console:clear'];

contextBridge.exposeInMainWorld('janitavern', {
  getState: () => ipcRenderer.invoke('app:get-state'),
  getLogs: () => ipcRenderer.invoke('app:get-logs'),
  getConsole: () => ipcRenderer.invoke('console:get'),
  clearConsole: () => ipcRenderer.invoke('console:clear'),
  copyText: (text) => ipcRenderer.invoke('clipboard:write', text),
  openExternal: (url) => ipcRenderer.invoke('app:open-external', url),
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
  onConsoleEntry: (listener) => {
    const wrapped = (_event, entry) => listener(entry);
    ipcRenderer.on('console:entry', wrapped);
    return () => ipcRenderer.removeListener('console:entry', wrapped);
  },
  onConsoleClear: (listener) => {
    const wrapped = () => listener();
    ipcRenderer.on('console:clear', wrapped);
    return () => ipcRenderer.removeListener('console:clear', wrapped);
  },
});

module.exports = { CHANNELS };
