'use strict';
(() => {
  const bridge = window.vajraBar
  const at = id => document.getElementById(id)
  const openDetails = new Set()
  const unfolded = new Set()
  let drawn = ''
  let lastState = null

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

  function updateText(tool, update) {
    switch (update.status) {
      case 'queued': return 'Waiting for another update…'
      case 'running': return `${tool.path === null ? 'Installing…' : 'Updating…'} ${update.line ?? ''}`.trim()
      case 'succeeded': return update.from === null ? `Installed ${update.to ?? 'the latest version'}` : `Updated ${update.from} → ${update.to}`
      case 'unchanged': return update.message
      case 'failed': return `${tool.path === null ? 'Install' : 'Update'} failed: ${update.reason}`
      default: return null
    }
  }

  function flip(set, id) {
    if (!set.delete(id)) set.add(id)
    drawn = ''
    if (lastState !== null) renderSettings(lastState)
  }

  function providerNames(providers) {
    const names = providers.map(one => one.name)
    return names.length > 3 ? `${names.slice(0, 2).join(', ')} and ${names.length - 2} more` : names.join(', ')
  }

  // One sign a row: green is fine, yellow needs the person, red failed, grey is not there or cannot be told. The words beside it say the same.
  function sign(state) {
    const dot = make('span', `sign ${state}`)
    dot.setAttribute('aria-hidden', 'true')
    return dot
  }

  function toolSign(tool) {
    if (tool.update?.status === 'failed') return 'bad'
    if (tool.path === null) return ''
    if (tool.outdated === true || tool.signedIn === false) return 'new'
    return tool.outdated === false ? 'ok' : ''
  }

  function toolLine(tool, state) {
    const parts = []
    const add = (text, className) => parts.push(make('span', className ?? '', text))
    if (tool.path === null) add('Not installed')
    else {
      add(tool.version ?? 'Version unknown')
      if (tool.outdated === true) add(`${tool.latest} available`, 'new')
      else if (tool.outdated === false) add('up to date', 'ok')
      else add('newest version not known')
      if (tool.signedIn === false) add('not signed in', 'new')
      else if (tool.signedIn === true) add(tool.providers?.length > 0 ? providerNames(tool.providers) : 'signed in')
      if (tool.id === 'vajra' && state.vajraInUse !== null && state.vajraInUse !== tool.path) add('this app runs another copy')
    }
    const line = make('div', 'sub')
    parts.forEach((part, index) => line.append(...(index === 0 ? [part] : [' · ', part])))
    return line
  }

  function toolRow(tool, state, several) {
    const item = make('div', 'item')
    const row = make('div', 'row')
    const about = make('div', 'about')
    about.append(make('div', 'name', tool.name), toolLine(tool, state))
    row.append(sign(toolSign(tool)), about)
    item.append(row)

    const update = tool.update ?? { status: 'idle' }
    const text = updateText(tool, update)
    if (text !== null) {
      const result = make('div', update.status === 'failed' ? 'update failed' : 'update', text)
      about.append(result)
      if (update.status === 'succeeded' || update.status === 'unchanged' || update.status === 'failed') {
        const shown = openDetails.has(tool.id)
        const details = button(shown ? 'Hide details' : 'Show details', `Details of the last update of ${tool.name}`, () => flip(openDetails, tool.id))
        details.id = `details-${tool.id}`
        details.className = 'plain'
        details.setAttribute('aria-expanded', String(shown))
        result.append(' ', details)
        if (shown) about.append(make('pre', 'output', update.output))
      }
    }

    const busy = update.status === 'queued' || update.status === 'running'
    const act = (label, action, main) => {
      const element = button(label, `${label} ${tool.name}`, () => {
        if (action !== 'login') openDetails.delete(tool.id)
        bridge.tool(tool.id, action)
      })
      if (main) element.classList.add('main')
      return element
    }
    // What needs doing sits on the row. With several updates, Update all is the one that stands out.
    if (!busy) {
      if (tool.path === null) row.append(act(update.status === 'failed' ? 'Try again' : 'Install', 'install'))
      else {
        if (tool.canLogin && tool.signedIn === false) row.append(act('Sign in', 'login'))
        if (update.status === 'failed') row.append(act('Try again', 'update', !several))
        else if (tool.outdated === true) row.append(act('Update', 'update', !several))
      }
    }
    if (tool.path === null) return item

    // The rest is there when asked for.
    const open = unfolded.has(tool.id)
    const more = button('', `More about ${tool.name}`, () => flip(unfolded, tool.id))
    more.id = `more-${tool.id}`
    more.className = 'unfold'
    more.setAttribute('aria-expanded', String(open))
    row.append(more)
    if (!open) return item
    const box = make('div', 'more')
    const facts = make('dl', '')
    const fact = (name, value) => facts.append(make('dt', '', name), make('dd', '', value))
    if (tool.providers?.length > 0) fact('Providers', tool.providers.map(one => one.how === null ? one.name : `${one.name} (${one.how})`).join(' · '))
    fact('Installed at', tool.path)
    if (tool.id === 'vajra' && state.vajraInUse !== null && state.vajraInUse !== tool.path) fact('This app runs', state.vajraInUse)
    box.append(facts)
    const actions = make('div', 'actions')
    if (tool.id !== 'vajra') {
      const label = make('label', '')
      const check = document.createElement('input')
      check.type = 'checkbox'
      check.id = `show-${tool.id}`
      check.checked = !state.hidden.includes(tool.id)
      check.onchange = () => bridge.showAgent(tool.id, check.checked)
      label.append(check, ' Show in the top bar')
      actions.append(label)
    }
    if (!busy) {
      if (tool.canLogin && tool.signedIn !== false) actions.append(act(tool.signedIn !== true ? 'Sign in' : tool.providers === null ? 'Sign in again' : 'Add provider', 'login'))
      if (tool.outdated === null && update.status !== 'failed') actions.append(act('Update', 'update'))
    }
    if (actions.childElementCount > 0) box.append(actions)
    item.append(box)
    return item
  }

  function defaultRow(setting) {
    const item = make('div', 'item')
    const row = make('div', 'row')
    const about = make('div', 'about')
    const label = make('label', '')
    label.append(make('div', 'name', setting.label), make('div', setting.risk === null ? 'sub' : 'sub new', setting.risk ?? setting.about))
    const choice = document.createElement('select')
    choice.id = `default-${setting.name}`
    label.htmlFor = choice.id
    for (const value of setting.values) {
      const option = make('option', '', value.charAt(0).toUpperCase() + value.slice(1))
      option.value = value
      choice.append(option)
    }
    choice.value = setting.value
    // The app may refuse, or the person change their mind: it shows what was saved, not what was picked.
    choice.onchange = () => { const wanted = choice.value; choice.value = setting.value; bridge.setDefault(setting.name, wanted) }
    about.append(label)
    row.append(sign(setting.risk === null ? 'ok' : 'new'), about, choice)
    item.append(row)
    return item
  }

  function renderSettings(state) {
    at('settings-page').hidden = !state.settings
    at('empty').hidden = state.settings
    at('settings').setAttribute('aria-pressed', String(state.settings))
    at('check').disabled = state.checking
    // One update has its own button on its row.
    const several = state.tools.filter(tool => tool.outdated === true && !['queued', 'running'].includes(tool.update.status)).length > 1
    at('update-all').hidden = !several
    at('checked').textContent = state.checking ? 'Checking…' : state.offline ? 'Could not reach npm for the latest versions' : ''
    // Drawn again only when something changed, so an update every two seconds takes no focus or open list away.
    const now = JSON.stringify([state.tools, state.defaults, state.hidden, state.vajraInUse, state.checking])
    if (now === drawn) return
    drawn = now
    const focused = document.activeElement?.id || document.activeElement?.getAttribute('aria-label')
    at('tools').replaceChildren(...state.tools.map(tool => toolRow(tool, state, several)))
    if (state.tools.length === 0) at('tools').append(make('p', 'quiet', 'Looking…'))
    at('defaults').replaceChildren(...(state.defaults ?? []).map(defaultRow))
    if (state.defaults === null) at('defaults').append(make('p', 'quiet', state.checking ? 'Looking…' : 'The vajra in use did not list them.'))
    if (focused) [...document.querySelectorAll('#settings-page button, #settings-page select, #settings-page input')].find(one => one.getAttribute('aria-label') === focused || one.id === focused)?.focus()
  }

  function render(state) {
    lastState = state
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
    at('helpers-section').hidden = !state.panels.helpers
    at('machine').hidden = state.panels.machine === null
    at('machine').textContent = state.panels.machine?.text ?? ''
    at('machine').className = state.panels.machine?.warn ? 'warn' : 'ok'
    at('dashboard').setAttribute('aria-pressed', String(state.dashboard && !state.settings))
    const outdated = state.tools.filter(tool => tool.outdated === true).length
    at('settings').textContent = outdated > 0 ? `Settings · ${outdated}` : 'Settings'
    renderSettings(state)
  }

  for (const start of document.querySelectorAll('button[data-agent]')) start.onclick = () => bridge.start(start.dataset.agent)
  at('dashboard').onclick = () => bridge.dashboard()
  at('helpers').onclick = () => bridge.panel('helpers')
  at('machine').onclick = () => bridge.panel('machine')
  at('settings').onclick = () => bridge.settings()
  at('settings-close').onclick = () => bridge.settings()
  at('check').onclick = () => bridge.check()
  at('update-all').onclick = () => bridge.updateAll()
  document.addEventListener('keydown', event => { if (event.key === 'Escape' && !at('settings-page').hidden) bridge.settings() })
  bridge.onState(render)
  bridge.state().then(render)
})()
