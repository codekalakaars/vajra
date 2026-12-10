import { test } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

/**
 * The git config scrubber, unit by unit: every URL form, the deletion rules, git's own syntax
 * (quotes, escapes, continuations, CRLF), fail-closed inputs, and idempotence. Sentinels are
 * obvious fakes; a scrubber that kept one in a place it should have removed fails here.
 */

const dist = join(import.meta.dirname, '..', 'dist')
const { scrubGitConfig, scrubGitIgnore, scrubUrlUserinfo, formatScrubCounts, GitConfigScrubError } = await import(pathToFileURL(join(dist, 'view', 'git-config-scrub.js')).href)

const S = 'TOKEN-IN-URL-SENTINEL'
const cases = [
  ['https userinfo password', `[remote "origin"]\n\turl = https://user:${S}@github.com/org/repo.git\n`, `[remote "origin"]\n\turl = https://github.com/org/repo.git\n`],
  ['token as username', `[remote "origin"]\n\turl = https://ghp_${S}@github.com/org/repo.git\n`, `[remote "origin"]\n\turl = https://github.com/org/repo.git\n`],
  ['empty username token password', `[remote "o"]\n\turl = https://:${S}@h/x.git\n`, `[remote "o"]\n\turl = https://h/x.git\n`],
  ['username only', `[remote "o"]\n\turl = https://${S}@h/x.git\n`, `[remote "o"]\n\turl = https://h/x.git\n`],
  ['ssh url userinfo', `[remote "o"]\n\turl = ssh://user:${S}@h/x.git\n`, `[remote "o"]\n\turl = ssh://h/x.git\n`],
  ['git protocol userinfo', `[remote "o"]\n\turl = git://user:${S}@h/x.git\n`, `[remote "o"]\n\turl = git://h/x.git\n`],
  ['scp style ssh kept', `[remote "o"]\n\turl = git@github.com:org/repo.git\n`, `[remote "o"]\n\turl = git@github.com:org/repo.git\n`],
  ['port kept', `[remote "o"]\n\turl = https://user:${S}@h:8443/x.git\n`, `[remote "o"]\n\turl = https://h:8443/x.git\n`],
  ['ipv6 host kept', `[remote "o"]\n\turl = https://[::1]:8080/x.git\n`, `[remote "o"]\n\turl = https://[::1]:8080/x.git\n`],
  ['ipv6 with userinfo', `[remote "o"]\n\turl = https://user:${S}@[::1]:8080/x.git\n`, `[remote "o"]\n\turl = https://[::1]:8080/x.git\n`],
  ['userinfo in trailing comment kept', `[remote "o"]\n\turl = https://user:${S}@h/x.git ; mirror https://a:${S}@h/y\n`, `[remote "o"]\n\turl = https://h/x.git ; mirror https://a:${S}@h/y\n`],
  ['comment line kept whole', `# was https://user:${S}@h/x.git\n[remote "o"]\n\turl = https://h/x.git\n`, `# was https://user:${S}@h/x.git\n[remote "o"]\n\turl = https://h/x.git\n`],
  ['pushurl scrubbed', `[remote "o"]\n\tpushurl = https://user:${S}@h/x.git\n`, `[remote "o"]\n\tpushurl = https://h/x.git\n`],
  ['insteadOf value scrubbed', `[url "https://h/"]\n\tinsteadOf = https://user:${S}@h/\n`, `[url "https://h/"]\n\tinsteadOf = https://h/\n`],
  ['pushInsteadOf value scrubbed', `[url "https://h/"]\n\tpushInsteadOf = https://user:${S}@h/\n`, `[url "https://h/"]\n\tpushInsteadOf = https://h/\n`],
  ['url subsection scrubbed', `[url "https://user:${S}@h/"]\n\tinsteadOf = gh:\n`, `[url "https://h/"]\n\tinsteadOf = gh:\n`],
  ['credential subsection scrubbed', `[credential "https://user:${S}@h"]\n\thelper = store\n`, `[credential "https://h"]\n\thelper = store\n`],
  ['url subsection with trailing comment', `[url "https://user:${S}@h/"] ; the mirror\n\tinsteadOf = gh:\n`, `[url "https://h/"] ; the mirror\n\tinsteadOf = gh:\n`],
  ['quoted url value', `[remote "o"]\n\turl = "https://user:${S}@h/x.git"\n`, `[remote "o"]\n\turl = "https://h/x.git"\n`],
  ['quoted value with escape', `[remote "o"]\n\turl = "https://user:${S}@h/x\\ty.git"\n`, `[remote "o"]\n\turl = "https://h/x\\ty.git"\n`],
  ['unquoted value with escape', `[remote "o"]\n\turl = https://user:${S}@h/x\\ty.git\n`, `[remote "o"]\n\turl = "https://h/x\\ty.git"\n`],
  ['CRLF preserved', `[remote "o"]\r\n\turl = https://user:${S}@h/x.git\r\n\tfetch = +refs/heads/*:refs/remotes/o/*\r\n`, `[remote "o"]\r\n\turl = https://h/x.git\r\n\tfetch = +refs/heads/*:refs/remotes/o/*\r\n`],
  ['tabs separate', `[remote "o"]\n\turl\t=\thttps://user:${S}@h/x.git\n`, `[remote "o"]\n\turl\t=\thttps://h/x.git\n`],
  ['uppercase key', `[remote "o"]\n\tURL = https://user:${S}@h/x.git\n`, `[remote "o"]\n\tURL = https://h/x.git\n`],
  ['mixed case section and subsection', `[Remote "Origin"]\n\tUrl = https://user:${S}@h/x.git\n`, `[Remote "Origin"]\n\tUrl = https://h/x.git\n`],
  ['duplicate keys both scrubbed', `[remote "o"]\n\turl = https://a:${S}@h/1.git\n\turl = https://b:${S}@h/2.git\n`, `[remote "o"]\n\turl = https://h/1.git\n\turl = https://h/2.git\n`],
  ['continuation url', `[remote "o"]\n\turl = https://user:${S}@h/\\\nrepo.git\n`, `[remote "o"]\n\turl = https://h/repo.git\n`],
  ['continuation in kept value verbatim', `[alias]\n\tlong = one \\\n\ttwo ${S}\n`, `[alias]\n\tlong = one \\\n\ttwo ${S}\n`],
  ['empty value kept', `[remote "o"]\n\turl =\n`, `[remote "o"]\n\turl =\n`],
  ['bare key kept', `[core]\n\tbare\n`, `[core]\n\tbare\n`],
  ['email value kept', `[user]\n\tname = Dev\n\temail = dev${S}@example.com\n`, `[user]\n\tname = Dev\n\temail = dev${S}@example.com\n`],
  ['path with at kept', `[remote "o"]\n\turl = /srv/@mirror/repo.git\n`, `[remote "o"]\n\turl = /srv/@mirror/repo.git\n`],
  ['at sign in url path kept', `[remote "o"]\n\turl = https://h/@org/repo.git\n`, `[remote "o"]\n\turl = https://h/@org/repo.git\n`],
  ['no trailing newline', `[remote "o"]\n\turl = https://user:${S}@h/x.git`, `[remote "o"]\n\turl = https://h/x.git`],
  ['submodule url', `[submodule "sub"]\n\turl = https://user:${S}@h/sub.git\n`, `[submodule "sub"]\n\turl = https://h/sub.git\n`],
  ['http proxy url', `[http]\n\tproxy = https://user:${S}@proxy:3128\n`, `[http]\n\tproxy = https://proxy:3128\n`],
  ['deprecated remote section', `[remote.origin]\n\turl = https://user:${S}@h/x.git\n`, `[remote.origin]\n\turl = https://h/x.git\n`],
  ['leading whitespace kept', `   [remote "o"]\n\t\turl = https://user:${S}@h/x.git\n`, `   [remote "o"]\n\t\turl = https://h/x.git\n`],
  ['extraHeader deleted', `[http]\n\textraheader = AUTHORIZATION: basic ${S}\n\tsslVerify = true\n`, `[http]\n\tsslVerify = true\n`],
  ['http url extraheader deleted', `[http "https://h"]\n\textraHeader = Bearer ${S}\n[core]\n\tbare = true\n`, `[http "https://h"]\n[core]\n\tbare = true\n`],
  ['cookiefile deleted', `[http]\n\tcookieFile = /home/x/cookies.txt\n`, `[http]\n`],
  ['credential helper plain kept', `[credential]\n\thelper = store\n`, `[credential]\n\thelper = store\n`],
  ['credential helper with password deleted', `[credential]\n\thelper = store --password=${S}\n`, `[credential]\n`],
  ['credential helper with token deleted', `[credential "https://h"]\n\thelper = !f() { echo token=${S}; }; f\n`, `[credential "https://h"]\n`],
  ['include kept verbatim', `[include]\n\tpath = ../extra.conf\n[includeIf "gitdir:~/work/"]\n\tpath = ~/work.conf\n`, `[include]\n\tpath = ../extra.conf\n[includeIf "gitdir:~/work/"]\n\tpath = ~/work.conf\n`],
  ['ordinary settings kept', `[core]\n\trepositoryformatversion = 0\n\tbare = false\n[branch "main"]\n\tremote = origin\n\tmerge = refs/heads/main\n[alias]\n\tst = status\n`, `[core]\n\trepositoryformatversion = 0\n\tbare = false\n[branch "main"]\n\tremote = origin\n\tmerge = refs/heads/main\n[alias]\n\tst = status\n`],
  ['secret key in continuation deleted whole', `[x]\n\ttoken = abc\\\ndef-${S}\n\tkeep = yes\n`, `[x]\n\tkeep = yes\n`],
  ['empty file', ``, ``],
  ['only comments', `# hi ; there\n; another https://u:${S}@h\n`, `# hi ; there\n; another https://u:${S}@h\n`],
]

for (const [name, input, expected] of cases) {
  test(`scrub: ${name}`, () => {
    const result = scrubGitConfig(input)
    assert.equal(result.text, expected)
    // Round-trip: scrubbing the output again changes nothing.
    assert.equal(scrubGitConfig(result.text).text, result.text)
  })
}

for (const key of ['token', 'Token', 'password', 'passwd', 'secret', 'apikey', 'apiKey', 'api-key', 'authorization', 'bearer', 'myTokenValue']) {
  test(`scrub: secret-named key ${key} is deleted`, () => {
    const input = `[github]\n\t${key} = ${S}\n\tkeep = yes\n`
    const result = scrubGitConfig(input)
    assert.equal(result.text, `[github]\n\tkeep = yes\n`)
    assert.equal(result.counts.keys, 1)
    assert.ok(!result.text.includes(S))
  })
}

test('scrub: counts name categories, never values', () => {
  const input = `[remote "o"]\n\turl = https://user:${S}@h/x.git\n[http]\n\textraheader = AUTHORIZATION: basic ${S}\n[github]\n\ttoken = ${S}\n`
  const result = scrubGitConfig(input)
  assert.deepEqual(result.counts, { urls: 1, headers: 1, keys: 1, credentialHelpers: 0, cookieFiles: 0 })
  const line = formatScrubCounts(result.counts)
  assert.equal(line, 'vajra: git config: removed credentials from 1 URL, 1 header and 1 secret-named key (values not shown)\n')
  assert.ok(!line.includes(S))
  assert.equal(formatScrubCounts({ urls: 0, headers: 0, keys: 0, credentialHelpers: 0, cookieFiles: 0 }), null)
})

test('scrub: nothing removed when nothing secret is present', () => {
  const result = scrubGitConfig('[user]\n\tname = Dev\n')
  assert.deepEqual(result.removed, [])
  assert.equal(formatScrubCounts(result.counts), null)
})

for (const [name, input] of [
  ['unterminated quote', `[x]\n\ta = "never closed ${S}\n`],
  ['unterminated section', `[x\n\ta = 1\n`],
  ['bad section characters', `[x!]\n\ta = 1\n`],
  ['garbage line', `[x]\n!!! ${S}\n`],
  ['equals with no key', `[x]\n\t= ${S}\n`],
  ['bad escape', `[x]\n\ta = bad\\qesc ${S}\n`],
  ['key starting with a digit', `[x]\n\t1abc = ${S}\n`],
  ['bare key with a comment', `[x]\n\tbare ; note ${S}\n`],
  ['underscore in key', `[x]\n\ta_b = ${S}\n`],
  ['continuation past end of file', `[x]\n\ta = one\\`],
  ['binary content', `[x]\n\ta = \0${S}\n`],
  ['control content', `[x]\n\ta = \x07${S}\n`],
]) {
  test(`scrub refuses: ${name}`, () => {
    assert.throws(() => scrubGitConfig(input), GitConfigScrubError)
  })
}

test('scrub refuses a file larger than 1 MiB', () => {
  const input = `[x]\n\ta = ${'y'.repeat(1024 * 1024)}\n`
  assert.throws(() => scrubGitConfig(input), /larger than/)
})

test('scrubUrlUserinfo direct forms', () => {
  assert.equal(scrubUrlUserinfo(`https://user:${S}@h/x`), 'https://h/x')
  assert.equal(scrubUrlUserinfo('https://h/x'), 'https://h/x')
  assert.equal(scrubUrlUserinfo('https://@h/x'), 'https://h/x')
  assert.equal(scrubUrlUserinfo('https://a@b@c/x'), 'https://c/x')
  assert.equal(scrubUrlUserinfo('git@h:org/repo.git'), 'git@h:org/repo.git')
  assert.equal(scrubUrlUserinfo('user@example.com'), 'user@example.com')
  assert.equal(scrubUrlUserinfo('/path/@x'), '/path/@x')
  assert.equal(scrubUrlUserinfo(`https://h:8080/@x`), 'https://h:8080/@x')
})

test('scrubGitIgnore removes url userinfo on pattern lines only', () => {
  const input = `*.log\n# see https://user:${S}@h/x\nhttps://user:${S}@h/pattern\n`
  const result = scrubGitIgnore(input)
  assert.equal(result.text, `*.log\n# see https://user:${S}@h/x\nhttps://h/pattern\n`)
  assert.equal(result.counts.urls, 1)
})

test('property: generated scrubbed-position sentinels never survive', () => {
  // Deterministic pseudo-random combinations of schemes, userinfo shapes, hosts and key kinds;
  // the sentinel is placed only where the scrubber must remove it.
  let seed = 1234567
  const rand = () => {
    seed = (seed * 1103515245 + 12345) % 2147483648
    return seed / 2147483648
  }
  const schemes = ['https', 'http', 'ssh', 'git', 'ftp']
  const hosts = ['github.com', 'h:8443', '[::1]:8080', 'example.invalid']
  const userinfos = [`user:${S}`, `${S}`, `:${S}`, `u%20ser:${S}`]
  for (let round = 0; round < 200; round++) {
    const scheme = schemes[Math.floor(rand() * schemes.length)]
    const host = hosts[Math.floor(rand() * hosts.length)]
    const userinfo = userinfos[Math.floor(rand() * userinfos.length)]
    const path = `/org/repo-${round}.git`
    const forms = [
      `[remote "o"]\n\turl = ${scheme}://${userinfo}@${host}${path}\n`,
      `[remote "o"]\n\tpushurl = ${scheme}://${userinfo}@${host}${path}\n`,
      `[url "${scheme}://${userinfo}@${host}/"]\n\tinsteadOf = x${round}:\n`,
      `[url "https://h/"]\n\tinsteadOf = ${scheme}://${userinfo}@${host}/\n`,
      `[github]\n\ttoken = ${S}-${round}\n\tkeep = yes\n`,
      `[http]\n\textraheader = AUTHORIZATION: basic ${S}\n`,
      `[credential]\n\thelper = store --password=${S}\n`,
      `[remote "o"]\n\turl = "${scheme}://${userinfo}@${host}${path}"\n`,
    ]
    for (const input of forms) {
      const once = scrubGitConfig(input)
      assert.ok(!once.text.includes(S), `sentinel survived in ${JSON.stringify(once.text)}`)
      assert.equal(scrubGitConfig(once.text).text, once.text, 'scrubbing is idempotent')
    }
  }
})

test('scrub: a full realistic config keeps its meaning', () => {
  const input = [
    '[core]',
    '\trepositoryformatversion = 0',
    '\tfilemode = true',
    '\tbare = false',
    '[remote "origin"]',
    `\turl = https://dev:${S}@github.com/org/repo.git`,
    '\tfetch = +refs/heads/*:refs/remotes/origin/*',
    '[branch "main"]',
    '\tremote = origin',
    '\tmerge = refs/heads/main',
    '[url "https://github.com/"]',
    '\tinsteadOf = gh:',
    '[user]',
    '\tname = Dev',
    '\temail = dev@example.com',
    '[credential]',
    '\thelper = store',
    '[alias]',
    '\tst = status --short',
    '',
  ].join('\n')
  const result = scrubGitConfig(input)
  assert.ok(!result.text.includes(S))
  assert.match(result.text, /url = https:\/\/github\.com\/org\/repo\.git/)
  assert.match(result.text, /helper = store/)
  assert.match(result.text, /insteadOf = gh:/)
})
