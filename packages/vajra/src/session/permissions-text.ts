import { hasGrants, type PermissionRecord } from './permissions-db.js'

// Recorded names and paths come from the project and the command line, so they are untrusted: the caller says how to make them safe.
export function describePermissions(record: PermissionRecord, safe: (text: string) => string): string[] {
  const list = (items: readonly string[]): string => (items.length === 0 ? 'none' : items.map(safe).join(', '))
  const { overrides, view, network, env, kernel, consent } = record
  return [
    `rules from ${safe(record.policySource)} · git ${record.git} · env ${env.mode}`,
    `writable: ${list(view.writable)}`,
    `new files allowed in: ${list(view.creatable)}`,
    `hidden: ${list(view.hidden)}`,
    `network: ${network.mode}${network.mode === 'open' ? '' : `: ${list(network.hosts)}`}`,
    `outside the project, read: ${list(kernel.readOnly)}`,
    `outside the project, read and write: ${list(kernel.readWrite)}`,
    `tool cache: ${safe(kernel.cache)}`,
    hasGrants(overrides) || overrides.network !== null || overrides.git !== null || overrides.from !== null
      ? `given for this session: ${[
          ...overrides.allowWrite.map(path => `--allow-write ${safe(path)}`),
          ...overrides.allowDelete.map(path => `--allow-delete ${safe(path)}`),
          ...overrides.denyRead.map(path => `--deny-read ${safe(path)}`),
          ...(overrides.network === null ? [] : [`--network ${overrides.network}`]),
          ...(overrides.git === null ? [] : [`--git ${overrides.git}`]),
          ...(overrides.from === null ? [] : [`--permissions-from ${safe(overrides.from)}`]),
        ].join(' ')}`
      : 'given for this session: nothing',
    ...(consent.looser.length > 0 ? [`looser than the defaults: ${list(consent.looser)} (${consent.trusted ? 'you had trusted this file' : 'not applied'})`] : []),
    ...record.ignored.map(line => `ignored: ${safe(line.replace(/^vajra: ignored /, ''))}`),
  ]
}
