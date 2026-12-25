'use strict';
(() => {
  const bridge = window.vajraBar
  const tabs = document.getElementById('tabs')
  const attention = document.getElementById('attention')
  const dashboard = document.getElementById('dashboard')

  function button(text, label, click) {
    const element = document.createElement('button')
    element.type = 'button'
    element.textContent = text
    element.setAttribute('aria-label', label)
    element.onclick = click
    return element
  }

  function render(state) {
    const problem = document.getElementById('problem')
    problem.textContent = state.problem ?? ''
    problem.hidden = state.problem === null
    tabs.replaceChildren(...state.sessions.map(session => {
      const tab = document.createElement('span')
      tab.className = `tab${session.selected ? ' selected' : ''}${session.waiting ? ' waiting' : ''}`
      const name = `${session.label}${session.exited === null ? '' : ' (ended)'}${session.waiting ? ' (waiting)' : ''}`
      tab.append(
        button(name, `Show ${name}`, () => bridge.select(session.key)),
        button('×', `Close ${session.label}`, () => bridge.close(session.key)),
      )
      return tab
    }))
    const parts = []
    if (state.waiting > 0) parts.push(`${state.waiting} waiting for approval`)
    if (state.overloaded > 0) parts.push(`${state.overloaded} overloaded`)
    attention.textContent = parts.join(' · ')
    dashboard.setAttribute('aria-pressed', String(state.dashboard))
  }

  for (const start of document.querySelectorAll('button[data-agent]')) start.onclick = () => bridge.start(start.dataset.agent)
  dashboard.onclick = () => bridge.dashboard()
  bridge.onState(render)
  bridge.state().then(render)
})()
