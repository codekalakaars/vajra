import vm from 'node:vm'

// Unknown property access throws (elements are Proxies): a typo like element.textcontent fails loudly instead of silently doing nothing, and every textContent write is recorded so a test can assert hostile strings only ever travelled through textContent.

// Page errors thrown inside .then() callbacks surface as unhandled rejections, not synchronous throws; collect them (one listener, installed on first use) so a harness flush can assert none happened.
export const pageErrors = []
let listening = false
function listenForPageErrors() {
  if (listening) return
  listening = true
  process.on('unhandledRejection', error => { pageErrors.push(error) })
}

const VOID_TAGS = new Set(['meta', 'input', 'br', 'hr', 'link', 'img'])

const ELEMENT_PROPS = [
  'tagName', 'className', 'id', 'hidden', 'disabled', 'value', 'checked', 'type',
  'title', 'placeholder', 'readOnly', 'scrollTop', 'onclick', 'oninput', 'onchange', 'onkeydown', 'onscroll',
  'href', 'download', 'open', 'ontoggle', 'onclose', 'oncancel',
  'style', 'dataset', '_attributes', '_nodes', '_text', '_parent', '_harness', '_isElement', '_focused', '_selected', '_selection',
]

function matchesSimple(element, selector) {
  if (/[\s>+*[\],:]/.test(selector)) throw new Error(`fake-dom: unsupported selector ${JSON.stringify(selector)} (simple #id, .class or tag only)`)
  let tag = null
  let id = null
  let cls = null
  const hash = selector.indexOf('#')
  const dot = selector.indexOf('.')
  if (hash >= 0) { tag = selector.slice(0, hash) || null; id = selector.slice(hash + 1) }
  else if (dot >= 0) { tag = selector.slice(0, dot) || null; cls = selector.slice(dot + 1) }
  else tag = selector
  if (tag && element.tagName.toLowerCase() !== tag.toLowerCase()) return false
  if (id !== null && element.id !== id) return false
  if (cls !== null && !element.className.split(/\s+/).includes(cls)) return false
  return true
}

function walk(element, visit) {
  if (!element) return
  visit(element)
  for (const child of element.childNodes) {
    if (child._isElement) walk(child, visit)
  }
}

class FakeText {
  constructor(text) {
    this._isElement = false
    this.textContent = text
  }
}

class FakeElement {
  constructor(tagName, harness) {
    this.tagName = String(tagName).toUpperCase()
    this.className = ''
    this.id = ''
    this.hidden = false
    this.disabled = false
    this.value = ''
    this.checked = false
    this.type = ''
    this.title = ''
    this.placeholder = ''
    this.readOnly = false
    this.href = ''
    this.download = ''
    this.open = false
    this.ontoggle = null
    this.onclose = null
    this.oncancel = null
    this.scrollTop = 0
    this.onclick = null
    this.oninput = null
    this.onchange = null
    this.style = {}
    this.dataset = {}
    this._attributes = {}
    this._nodes = []
    this._text = ''
    this._parent = null
    this._harness = harness
    this._isElement = true
    this._focused = false
    this._selected = false
    this._selection = null
  }

  get children() { return this._nodes.filter(node => node._isElement) }
  get childNodes() { return [...this._nodes] }
  get parentNode() { return this._parent }

  get textContent() {
    let out = this._text
    for (const node of this._nodes) out += node.textContent
    return out
  }

  set textContent(value) {
    const text = value === null || value === undefined ? String(value) : String(value)
    this._nodes = []
    this._text = text
    if (this._harness) {
      this._harness.textWrites.push({ tag: this.tagName.toLowerCase(), id: this.id || null, className: this.className || null, text })
    }
  }

  describe() {
    return `<${this.tagName.toLowerCase()}${this.id ? `#${this.id}` : ''}${this.className ? `.${this.className.split(/\s+/).join('.')}` : ''}>`
  }

  appendChild(child) {
    if (!child || typeof child !== 'object') throw new Error(`fake-dom: appendChild on ${this.describe()} got ${child}`)
    if (child._parent) {
      const siblings = child._parent._nodes
      const at = siblings.indexOf(child)
      if (at >= 0) siblings.splice(at, 1)
    }
    child._parent = this
    this._nodes.push(child)
    return child
  }

  replaceChildren(...nodes) {
    for (const node of this._nodes) node._parent = null
    this._nodes = []
    this._text = ''
    for (const node of nodes) this.appendChild(node)
  }

  removeChild(child) {
    const at = this._nodes.indexOf(child)
    if (at < 0) throw new Error(`fake-dom: removeChild on ${this.describe()}: not a child`)
    this._nodes.splice(at, 1)
    child._parent = null
    return child
  }

  setAttribute(name, value) {
    const text = String(value)
    this._attributes[name] = text
    if (name === 'id') this.id = text
    else if (name === 'class') this.className = text
    else if (name.startsWith('data-')) this.dataset[name.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase())] = text
  }

  getAttribute(name) { return name in this._attributes ? this._attributes[name] : null }

  removeAttribute(name) {
    delete this._attributes[name]
    if (name === 'hidden') this.hidden = false
    else if (name === 'disabled') this.disabled = false
  }

  focus() {
    this._focused = true
    if (this._harness) {
      this._harness.focusedElement = this
      this._harness.focusCalls.push(this)
      if (this._harness.document) this._harness.document.activeElement = this
    }
  }

  scrollIntoView() {
    if (this._harness) this._harness.scrollCalls.push(this)
  }

  click() {
    if (this._harness) this._harness.anchorClicks.push({ tag: this.tagName.toLowerCase(), href: this.href ?? null, download: this.download ?? null, text: this.textContent })
    if (typeof this.onclick === 'function') return this.onclick({ preventDefault: () => {}, target: this })
    return undefined
  }

  remove() {
    if (this._parent) this._parent.removeChild(this)
  }

  select() { this._selected = true }

  setSelectionRange(start, end) { this._selection = [start, end] }

  // A modal dialog's two entry points, modelled only as far as a page can
  // tell: opening an open dialog is an error, opening moves focus to the
  // first button inside, and closing fires the close handler the page
  // registered (which is how Esc and the backdrop reach it too).
  showModal() {
    if (this.open) throw new Error('fake-dom: showModal on an already-open dialog')
    this.open = true
    if (this._harness) this._harness.dialogCalls.push({ method: 'showModal', id: this.id || null })
    let firstButton = null
    walk(this, element => { if (firstButton === null && element !== this && element.tagName === 'BUTTON' && !element.disabled) firstButton = element })
    if (firstButton) firstButton.focus()
  }

  close() {
    if (!this.open) return
    this.open = false
    if (this._harness) this._harness.dialogCalls.push({ method: 'close', id: this.id || null })
    if (typeof this.onclose === 'function') this.onclose({ target: this })
  }

  querySelector(selector) { return this.querySelectorAll(selector)[0] ?? null }

  querySelectorAll(selector) {
    const out = []
    walk(this, element => { if (element !== this && matchesSimple(element, selector)) out.push(element) })
    return out
  }
}

function strictElement(element) {
  return new Proxy(element, {
    get(target, prop, receiver) {
      if (typeof prop === 'symbol') return Reflect.get(target, prop, receiver)
      if (prop === 'then') return undefined
      if (prop in target) {
        const value = Reflect.get(target, prop, receiver)
        return typeof value === 'function' ? value.bind(receiver) : value
      }
      throw new Error(`fake-dom: ${target.describe()} touched unsupported property ${JSON.stringify(prop)} (the stub does not provide it)`)
    },
    set(target, prop, value, receiver) {
      if (typeof prop !== 'string') return Reflect.set(target, prop, value, receiver)
      if (prop in target || ELEMENT_PROPS.includes(prop)) return Reflect.set(target, prop, value, receiver)
      throw new Error(`fake-dom: ${target.describe()} set unsupported property ${JSON.stringify(prop)} (the stub does not provide it)`)
    },
  })
}

class FakeDocument {
  constructor(harness, body) {
    this._harness = harness
    this.body = body
    this.documentElement = body
    this.activeElement = null
    this._listeners = {}
  }

  addEventListener(type, callback) {
    if (!this._listeners[type]) this._listeners[type] = []
    this._listeners[type].push(callback)
  }

  removeEventListener(type, callback) {
    const list = this._listeners[type]
    if (!list) return
    const at = list.indexOf(callback)
    if (at >= 0) list.splice(at, 1)
  }

  getElementById(id) {
    let found = null
    walk(this.body, element => { if (found === null && element.id === id) found = element })
    return found
  }

  createElement(tagName) { return this._harness._makeElement(tagName) }

  createTextNode(text) { return new FakeText(String(text)) }

  querySelector(selector) { return this.querySelectorAll(selector)[0] ?? null }

  querySelectorAll(selector) {
    const out = []
    walk(this.body, element => { if (matchesSimple(element, selector)) out.push(element) })
    return out
  }
}

function strictDocument(document) {
  return new Proxy(document, {
    get(target, prop, receiver) {
      if (typeof prop === 'symbol') return Reflect.get(target, prop, receiver)
      if (prop === 'then') return undefined
      if (prop in target) {
        const value = Reflect.get(target, prop, receiver)
        return typeof value === 'function' ? value.bind(receiver) : value
      }
      throw new Error(`fake-dom: document touched unsupported property ${JSON.stringify(prop)}`)
    },
    set(target, prop, value, receiver) {
      if (prop in target) return Reflect.set(target, prop, value, receiver)
      throw new Error(`fake-dom: document set unsupported property ${JSON.stringify(String(prop))}`)
    },
  })
}

function buildInitialTree(harness, html) {
  const stripped = html
    .replace(/<!doctype[^>]*>/gi, '')
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, '')
  const body = harness._makeElement('body')
  const stack = [body]
  const tagPattern = /<(\/?)([a-zA-Z][a-zA-Z0-9-]*)((?:\s+[a-zA-Z-]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+))?)*)\s*>|([^<]+)/g
  let match
  while ((match = tagPattern.exec(stripped)) !== null) {
    const [, closing, rawTag, rawAttrs, text] = match
    if (text !== undefined) {
      if (text.trim() !== '') stack[stack.length - 1].appendChild(new FakeText(text.replace(/\s+/g, ' ')))
      continue
    }
    const tag = rawTag.toLowerCase()
    if (closing) {
      for (let i = stack.length - 1; i > 0; i -= 1) {
        if (stack[i].tagName.toLowerCase() === tag) { stack.length = i; break }
      }
      continue
    }
    const element = harness._makeElement(tag)
    for (const attr of (rawAttrs ?? '').matchAll(/([a-zA-Z-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g)) {
      const name = attr[1].toLowerCase()
      const value = attr[2] ?? attr[3] ?? attr[4] ?? ''
      if (name === 'id') element.id = value
      else if (name === 'class') element.className = value
      else if (name === 'type') element.type = value
      else if (name === 'value') element.value = value
      else if (name === 'placeholder') element.placeholder = value
      else if (name === 'hidden') element.hidden = true
      else if (name === 'disabled') element.disabled = true
      else if (name === 'checked') element.checked = true
      else element.setAttribute(name, value)
    }
    stack[stack.length - 1].appendChild(element)
    if (!VOID_TAGS.has(tag)) stack.push(element)
  }
  return body
}

function normalizeRouteResult(result, url) {
  if (result instanceof Error) throw result
  if (result && typeof result === 'object' && ('body' in result || 'status' in result || 'networkError' in result)) {
    if (result.networkError) throw result.networkError instanceof Error ? result.networkError : new Error(String(result.networkError))
    const status = result.status ?? 200
    return {
      ok: status >= 200 && status < 300,
      status,
      statusText: result.statusText ?? '',
      json: async () => result.body,
      text: async () => (typeof result.text === 'string' ? result.text : JSON.stringify(result.body ?? '')),
      headers: { get: name => (result.headers && name.toLowerCase() in result.headers ? result.headers[name.toLowerCase()] : null) },
    }
  }
  if (result === undefined) throw new Error(`fake-dom: no fetch fixture for ${url}`)
  return {
    ok: true, status: 200, statusText: 'OK',
    json: async () => result,
    text: async () => (typeof result === 'string' ? result : JSON.stringify(result)),
    headers: { get: () => null },
  }
}

export class FakePageHarness {
  constructor(html, { routes = {}, hash = '#token=test-token', pathname = '/', port = '', confirm = () => true } = {}) {
    listenForPageErrors()
    this.routes = routes
    this.textWrites = []
    this.fetchCalls = []
    this.confirmCalls = []
    this.focusCalls = []
    this.focusedElement = null
    this.scrollCalls = []
    this.clipboardWrites = []
    this.historyCalls = []
    this.anchorClicks = []
    this.dialogCalls = []
    this.blobs = []
    this.objectUrls = []
    this.revokedUrls = []
    this._errorOffset = pageErrors.length
    this._intervals = []
    this._timeouts = []
    this._nextTimerId = 1

    const body = buildInitialTree(this, html)
    this.document = strictDocument(new FakeDocument(this, body))

    this.location = { hash, pathname, search: '', port, href: `http://127.0.0.1${port ? `:${port}` : ''}${pathname}${hash}` }
    this.history = {
      replaceState: (state, title, url) => {
        this.historyCalls.push({ state, title, url })
        if (typeof url === 'string' && url !== '') this.location.pathname = url.split('#')[0].split('?')[0] || '/'
      },
    }
    this.navigator = {
      clipboard: {
        writeText: async text => { this.clipboardWrites.push(String(text)) },
      },
    }

    const harness = this
    this.window = {
      confirm: text => { harness.confirmCalls.push(String(text)); return confirm(String(text)) },
      navigator: this.navigator,
      location: this.location,
      document: this.document,
    }
    this.fetch = async (url, options = {}) => {
      const method = options.method ?? 'GET'
      const body = options.body === undefined ? undefined : JSON.parse(options.body)
      const call = { url: String(url), method, headers: options.headers ?? {}, body }
      this.fetchCalls.push(call)
      const route = this._routeFor(call.url)
      const routed = typeof route === 'function' ? route(call.url, call) : route
      // A fixture may return a promise it resolves later (a request still in flight while the user
      // switches session), so awaiting it here is what lets a test hold one request open.
      const result = routed && typeof routed.then === 'function' ? await routed : routed
      return normalizeRouteResult(result, call.url)
    }

    this.nowMs = Date.now()
    this._sandbox = {
      document: this.document,
      window: this.window,
      navigator: this.navigator,
      location: this.location,
      history: this.history,
      fetch: this.fetch,
      URLSearchParams,
      Blob,
      URL: Object.assign(class FakeURL extends URL {}, {
        createObjectURL: blob => {
          const url = `blob:fake-${this.objectUrls.length + 1}`
          this.objectUrls.push(url)
          this.blobs.push(blob)
          return url
        },
        revokeObjectURL: url => { this.revokedUrls.push(String(url)) },
      }),
      confirm: this.window.confirm,
      // Date.now() follows a clock the test moves (advanceTime), so a message that stays for a minimum time can be tested without waiting.
      Date: Object.assign(class FakeDate extends Date {}, { now: () => this.nowMs }),
      console: { log: () => {}, warn: () => {}, error: () => {} },
      setInterval: (callback, ms) => {
        const entry = { id: this._nextTimerId++, callback, ms, cleared: false }
        this._intervals.push(entry)
        return entry.id
      },
      clearInterval: id => { const e = this._intervals.find(t => t.id === id); if (e) e.cleared = true },
      setTimeout: (callback, ms) => {
        const entry = { id: this._nextTimerId++, callback, ms, cleared: false }
        this._timeouts.push(entry)
        return entry.id
      },
      clearTimeout: id => { const e = this._timeouts.find(t => t.id === id); if (e) e.cleared = true },
    }
    this._sandbox.window = this._sandbox
    this._sandbox.window.window = this._sandbox
    this._sandbox.self = this._sandbox
  }

  advanceTime(ms) { this.nowMs += ms }

  _makeElement(tagName) { return strictElement(new FakeElement(tagName, this)) }

  _routeFor(url) {
    if (typeof this.routes === 'function') return this.routes(url)
    if (Object.hasOwn(this.routes, url)) return this.routes[url]
    const pathOnly = url.split('?')[0]
    if (Object.hasOwn(this.routes, pathOnly)) return this.routes[pathOnly]
    return undefined
  }

  run(html) {
    const match = html.match(/<script[^>]*>([\s\S]*)<\/script>/)
    if (!match) throw new Error('fake-dom: page HTML has no <script>')
    const context = vm.createContext(this._sandbox)
    new vm.Script(match[1], { filename: 'page-script.js' }).runInContext(context)
    return this
  }

  async flush(rounds = 25) {
    for (let i = 0; i < rounds; i += 1) await new Promise(resolve => setImmediate(resolve))
    const fresh = pageErrors.slice(this._errorOffset)
    if (fresh.length) {
      this._errorOffset = pageErrors.length
      throw new Error(`page script failed asynchronously:\n${fresh.map(e => e && e.stack ? e.stack : String(e)).join('\n---\n')}`)
    }
  }

  async runIntervals() {
    for (const entry of [...this._intervals]) if (!entry.cleared) entry.callback()
    await this.flush()
  }

  async runTimeouts() {
    let guard = 0
    while (this._timeouts.some(t => !t.cleared && !t.fired)) {
      if (++guard > 100) throw new Error('fake-dom: timeouts kept scheduling timeouts')
      for (const entry of this._timeouts) {
        if (entry.cleared || entry.fired) continue
        entry.fired = true
        entry.callback()
      }
      await this.flush()
    }
  }

  get intervals() { return this._intervals }
  get timeouts() { return this._timeouts }

  byId(id) {
    const element = this.document.getElementById(id)
    if (!element) throw new Error(`fake-dom: no element with id ${JSON.stringify(id)}`)
    return element
  }

  textOf(id) { return this.byId(id).textContent }

  all(selector) { return this.document.querySelectorAll(selector) }

  buttons(needle) {
    const out = []
    walk(this.document.body, element => {
      if (element.tagName === 'BUTTON' && element.textContent.includes(needle)) out.push(element)
    })
    return out
  }

  button(needle) {
    const found = this.buttons(needle)
    if (!found.length) throw new Error(`fake-dom: no button containing ${JSON.stringify(needle)}`)
    return found[0]
  }

  visibleText() {
    const parts = []
    const visit = element => {
      if (element.hidden) return
      if ((element.tagName === 'INPUT' || element.tagName === 'TEXTAREA' || element.tagName === 'SELECT') && element.value) parts.push(element.value)
      if (element._text) parts.push(element._text)
      for (const node of element.childNodes) {
        if (node._isElement) visit(node)
        else if (node.textContent) parts.push(node.textContent)
      }
    }
    visit(this.document.body)
    return parts.join('\n')
  }

  click(element) {
    if (!element) throw new Error('fake-dom: click(null)')
    if (element.disabled) throw new Error(`fake-dom: click on disabled ${element.describe()} ${JSON.stringify(element.textContent.slice(0, 60))}`)
    if (typeof element.onclick !== 'function') throw new Error(`fake-dom: ${element.describe()} has no onclick`)
    return element.onclick({ preventDefault: () => {}, target: element })
  }

  input(element, value) {
    element.value = value
    if (typeof element.oninput !== 'function') throw new Error(`fake-dom: ${element.describe()} has no oninput`)
    return element.oninput({ target: element })
  }

  // Keyboard events reach document listeners with the focused element (or the given target) as
  // event.target, matching a browser so a page can ignore shortcuts while typing in a field.
  keydown(key, { target, ctrlKey = false, metaKey = false, altKey = false, shiftKey = false } = {}) {
    let prevented = false
    const event = {
      key,
      target: target ?? this.document.activeElement ?? this.document.body,
      ctrlKey, metaKey, altKey, shiftKey,
      preventDefault() { prevented = true },
    }
    for (const callback of [...(this.document._listeners.keydown ?? [])]) callback(event)
    this.lastKeydownPrevented = prevented
    return event
  }

  change(element, value) {
    if (value !== undefined) element.value = value
    if (typeof element.onchange !== 'function') throw new Error(`fake-dom: ${element.describe()} has no onchange`)
    return element.onchange({ target: element })
  }
}

export function extractScript(html) {
  const match = html.match(/<script[^>]*>([\s\S]*)<\/script>/)
  if (!match) throw new Error('fake-dom: page HTML has no <script>')
  return match[1]
}
