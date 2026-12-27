'use strict';
(() => {
  const bridge = window.vajraBar
  const at = id => document.getElementById(id)

  function make(tag, className, text) {
    const element = document.createElement(tag)
    if (className) element.className = className
    if (text !== undefined) element.textContent = text
    return element
  }

  function button(text, label, click) {
    const element = make('button', '', text)
    element.type = 'button'
    element.setAttribute('aria-label', label)
    element.onclick = click
    return element
  }

  function toolRow(tool, state) {
    const row = make('div', 'row')
    const about = make('div', 'about')
    const title = make('div', '')
    title.append(make('b', '', tool.name), make('span', 'version', tool.path === null ? 'not installed' : tool.version ?? 'version unknown'))
    if (tool.outdated === true) title.append(make('span', 'badge new', `${tool.latest} available`))
    else if (tool.outdated === false) title.append(make('span', 'badge ok', 'up to date'))
    if (tool.signedIn === true) title.append(make('span', 'badge ok', 'signed in'))
    else if (tool.signedIn === false) title.append(make('span', 'badge new', 'not signed in'))
    about.append(title, make('div', 'quiet path', tool.path ?? 'Not found on this machine'))
    if (tool.id === 'vajra' && state.vajraInUse !== null && state.vajraInUse !== tool.path) about.append(make('div', 'quiet path', `This app is running another copy: ${state.vajraInUse}`))
    row.append(about)

    if (tool.id !== 'vajra' && tool.path !== null) {
      const label = make('label', 'quiet')
      const box = document.createElement('input')
      box.type = 'checkbox'
      box.checked = !state.hidden.includes(tool.id)
      box.onchange = () => bridge.showAgent(tool.id, box.checked)
      label.append(box, ' Show in bar')
      row.append(label)
    }
    const act = (text, action, main) => {
      const element = button(text, `${text} ${tool.name}`, () => bridge.tool(tool.id, action))
      if (main) element.classList.add('main')
      row.append(element)
    }
    if (tool.path === null) act('Install', 'install', true)
    else {
      if (tool.canLogin) act(tool.signedIn === true ? 'Sign in again' : 'Sign in', 'login', tool.signedIn === false)
      if (tool.outdated !== false) act('Update', 'update', tool.outdated === true)
    }
    return row
  }

  function defaultRow(setting) {
    const row = make('div', 'row')
    const about = make('div', 'about')
    const label = make('label', '')
    const name = make('b', '', setting.label)
    label.append(name, make('div', 'quiet', setting.about))
    const choice = document.createElement('select')
    choice.id = `default-${setting.name}`
    label.htmlFor = choice.id
    for (const value of setting.values) {
      const option = make('option', '', value)
      option.value = value
      choice.append(option)
    }
    choice.value = setting.value
    // The app may refuse, or the person change their mind: it shows what was saved, not what was picked.
    choice.onchange = () => { const wanted = choice.value; choice.value = setting.value; bridge.setDefault(setting.name, wanted) }
    about.append(label)
    row.append(about, choice)
    return row
  }

  let drawn = ''
  function renderSettings(state) {
    at('settings-page').hidden = !state.settings
    at('empty').hidden = state.settings
    at('settings').setAttribute('aria-pressed', String(state.settings))
    at('check').disabled = state.checking
    at('checked').textContent = state.checking ? 'Checking…' : state.offline ? 'Could not reach npm for the latest versions' : ''
    // Drawn again only when something changed, so an update every two seconds takes no focus or open list away.
    const now = JSON.stringify([state.tools, state.defaults, state.hidden, state.vajraInUse, state.checking])
    if (now === drawn) return
    drawn = now
    const focused = document.activeElement?.getAttribute('aria-label') ?? document.activeElement?.id
    at('tools').replaceChildren(...state.tools.map(tool => toolRow(tool, state)))
    if (state.tools.length === 0) at('tools').append(make('p', 'quiet', 'Looking…'))
    at('defaults').replaceChildren(...(state.defaults ?? []).map(defaultRow))
    if (state.defaults === null) at('defaults').append(make('p', 'quiet', state.checking ? 'Looking…' : 'The vajra in use did not list them.'))
    if (focused) [...document.querySelectorAll('#settings-page button, #settings-page select')].find(one => one.getAttribute('aria-label') === focused || one.id === focused)?.focus()
  }

  function render(state) {
    const problem = at('problem')
    problem.textContent = state.problem ?? ''
    problem.hidden = state.problem === null
    at('tabs').replaceChildren(...state.sessions.map(session => {
      const tab = make('span', `tab${session.selected && !state.settings ? ' selected' : ''}${session.waiting ? ' waiting' : ''}`)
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
    at('attention').textContent = parts.join(' · ')
    for (const start of document.querySelectorAll('button[data-agent]')) start.hidden = state.hidden.includes(start.dataset.agent)
    at('helpers').hidden = !state.panels.helpers
    at('machine').hidden = state.panels.machine === null
    at('machine').textContent = state.panels.machine?.text ?? ''
    at('machine').className = state.panels.machine?.warn ? 'warn' : 'ok'
    at('dashboard').setAttribute('aria-pressed', String(state.dashboard && !state.settings))
    renderSettings(state)
  }

  for (const start of document.querySelectorAll('button[data-agent]')) start.onclick = () => bridge.start(start.dataset.agent)
  at('dashboard').onclick = () => bridge.dashboard()
  at('helpers').onclick = () => bridge.panel('helpers')
  at('machine').onclick = () => bridge.panel('machine')
  at('settings').onclick = () => bridge.settings()
  at('settings-close').onclick = () => bridge.settings()
  at('check').onclick = () => bridge.check()
  document.addEventListener('keydown', event => { if (event.key === 'Escape' && !at('settings-page').hidden) bridge.settings() })
  bridge.onState(render)
  bridge.state().then(render)
})()
