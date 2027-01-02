// What a terminal view may do: show its session's output and send it keys and its size. It names no
// session; the app knows which one this view was made for.
const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('vajraTerminal', {
  ready: () => ipcRenderer.send('term:ready'),
  input: data => ipcRenderer.send('term:input', data),
  resize: (cols, rows) => ipcRenderer.send('term:resize', cols, rows),
  ack: length => ipcRenderer.send('term:ack', length),
  onData: listener => { ipcRenderer.on('term:data', (_event, data) => listener(data)) },
  onExit: listener => { ipcRenderer.on('term:exit', (_event, code) => listener(code)) },
  onPaste: listener => { ipcRenderer.on('term:paste', (_event, text) => listener(text)) },
})
