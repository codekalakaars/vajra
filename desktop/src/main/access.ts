// Which view may ask the app for what. A view's page draws text an agent wrote, so nothing it says
// about itself is believed: the answer comes from what the app recorded when it made the view.

export type ViewKind = 'bar' | 'terminal'

export interface ViewEntry {
  kind: ViewKind
  /** The only address this view's requests may come from. */
  url: string
  /** A terminal view's one session. It is never taken from the request. */
  session?: number
}

export const CHANNELS = {
  'bar:state': 'bar',
  'bar:new': 'bar',
  'bar:open-project': 'bar',
  'bar:project': 'bar',
  'bar:forget-project': 'bar',
  'bar:session': 'bar',
  'bar:sidebar': 'bar',
  'bar:setup': 'bar',
  'bar:setup-access': 'bar',
  'bar:setup-all': 'bar',
  'bar:setup-folder': 'bar',
  'bar:setup-ports': 'bar',
  'bar:setup-setting': 'bar',
  'bar:select': 'bar',
  'bar:close': 'bar',
  'bar:dashboard': 'bar',
  'bar:panel': 'bar',
  'bar:settings': 'bar',
  'bar:check': 'bar',
  'bar:update-all': 'bar',
  'bar:self': 'bar',
  'bar:tool': 'bar',
  'bar:show-agent': 'bar',
  'bar:default': 'bar',
  'term:ready': 'terminal',
  'term:input': 'terminal',
  'term:resize': 'terminal',
  'term:ack': 'terminal',
} as const satisfies Record<string, ViewKind>

export type Channel = keyof typeof CHANNELS

export interface Sender {
  id: number
  isMainFrame: boolean
  url: string
}

export class ViewRegistry {
  private readonly views = new Map<number, ViewEntry>()

  set(id: number, entry: ViewEntry): void {
    this.views.set(id, entry)
  }

  delete(id: number): void {
    this.views.delete(id)
  }

  /** The sender's entry when it may use `channel`, else null. */
  authorize(channel: Channel, sender: Sender): ViewEntry | null {
    const entry = this.views.get(sender.id)
    if (entry === undefined) return null
    if (!Object.hasOwn(CHANNELS, channel) || CHANNELS[channel] !== entry.kind) return null
    if (!sender.isMainFrame || sender.url !== entry.url) return null
    return entry
  }
}
