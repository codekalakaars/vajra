// What the bar may ask of the app, and nothing else.
const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('vajraBar', {
  state: () => ipcRenderer.invoke('bar:state'),
  start: agent => ipcRenderer.invoke('bar:new', agent),
  select: key => ipcRenderer.invoke('bar:select', key),
  close: key => ipcRenderer.invoke('bar:close', key),
  dashboard: () => ipcRenderer.invoke('bar:dashboard'),
  onState: listener => { ipcRenderer.on('bar:update', (_event, state) => listener(state)) },
})
