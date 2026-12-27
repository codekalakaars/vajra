// What the bar and its settings page may ask of the app, and nothing else.
const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('vajraBar', {
  state: () => ipcRenderer.invoke('bar:state'),
  start: agent => ipcRenderer.invoke('bar:new', agent),
  openProject: () => ipcRenderer.invoke('bar:open-project'),
  project: (path, page) => ipcRenderer.invoke('bar:project', path, page),
  forgetProject: path => ipcRenderer.invoke('bar:forget-project', path),
  session: id => ipcRenderer.invoke('bar:session', id),
  sidebar: () => ipcRenderer.invoke('bar:sidebar'),
  select: key => ipcRenderer.invoke('bar:select', key),
  close: key => ipcRenderer.invoke('bar:close', key),
  dashboard: () => ipcRenderer.invoke('bar:dashboard'),
  panel: name => ipcRenderer.invoke('bar:panel', name),
  settings: () => ipcRenderer.invoke('bar:settings'),
  check: () => ipcRenderer.invoke('bar:check'),
  updateAll: () => ipcRenderer.invoke('bar:update-all'),
  tool: (id, action) => ipcRenderer.invoke('bar:tool', id, action),
  showAgent: (agent, shown) => ipcRenderer.invoke('bar:show-agent', agent, shown),
  setDefault: (name, value) => ipcRenderer.invoke('bar:default', name, value),
  onState: listener => { ipcRenderer.on('bar:update', (_event, state) => listener(state)) },
})
