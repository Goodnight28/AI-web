const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('fixture', { call: (name, args) => ipcRenderer.invoke('fixture:call', name, args), status: () => ipcRenderer.invoke('fixture:status') });
