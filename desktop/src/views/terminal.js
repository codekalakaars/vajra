// One terminal. Everything written here comes from a program an agent controls, so links do nothing,
// the clipboard is never written or read by escape sequences, and the title is ignored.
'use strict';
(() => {
  const bridge = window.vajraTerminal
  const holder = document.getElementById('terminal')
  const terminal = new window.Terminal({
    fontFamily: 'ui-monospace, "DejaVu Sans Mono", monospace',
    fontSize: 13,
    scrollback: 10000,
    cursorBlink: true,
    theme: { background: '#101214' },
    linkHandler: { activate: () => {} },
  })
  const fit = new window.FitAddon.FitAddon()
  terminal.loadAddon(fit)
  terminal.open(holder)

  terminal.onData(data => bridge.input(data))
  terminal.onResize(({ cols, rows }) => bridge.resize(cols, rows))
  bridge.onData(data => terminal.write(data, () => bridge.ack(data.length)))
  bridge.onExit(code => terminal.write(`\r\n\x1b[2m[session ended with code ${Number(code)}]\x1b[0m\r\n`))
  // Text arrives only from the app, after the person's key press.
  bridge.onPaste(text => terminal.paste(text))
  for (const type of ['paste', 'drop', 'dragover']) {
    document.addEventListener(type, event => { event.preventDefault(); event.stopPropagation() }, true)
  }

  const refit = () => { if (holder.clientWidth > 0 && holder.clientHeight > 0) fit.fit() }
  new ResizeObserver(refit).observe(holder)
  refit()
  bridge.ready()
  bridge.resize(terminal.cols, terminal.rows)
  window.addEventListener('focus', () => terminal.focus())
  terminal.focus()
  // For the app's own tests, which read what is on the screen.
  window.vajraScreen = () => {
    const buffer = terminal.buffer.active
    return Array.from({ length: buffer.length }, (_, row) => buffer.getLine(row)?.translateToString(true) ?? '').join('\n')
  }
})()
