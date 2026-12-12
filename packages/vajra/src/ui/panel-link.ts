import { request as httpRequest } from 'node:http'
import type { StoredSession } from '../activity/log.js'
import { safe } from '../activity/sanitize.js'
import { controlRefusal, isVerifiedVajraPid } from '../cli/session-control.js'
import { readPanelRecord } from '../session/control.js'

// A control page address carries that page's token, so it is offered only after the same checks `vajra status` makes before printing one: a readable panel record for this pid, a start time that still belongs to that pid, a verified vajra process behind it, and a port that answers. Anything less could hand the token to whoever now holds a reused pid or port.

export type PanelLinkResult =
  | { available: true; url: string }
  | { available: false; reason: string }

function panelAnswers(port: number): Promise<boolean> {
  return new Promise(resolve => {
    const req = httpRequest({ host: '127.0.0.1', port, path: '/', method: 'GET', timeout: 1000 }, res => {
      const ok = res.statusCode === 200
      res.resume()
      res.on('end', () => resolve(ok))
      res.on('error', () => resolve(ok))
    })
    req.on('timeout', () => { req.destroy(); resolve(false) })
    req.on('error', () => resolve(false))
    req.end()
  })
}

export async function verifiedPanelUrl(session: StoredSession, env: NodeJS.ProcessEnv = process.env): Promise<string | null> {
  const meta = session.meta
  if (meta.headless === true) return null
  if (!Number.isInteger(meta.pid) || meta.pid <= 0) return null
  const record = readPanelRecord(meta.pid, env)
  if (record === null) return null
  if (typeof meta.procStartTime === 'string' && meta.procStartTime !== '' && record.procStartTime !== meta.procStartTime) return null
  if (!isVerifiedVajraPid(record.pid, record.procStartTime)) return null
  if (!await panelAnswers(record.port)) return null
  return `http://127.0.0.1:${record.port}/#token=${record.token}`
}

function sentence(text: string): string {
  const cleaned = safe(text).trim()
  if (cleaned === '') return 'This session has no verified control page.'
  return cleaned.endsWith('.') ? cleaned : `${cleaned}.`
}

export async function panelLinkForSession(session: StoredSession, env: NodeJS.ProcessEnv = process.env): Promise<PanelLinkResult> {
  const refused = controlRefusal(session)
  if (refused !== null) return { available: false, reason: sentence(refused) }
  const meta = session.meta
  if (meta.headless === true) {
    return { available: false, reason: `Session ${safe(meta.id)} is headless, so it has no control page.` }
  }
  const url = await verifiedPanelUrl(session, env)
  if (url !== null) return { available: true, url }
  const record = readPanelRecord(meta.pid, env)
  return {
    available: false,
    reason: record === null
      ? 'This session has no control page record, so there is no verified address to offer.'
      : "This session's control page could not be verified as answering, so no address is offered.",
  }
}
