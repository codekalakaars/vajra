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
    at('home').hidden = state.settings
    at('projects').hidden = state.settings || !state.sidebar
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

  const SHOWN_SESSIONS = 8
  let othersOpen = false
  let drawnProjects = ''

  function when(ms, long) {
    if (ms === null) return ''
    const date = new Date(ms)
    const now = new Date()
    const midnight = new Date(now.getFullYear(), now.getMonth(), now.getDate())
    const time = date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
    if (date >= midnight) return time
    const at = long ? ` ${time}` : ''
    if (date >= new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1)) return `Yesterday${at}`
    return date.toLocaleDateString([], { day: 'numeric', month: 'short', ...(date.getFullYear() === now.getFullYear() ? {} : { year: 'numeric' }) }) + at
  }

  // 130 and 143 mean the person stopped it.
  function ending(session) {
    if (session.waiting) return 'waiting for you'
    if (session.state === 'running') return 'running'
    if (session.state === 'stale') return 'stopped unexpectedly'
    if ([null, 0, 130, 143].includes(session.exitCode)) return 'ended'
    return `ended with error ${session.exitCode}`
  }

  function sessionLine(session, state, long) {
    const chosen = session.key !== null ? state.sessions.some(one => one.key === session.key && one.selected) : session.id !== null && session.id === state.viewing
    const line = make('div', `line${chosen ? ' selected' : ''}`)
    const how = ending(session)
    const pick = button('', `${session.title}, ${how}, ${when(session.startedAt)}`, () => session.key !== null ? bridge.select(session.key) : bridge.session(session.id))
    pick.id = `${long ? 'home' : 'side'}-${session.id ?? session.key}`
    pick.className = 'pick'
    pick.title = `${session.title} · ${how}`
    if (chosen) pick.setAttribute('aria-current', 'true')
    pick.append(sign(session.waiting ? 'new' : session.state === 'running' ? 'ok' : ''), make('span', 'title', session.title), make('span', 'when', long && session.state !== 'running' && !session.waiting ? `${how} · ${when(session.startedAt, true)}` : session.state === 'running' ? how : when(session.startedAt)))
    line.append(pick)
    return line
  }

  function projectRow(project, state) {
    const box = make('div', 'project')
    const current = project.path === state.current
    const onPage = current && state.viewing === null && !state.sessions.some(one => one.selected)
    const line = make('div', `line${onPage ? ' selected' : ''}`)
    const pick = button('', `Project ${project.name}${project.waiting ? ', waiting for you' : project.running > 0 ? `, ${project.running} running` : ''}`, () => bridge.project(project.path, current))
    pick.id = `project-${project.path}`
    pick.className = 'pick'
    pick.title = project.path
    pick.setAttribute('aria-expanded', String(current))
    if (project.waiting || project.running > 0) pick.append(sign(project.waiting ? 'new' : 'ok'))
    pick.append(make('span', 'title', project.name))
    if (project.running > 0) pick.append(make('span', 'when', `${project.running} running`))
    line.append(pick)
    if (project.opened && project.running === 0) {
      const drop = button('×', `Take ${project.name} off the list`, () => bridge.forgetProject(project.path))
      drop.className = 'drop'
      drop.title = 'Take off the list. Its files and history stay.'
      line.append(drop)
    }
    box.append(line)
    if (!current) return box
    const list = make('div', 'sessions')
    list.append(...project.sessions.slice(0, SHOWN_SESSIONS).map(session => sessionLine(session, state, false)))
    const hidden = project.sessions.length - SHOWN_SESSIONS
    if (hidden > 0) {
      const all = button(`${hidden} more`, `Show all sessions of ${project.name}`, () => { bridge.project(project.path, true) })
      all.id = 'more-sessions'
      all.className = 'plain'
      list.append(all)
    }
    if (project.sessions.length === 0) list.append(make('p', 'quiet none', 'No sessions yet'))
    box.append(list)
    return box
  }

  function homePage(state) {
    const project = [...state.projects, ...state.others].find(one => one.path === state.current)
    if (project === undefined) {
      const open = button('Open project', 'Open a project', () => bridge.openProject())
      open.id = 'home-open'
      open.className = 'main'
      const starts = make('div', 'starts')
      starts.append(open)
      return [make('h1', '', 'Open a project'), make('p', 'quiet', 'A project is a folder. Agents and shells you start in it work there, and its history lists them.'), starts]
    }
    const parts = [make('h1', '', project.name), make('div', 'path', project.path)]
    if (project.path !== '') {
      const starts = make('div', 'starts')
      for (const bar of document.querySelectorAll('button[data-agent]')) {
        if (state.hidden.includes(bar.dataset.agent)) continue
        const start = button(bar.textContent, `Start ${bar.textContent} in ${project.name}`, () => bridge.start(bar.dataset.agent))
        start.id = `home-start-${bar.dataset.agent}`
        starts.append(start)
      }
      parts.push(starts)
    }
    parts.push(make('h2', '', 'History'))
    if (project.sessions.length === 0) parts.push(make('p', 'quiet', 'Nothing has run here yet.'))
    return [...parts, ...project.sessions.map(session => sessionLine(session, state, true))]
  }

  function renderProjects(state) {
    at('home').classList.toggle('wide-open', !state.sidebar)
    at('sidebar').setAttribute('aria-expanded', String(state.sidebar))
    at('new').hidden = state.current === null || state.current === ''
    // Drawn again only when something changed; the day is there because "Yesterday" depends on it.
    const now = JSON.stringify([state.projects, state.others, state.current, state.viewing, state.sidebar, state.hidden, state.sessions, othersOpen, new Date().toDateString()])
    if (now === drawnProjects) return
    drawnProjects = now
    const focused = document.activeElement?.id
    const list = at('project-list')
    const scrolled = list.scrollTop
    list.replaceChildren(...state.projects.map(project => projectRow(project, state)))
    if (state.projects.length === 0) list.append(make('p', 'quiet none', 'None open yet'))
    if (state.others.length > 0) {
      const count = state.others.length
      const show = button(`${othersOpen ? 'Hide' : 'Show'} ${count} other folder${count === 1 ? '' : 's'} with history`, 'Folders where Vajra ran from a terminal', () => { othersOpen = !othersOpen; renderProjects(lastState) })
      show.id = 'others'
      show.className = 'plain'
      show.setAttribute('aria-expanded', String(othersOpen))
      list.append(show)
      if (othersOpen) list.append(...state.others.map(project => projectRow(project, state)))
    }
    list.scrollTop = scrolled
    at('home-body').replaceChildren(...homePage(state))
    if (focused) document.getElementById(focused)?.focus()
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
    renderProjects(state)
    renderSettings(state)
  }

  for (const start of document.querySelectorAll('button[data-agent]')) start.onclick = () => bridge.start(start.dataset.agent)
  at('open-project').onclick = () => bridge.openProject()
  at('sidebar').onclick = () => bridge.sidebar()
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
