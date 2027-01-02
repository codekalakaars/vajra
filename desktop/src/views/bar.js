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
      const spoken = { 'Sign in': `Sign in to ${tool.name}`, 'Sign in again': `Sign in again to ${tool.name}`, 'Add provider': `Add provider to ${tool.name}` }[label]
      const element = button(label, spoken ?? (label.includes(tool.name) ? label : `${label} ${tool.name}`), () => {
        if (action !== 'login' && action !== 'helper-login') openDetails.delete(tool.id)
        bridge.tool(tool.id, action)
      })
      // Its words change with its state, so the focus is found again by this.
      element.id = `${action}-${tool.id}`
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
    // One line for each thing: what it is, how it stands and what it is for, and its one control.
    const line = (key, state, name, texts, control, label) => {
      const words = make(label ? 'label' : 'div', '')
      const title = make('div', 'name', name)
      words.append(title, ...texts.map((text, index) => {
        const sub = make('div', 'sub', text)
        sub.id = `about-${key}-${tool.id}-${index}`
        return sub
      }))
      const part = make('div', 'item')
      const inner = make('div', 'row')
      const about = make('div', 'about')
      about.append(words)
      inner.append(sign(state), about)
      if (control !== null) {
        if (label) words.htmlFor = control.id
        control.setAttribute('aria-describedby', texts.map((_text, index) => `about-${key}-${tool.id}-${index}`).join(' '))
        inner.append(control)
      }
      part.append(inner)
      box.append(part)
    }
    // While it is being updated nobody can sign in. The button stays in its place, and the line says why it rests.
    const signIn = (label, action) => {
      const element = act(label, action)
      element.disabled = busy
      return element
    }
    const press = text => busy ? 'Wait for the update to finish.' : text

    if (tool.id === 'opencode') {
      const names = (tool.providers ?? []).map(one => one.how === null ? one.name : `${one.name} (${one.how})`)
      const stands = names.length > 0 ? `Connected: ${names.join(' · ')}` : tool.providers === null ? 'Could not check which are connected.' : 'None connected. OpenCode’s free models need none.'
      line('login', names.length > 0 ? 'ok' : '', 'AI providers', [stands, `Services that give OpenCode its models. ${press('Add provider opens a new tab.')}`], signIn('Add provider', 'login'))
    } else if (tool.canLogin) {
      const use = `Used when you start ${tool.name} yourself.`
      // Not signed in is what needs doing, so its button is on the row above.
      if (tool.signedIn === false) line('login', 'new', 'Your own sign-in', [`Not signed in. ${use}`, press('Sign in, on the row above, opens a new tab.')], null)
      else line('login', tool.signedIn ? 'ok' : '', 'Your own sign-in', [`${tool.signedIn ? 'Signed in.' : 'Could not check whether you are signed in.'} ${use}`, press(tool.signedIn ? 'To change account, sign in again. Opens a new tab.' : 'Opens a new tab.')], signIn(tool.signedIn ? 'Sign in again' : 'Sign in', 'login'))
    }
    if (tool.helperSignIn !== null) {
      line('helpers', tool.helperSignIn ? 'ok' : '', 'Sign-in for Codex helpers', [
        tool.helperSignIn ? 'Set up. Used when other agents, such as Claude Code, hand tasks to Codex.' : 'Not set up. Only needed when other agents, such as Claude Code, hand tasks to Codex with a ChatGPT account.',
        `One sign-in for all Codex helpers. Your own stays as it is. ${press(tool.helperSignIn ? 'Setting up again opens a new tab.' : 'Setting up opens a new tab.')}`,
      ], signIn(tool.helperSignIn ? 'Set up Codex helpers again' : 'Set up Codex helpers', 'helper-login'))
    }
    if (tool.id !== 'vajra') {
      const shown = !state.hidden.includes(tool.id)
      const check = document.createElement('input')
      check.type = 'checkbox'
      check.id = `show-${tool.id}`
      check.checked = shown
      check.setAttribute('aria-label', `Show in projects: ${tool.name}`)
      check.onchange = () => bridge.showAgent(tool.id, check.checked)
      line('show', shown ? 'ok' : '', 'Show in projects', [shown ? `On. Each project has a button to start ${tool.name}. Turning this off only hides that button.` : `Off. Projects have no button to start ${tool.name}. It is still installed.`], check, true)
    }
    if (!busy && tool.outdated === null && update.status !== 'failed') line('update', '', 'Updates', ['Could not tell whether there is a newer version. Update gets the newest one.'], act('Update', 'update'))

    // For those who look for them.
    const facts = make('dl', 'about sub')
    const fact = (name, value) => facts.append(make('dt', '', name), make('dd', '', value))
    fact('Installed at', tool.path)
    if (tool.id === 'vajra' && state.vajraInUse !== null && state.vajraInUse !== tool.path) fact('This app runs', state.vajraInUse)
    if (box.childElementCount === 0) box.append(facts)
    else {
      const last = make('div', 'item')
      const where = make('div', 'actions')
      where.append(facts)
      last.append(where)
      box.append(last)
    }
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

  function selfUpdateText(update) {
    switch (update.status) {
      case 'checking': return 'Checking…'
      case 'current': return 'Up to date'
      case 'available': return `${update.version} available`
      case 'downloading': return `Downloading ${update.version} · ${update.percent}%`
      case 'ready': return `${update.version} is in place. Restart to use it.`
      case 'failed': return `Update failed: ${update.reason}`
      default: return ''
    }
  }

  /** The app itself. Only an AppImage updates itself and adds itself to the menu; another copy changes the way it was installed. */
  function selfRows({ version, own }) {
    const row = (state, name, sub, ...actions) => {
      const line = make('div', 'row')
      const about = make('div', 'about')
      about.append(make('div', 'name', name), make('div', `sub${state === 'new' ? ' new' : ''}`, sub))
      line.append(sign(state), about, ...actions)
      const item = make('div', 'item')
      item.append(line)
      return item
    }
    const name = `Vajra Desktop ${version}`
    if (own === null) return [row('', name, 'Updated the way it was installed')]
    if (!own.updates) return [row('', name, 'This build does not update itself'), ...menuRow(row, own.menu)]
    const { update } = own
    const actions = []
    if (update.status === 'available' || update.status === 'failed') actions.push(button(update.status === 'failed' ? 'Try again' : 'Download', 'Download the update', () => bridge.self('download')))
    if (update.status === 'ready') {
      const restart = button('Restart', 'Restart Vajra Desktop', () => bridge.self('restart'))
      restart.className = 'main'
      actions.push(restart)
    }
    const state = { failed: 'bad', available: 'new', ready: 'new', downloading: 'new', current: 'ok' }[update.status] ?? ''
    const updates = row(state, name, selfUpdateText(update), ...actions)
    const box = make('input')
    box.type = 'checkbox'
    box.checked = own.automatic
    box.setAttribute('aria-label', 'Update this app automatically')
    box.onchange = () => bridge.self(box.checked ? 'automatic' : 'by-hand')
    const label = make('label')
    label.append(box, ' Update automatically')
    updates.firstChild.append(label)
    return [updates, ...menuRow(row, own.menu)]
  }

  function menuRow(row, menu) {
    if (menu === 'other') return []
    const there = menu === 'ours'
    return [row('', 'Applications menu', there ? 'Vajra is in it' : 'Vajra is not in it yet', button(there ? 'Remove' : 'Add', `${there ? 'Remove from' : 'Add to'} the applications menu`, () => bridge.self(there ? 'remove-menu' : 'add-menu')))]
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
    const now = JSON.stringify([state.self, state.tools, state.defaults, state.hidden, state.vajraInUse, state.checking])
    if (now === drawn) return
    drawn = now
    const focused = document.activeElement?.id || document.activeElement?.getAttribute('aria-label')
    at('self').replaceChildren(...selfRows(state.self))
    at('tools').replaceChildren(...state.tools.map(tool => toolRow(tool, state, several)))
    if (state.tools.length === 0) at('tools').append(make('p', 'quiet', state.checking ? 'Looking…' : 'Vajra did not list its sessions, so nothing was looked at. Check again in a moment.'))
    at('defaults').replaceChildren(...(state.defaults ?? []).map(defaultRow))
    if (state.defaults === null) at('defaults').append(make('p', 'quiet', state.checking ? 'Looking…' : 'The vajra in use did not list them.'))
    if (focused) [...document.querySelectorAll('#settings-page button, #settings-page select, #settings-page input')].find(one => one.getAttribute('aria-label') === focused || one.id === focused)?.focus()
  }

  const SHOWN_SESSIONS = 8
  const STARTS = [['shell', 'Shell'], ['claude', 'Claude Code'], ['opencode', 'OpenCode'], ['codex', 'Codex']]
  // The project whose next session may commit. Asked for each session anew: Vajra never keeps it on.
  let commitIn = null
  let filesOpen = false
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
    if (project.path !== '') {
      const fresh = button('+ New session', `New session in ${project.name}`, () => bridge.project(project.path, true))
      fresh.id = 'new-session'
      fresh.className = 'plain'
      list.append(fresh)
    }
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

  function choice(id, name, options, value, pick) {
    const list = document.createElement('select')
    list.id = id
    list.setAttribute('aria-label', name)
    for (const [key, text] of options) {
      const option = make('option', '', text)
      option.value = key
      list.append(option)
    }
    list.value = value
    // It shows what was saved, not what was picked: the app may refuse, or the person change their mind.
    list.onchange = () => { const wanted = list.value; list.value = value; pick(wanted) }
    return list
  }

  const ACCESS = { read: 'Read only', edit: 'Edit', hidden: 'Hidden' }

  function entryRow(entry) {
    const item = make('div', 'item')
    const row = make('div', 'row')
    const about = make('div', 'about')
    about.append(make('div', 'name', entry.path))
    if (entry.missing) about.append(make('div', 'sub new', 'Not there any more, so it is left out'))
    else if (entry.secrets.length > 0) about.append(make('div', 'sub', `${entry.secrets.join(', ')} stays hidden${entry.access === 'edit' ? `, and new files can only be made in the folders inside ${entry.path}` : ''}`))
    else if (!entry.folder && entry.access === 'edit') about.append(make('div', 'sub', entry.path === 'pnpm-lock.yaml' ? 'pnpm replaces this file, which is not possible for a file by itself: run pnpm add yourself' : 'Can be changed, not replaced or deleted'))
    else if (entry.choices.length === 1) about.append(make('div', 'sub', 'Looks like a secret, so Vajra always hides it'))
    row.append(about)
    if (entry.choices.length > 1) row.append(choice(`access-${entry.path}`, `What agents may do with ${entry.path}`, entry.choices.map(one => [one, one === 'read' && entry.missing ? 'Remove' : ACCESS[one]]), entry.access, wanted => bridge.setupAccess(entry.path, wanted)))
    else row.append(make('span', 'fixed', ACCESS[entry.access]))
    item.append(row)
    return item
  }

  function portRow(kind, name, about, ports) {
    const item = make('div', 'item')
    const row = make('div', 'row')
    const text = make('label', 'about')
    text.append(make('div', 'name', name), make('div', 'sub', about))
    const box = document.createElement('input')
    box.type = 'text'
    box.id = `ports-${kind}`
    box.placeholder = 'None'
    box.value = ports.join(', ')
    text.htmlFor = box.id
    box.onchange = () => bridge.setupPorts(kind, box.value)
    row.append(text, box)
    item.append(row)
    return item
  }

  function settingRow(setting) {
    const word = value => value.charAt(0).toUpperCase() + value.slice(1)
    const item = make('div', 'item')
    const row = make('div', 'row')
    const about = make('div', 'about')
    about.append(make('div', 'name', setting.label), make('div', setting.risk === null ? 'sub' : 'sub new', setting.risk ?? setting.about))
    if (setting.own === null) for (const one of setting.usual) about.append(make('div', one.risk === null ? 'sub' : 'sub new', `${one.agents.join(', ')}: ${word(one.value)}, from ${one.agents.length === 1 ? 'its' : 'their'} own configuration.${one.risk === null ? '' : ` ${one.risk}`}`))
    const options = [['', `As usual (${[word(setting.inherited), ...setting.usual.map(one => `${one.agents.join(', ')}: ${word(one.value)}`)].join('; ')})`], ...setting.values.map(value => [value, word(value)])]
    row.append(sign(setting.risk === null && (setting.own !== null || setting.usual.every(one => one.risk === null)) ? 'ok' : 'new'), about, choice(`project-${setting.name}`, setting.label, options, setting.own ?? '', wanted => bridge.setupSetting(setting.name, wanted === '' ? null : wanted)))
    item.append(row)
    return item
  }

  function setupPage(state, project) {
    const { entries, settings, loading, failed } = state.configuring
    const top = make('div', 'heading')
    const done = button('Done', 'Done setting up', () => bridge.setup(false))
    done.id = 'setup-done'
    done.className = 'main'
    top.append(make('h1', '', `Set up ${project.name}`), done)

    const files = make('section', '')
    const heading = make('div', 'heading')
    // Deeper folders and what is gone stand with the folders; the many files at the top are folded.
    const shown = entries.filter(one => one.folder || one.missing || one.access === 'edit')
    const rest = entries.filter(one => !shown.includes(one))
    const all = button('Allow all', 'Let agents edit everything listed', () => bridge.setupAll('edit', (filesOpen ? entries : shown).map(one => one.path)))
    const none = button('Allow none', 'Let agents edit nothing', () => bridge.setupAll('read'))
    all.id = 'allow-all'
    none.id = 'allow-none'
    all.className = none.className = 'plain'
    heading.append(make('h2', '', 'What agents may change'), all, none)
    const list = make('div', '')
    list.append(...shown.map(entryRow))
    if (failed) list.append(make('p', 'new', 'Vajra could not search this project for secrets, so nothing can be chosen and no session starts here. Run “vajra init --json” in its folder to see why.'))
    else if (loading) list.append(make('p', 'quiet', 'Looking for secrets to hide…'))
    else if (entries.length === 0) list.append(make('p', 'quiet', 'This folder is empty. Agents can make new files in it.'))
    if (rest.length > 0) {
      const more = button(`${filesOpen ? 'Hide' : 'Show'} ${rest.length} more file${rest.length === 1 ? '' : 's'}`, 'Files at the top of the project', () => { filesOpen = !filesOpen; renderProjects(lastState) })
      more.id = 'more-files'
      more.className = 'plain'
      more.setAttribute('aria-expanded', String(filesOpen))
      if (filesOpen) list.append(...rest.map(entryRow))
      list.append(more)
    }
    const deeper = button('Allow a folder further inside…', 'Pick a folder further inside that agents may edit', () => bridge.setupFolder())
    deeper.id = 'deeper'
    deeper.className = 'plain'
    list.append(deeper)
    files.append(heading, make('p', 'quiet', 'Agents can read the project, except what is hidden. They change existing files only where you choose Edit.'), list)

    const ports = make('section', '')
    ports.append(make('h2', '', 'Ports'), make('p', 'quiet', 'A session has a network of its own, so servers on either side cannot see each other until you say so.'),
      portRow('publish', 'Servers agents run', 'Opens them in your browser, such as 3000 for a web app.', state.setup.publish),
      portRow('reach', 'Servers on this machine', 'Lets agents use them, such as 5432 for a database.', state.setup.reach))

    const own = make('section', '')
    own.append(make('h2', '', 'Settings for this project'), make('p', 'quiet', 'Kept by Vajra, so they count on the command line too. Running sessions keep theirs.'))
    if (settings === null) own.append(make('p', 'quiet', loading ? 'Looking…' : 'The vajra in use did not list them.'))
    else own.append(...settings.map(settingRow))
    return [top, make('div', 'path', project.path), files, ports, own]
  }

  // What agents may do here, in one line.
  function setupLine(state) {
    const { edit, publish, reach } = state.setup
    const line = make('div', 'row standing')
    const names = edit.length > 4 ? `${edit.slice(0, 3).join(', ')} and ${edit.length - 3} more` : edit.join(', ')
    const about = make('div', 'about')
    about.append(make('div', edit.length === 0 ? 'sub new' : 'sub', edit.length === 0 ? 'Agents can only read the files here. Choose what they may change.' : `Agents may edit ${names}`))
    const ports = [...publish.map(port => `opens ${port}`), ...reach.map(port => `reaches ${port}`)]
    if (ports.length > 0) about.append(make('div', 'sub', `Ports: ${ports.join(', ')}`))
    const change = button('Configure', 'Configure this project', () => bridge.setup(true))
    change.id = 'configure'
    line.append(sign(edit.length === 0 ? 'new' : 'ok'), about, change)
    return line
  }

  function homePage(state) {
    const project = [...state.projects, ...state.others].find(one => one.path === state.current)
    if (project !== undefined && state.configuring !== null) return setupPage(state, project)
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
      for (const [agent, name] of STARTS) {
        if (state.hidden.includes(agent)) continue
        const start = button(name, `Start ${name} in ${project.name}`, () => { const commit = commitIn === project.path; commitIn = null; bridge.start(project.path, agent, commit) })
        start.id = `home-start-${agent}`
        starts.append(start)
      }
      if (state.setup !== null) parts.push(setupLine(state))
      parts.push(starts)
      if (state.setup?.git) {
        const label = make('label', 'commit quiet')
        const box = document.createElement('input')
        box.type = 'checkbox'
        box.id = 'commit'
        box.checked = commitIn === project.path
        box.onchange = () => { commitIn = box.checked ? project.path : null }
        label.append(box, ' Let the next session commit to Git')
        parts.push(label)
      } else if (state.setup?.gitAbove) parts.push(make('p', 'commit quiet', 'This folder is part of a bigger Git repository. Git works in sessions only when you open the repository’s top folder.'))
    }
    parts.push(make('h2', '', 'History'))
    if (project.sessions.length === 0) parts.push(make('p', 'quiet', 'Nothing has run here yet.'))
    return [...parts, ...project.sessions.map(session => sessionLine(session, state, true))]
  }

  function renderProjects(state) {
    // Ticked for the project it stood under, not for the one the person went to.
    if (state.setup?.git !== true || commitIn !== state.current) commitIn = null
    at('home').classList.toggle('wide-open', !state.sidebar)
    at('sidebar').setAttribute('aria-expanded', String(state.sidebar))
    // Drawn again only when something changed; the day is there because "Yesterday" depends on it.
    const now = JSON.stringify([state.projects, state.others, state.current, state.viewing, state.sidebar, state.hidden, state.sessions, state.setup, state.configuring, commitIn, othersOpen, filesOpen, new Date().toDateString()])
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
    // What is being typed stays, whatever else changed.
    const typing = document.activeElement?.type === 'text' ? [document.activeElement.value, document.activeElement.selectionStart] : null
    at('home-body').replaceChildren(...homePage(state))
    if (focused) {
      const box = document.getElementById(focused)
      if (typing !== null && box !== null) {
        box.value = typing[0]
        box.setSelectionRange(typing[1], typing[1])
      }
      box?.focus()
    }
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
    at('helpers-section').hidden = !state.panels.helpers
    at('machine').hidden = state.panels.machine === null
    at('machine').textContent = state.panels.machine?.text ?? ''
    at('machine').className = state.panels.machine?.warn ? 'warn' : 'ok'
    at('dashboard').setAttribute('aria-pressed', String(state.dashboard && !state.settings))
    const outdated = state.tools.filter(tool => tool.outdated === true).length
    at('settings').textContent = outdated > 0 ? `Settings · ${outdated}` : 'Settings'
    at('restart').hidden = state.self.own?.update.status !== 'ready'
    renderProjects(state)
    renderSettings(state)
  }

  at('open-project').onclick = () => bridge.openProject()
  at('restart').onclick = () => bridge.self('restart')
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
