import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const load = path => import(pathToFileURL(join(import.meta.dirname, '..', 'dist', path)).href)
const { BUILT_IN_COMMANDS, judgeCommand, parseCommandsPolicy, resolveCommandRules, splitCommand } = await load('guard/command-policy.js')
const { commandMasks, writeCommandShims } = await load('session/command-shims.js')
const { buildNotice, writeNotice } = await load('session/notice.js')
const { parseUserConfig, effectiveUserSettings } = await load('guard/user-config.js')

const rulesOf = (block = [], allow = []) => resolveCommandRules([{ source: 'flag', block, allow }])
const allowed = (text, rules) => judgeCommand(splitCommand(text), rules).allowed

test('a rule is a program or a program and its first words, and anything else is refused with the place it was written', () => {
  assert.deepEqual(parseCommandsPolicy({ block: ['terraform', '  npm   publish ', 'git push --force'], allow: ['cargo publish'] }, 'config.json', '"commands"'), { block: ['terraform', 'npm publish', 'git push --force'], allow: ['cargo publish'] })
  assert.deepEqual(parseCommandsPolicy(undefined, 'f', 'w'), { block: [], allow: [] })
  assert.deepEqual(parseCommandsPolicy({ block: ['npm publish', 'npm  publish'] }, 'f', 'w').block, ['npm publish'], 'the same rule twice is one rule')
  for (const [value, why] of [
    [[], /must be an object/], ['npm', /must be an object/], [{ deny: [] }, /unknown key "deny"/], [{ block: 'npm' }, /must be a list/],
    [{ block: [1] }, /must be a string/], [{ block: [''] }, /empty/], [{ block: ['   '] }, /empty/],
    [{ block: ['/usr/bin/npm publish'] }, /program name, not a path/], [{ block: ['../x'] }, /program name, not a path/], [{ block: ['..'] }, /program name/], [{ block: ['-rf'] }, /program name/],
    [{ block: ['npm publish; rm'] }, /plain words/], [{ block: ['npm $(id)'] }, /plain words/], [{ block: ['npm "publish"'] }, /plain words/], [{ block: ['npm \u001b[2J'] }, /plain words/], [{ block: ['npm pub\nlish\u0000'] }, /plain words/], [{ block: ['npm *'] }, /plain words/],
    [{ block: ['a b c d e f g'] }, /at most/], [{ block: [`npm ${'x'.repeat(200)}`] }, /at most/], [{ block: Array.from({ length: 201 }, (_, i) => `p${i}`) }, /at most/],
    [{ block: ['npm publish'], allow: ['npm publish'] }, /both blocked and allowed/],
  ]) assert.throws(() => parseCommandsPolicy(value, 'config.json', '"commands"'), error => why.test(error.message) && error.message.startsWith('config.json: '), JSON.stringify(value))
})

test('a rule cannot name what the session itself needs, or give back what the sandbox never allows', () => {
  for (const name of ['sh', 'node', 'bash', 'env', 'cat']) assert.throws(() => parseCommandsPolicy({ block: [name] }, 'f', 'w'), /the session itself needs/, name)
  for (const name of ['kill', 'echo hi', 'test']) assert.throws(() => parseCommandsPolicy({ block: [name] }, 'f', 'w'), /built into the shell/, name)
  for (const name of ['claude --resume', 'opencode run', 'codex exec', 'xclip', 'wl-paste', 'vajra-paste']) assert.throws(() => parseCommandsPolicy({ block: [name] }, 'f', 'w'), /Vajra's own launcher/, name)
  for (const name of ['notice.md', 'blocked.txt', 'clip-client.mjs', 'codex-instructions']) assert.throws(() => parseCommandsPolicy({ block: [name] }, 'f', 'w'), /Vajra's own/, name)
  for (const name of ['sudo', 'mount', 'unshare -r']) assert.throws(() => parseCommandsPolicy({ allow: [name] }, 'f', 'w'), /can never work in this sandbox/, name)
})

test('rules with words match the command that was meant, not ordinary commands holding the same word', () => {
  const rules = rulesOf(['npm publish', 'git push --force', 'git push -f', 'gh repo delete', 'terraform'])
  for (const text of ['npm publish', 'npm publish --tag beta', 'npm --registry https://r.example publish', 'npm --registry=https://r.example publish', 'npm --silent publish', 'git push --force', 'git push origin main --force', 'git -C ../x push --force origin', 'git -c a.b=c push -f', 'git push --force=true', 'gh repo delete me/x --yes', 'gh -R me/x repo delete', 'terraform', 'terraform plan']) assert.equal(allowed(text, rules), false, text)
  for (const text of ['npm run publish', 'npm test', 'npm', 'npm view publish', 'npm install publish', 'git commit -m push', 'git commit -m "push --force"', 'git push', 'git push --force-with-lease', 'git log --grep push', 'git push origin -- --force', 'gh repo view delete', 'terraform-helper', 'echo npm publish', 'NPM publish']) assert.equal(allowed(text, rules), true, text)
})

test('the more exact rule decides, and a block wins a tie', () => {
  const rules = rulesOf(['terraform', 'npm publish', 'git push --force'], ['terraform plan', 'npm publish --dry-run', 'git push origin'])
  assert.equal(allowed('terraform plan -out x', rules), true)
  assert.equal(allowed('terraform apply', rules), false)
  assert.equal(allowed('npm publish --dry-run', rules), true)
  assert.equal(allowed('npm publish --tag x', rules), false)
  assert.equal(allowed('git push origin --force', rules), false, 'same length: the block wins')
  const git = rulesOf(['git'], ['git status'])
  assert.equal(allowed('git status -s', git), true)
  assert.equal(allowed('git --no-pager status', git), true)
  assert.equal(allowed('git --attr-source status version', git), false, 'status may be the value of that option')
})

test('an allowed dry run holds only when it is plainly on', () => {
  const rules = resolveCommandRules([{ source: 'built-in', ...BUILT_IN_COMMANDS }])
  for (const text of ['npm publish --dry-run', 'npm publish --tag x --dry-run', 'npm --dry-run publish', 'cargo publish --dry-run -p x', 'cargo +stable publish --dry-run', 'pnpm publish --dry-run --no-git-checks', 'npm --color run publish', 'npm --color always run publish', 'npm run x -- publish', 'npm publish --dry-run -d', 'npm --silent run publish', 'npm --no-audit run publish', 'npm view publish', 'cargo +nightly build', 'pnpm -r run publish']) assert.equal(allowed(text, rules), true, text)
  for (const text of ['npm publish --dry-run=false', 'npm publish --dry-run false', 'npm publish --dry-run --no-dry-run', 'npm publish --no-dry-run --dry-run', 'npm publish --dry-run --no-dry', 'npm publish --dry-run --dry=false', 'npm publish --dry-run --dry-run=0', 'npm publish --dry-run=true', 'npm publish -- --dry-run', 'npm publish --tag --dry-run', 'npm --scope org publish', 'npm --color always publish', 'npm --color publish', 'npm -- publish', 'npm publish --dry-run --color --no-dry-run', 'npm publish --dry-run -no-dry-run', 'npm publish --dry-run --dry false', 'npm publish --dry-run --tag false', 'npm --provenance-file bundle.json publish', 'npm --reg https://r.example publish', 'cargo +nightly publish', 'npm --some-new-option value publish']) assert.equal(allowed(text, rules), false, text)
})

test('blocking a program in a later layer ends what an earlier one allowed within it', () => {
  const rules = resolveCommandRules([{ source: 'built-in', ...BUILT_IN_COMMANDS }, { source: 'default', block: ['npm'], allow: ['npm test'] }])
  assert.equal(allowed('npm publish --dry-run', rules), false)
  assert.equal(allowed('npm test', rules), true, 'an exception written beside the block stays')
  assert.equal(allowed('cargo publish --dry-run', rules), true)
})

test('a later block ends an earlier exception however its words are ordered', () => {
  const rules = resolveCommandRules([{ source: 'default', allow: ['git push origin --force', 'git push origin'] }, { source: 'flag', block: ['git push --force'] }])
  assert.equal(allowed('git push origin --force', rules), false)
  assert.equal(allowed('git push origin', rules), true)
  const swallowed = resolveCommandRules([{ source: 'default', allow: ['npm --workspace publish'] }, { source: 'flag', block: ['npm publish'] }])
  assert.equal(allowed('npm --workspace foo publish', swallowed), false)
})

test('a later layer overrides the same rule in an earlier one, and says where the deciding rule came from', () => {
  const layers = [{ source: 'built-in', block: ['npm publish', 'cargo publish'] }, { source: 'default', block: ['docker push'], allow: ['npm publish'] }, { source: 'flag', block: ['npm publish'], allow: ['docker push'] }]
  const all = resolveCommandRules(layers)
  assert.deepEqual(judgeCommand(['npm', 'publish'], all), { allowed: false, rule: { rule: 'npm publish', effect: 'block', source: 'flag' } })
  assert.equal(allowed('docker push x', all), true)
  assert.equal(allowed('cargo publish', all), false)
  const two = resolveCommandRules(layers.slice(0, 2))
  assert.equal(allowed('npm publish', two), true)
  assert.equal(judgeCommand(['cargo', 'publish'], two).rule.source, 'built-in')
  assert.deepEqual(judgeCommand(['ls'], two), { allowed: true, rule: null })
})

test('every built-in rule refuses its command, lets its dry run through where it has one, and can be allowed alone', () => {
  assert.ok(BUILT_IN_COMMANDS.block.includes('npm publish'))
  assert.ok(BUILT_IN_COMMANDS.block.length <= 40, 'a short list')
  const base = { source: 'built-in', ...BUILT_IN_COMMANDS }
  for (const rule of BUILT_IN_COMMANDS.block) {
    assert.equal(allowed(rule, resolveCommandRules([base])), false, rule)
    const eased = resolveCommandRules([base, { source: 'flag', allow: [rule] }])
    assert.equal(allowed(rule, eased), true, rule)
    for (const other of BUILT_IN_COMMANDS.block) if (other !== rule) assert.equal(allowed(other, eased), false, `${other} stays blocked when ${rule} is allowed`)
  }
  for (const rule of BUILT_IN_COMMANDS.allow) assert.equal(allowed(rule, resolveCommandRules([base])), true, rule)
  for (const text of ['npm test', 'npm install', 'npm run publish', 'pnpm build', 'cargo build', 'cargo test', 'git status', 'git push', 'terraform plan', 'kubectl get pods', 'gh pr view', 'docker build .', 'yarn', 'uv sync', 'rm -rf dist']) assert.equal(allowed(text, resolveCommandRules([base])), true, text)
})

test('a command is split as a shell would split plain words, and what cannot be known is refused, not guessed', () => {
  assert.deepEqual(splitCommand(`git commit -m "a b" 'c d' e\\ f ""`), ['git', 'commit', '-m', 'a b', 'c d', 'e f', ''])
  assert.deepEqual(splitCommand('A=1 B="x y" npm publish'), ['npm', 'publish'], 'leading assignments are not the program')
  for (const text of ['', '  ', 'A=1', 'npm publish; ls', 'a | b', 'a && b', 'echo $X', 'echo "$X"', 'echo `id`', 'echo $(id)', 'ls > x', 'a\nb', 'echo "x', "echo 'x", 'ls *', 'a \\', '(ls)', 'ls ~/x', 'a\u0000b']) assert.throws(() => splitCommand(text), /command/, JSON.stringify(text))
})

function fixture(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'vajra-command-rules-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const shims = join(root, 'shims')
  const bin = join(root, 'my tools')
  mkdirSync(shims)
  mkdirSync(bin)
  const install = (name, body = 'for a in "$@"; do printf "ARG[%s]\\n" "$a"; done; echo "RAN $0"', dir = bin) => {
    writeFileSync(join(dir, name), `#!/bin/sh\n${body}\n`)
    chmodSync(join(dir, name), 0o755)
    return join(dir, name)
  }
  const pathValue = `${bin}:/usr/bin:/bin`
  const write = rules => writeCommandShims(shims, rules, { pathValue })
  const run = (name, args = [], options = {}) => spawnSync(name, args, { encoding: options.encoding ?? 'utf-8', env: { PATH: `${shims}:${pathValue}`, ...options.env }, input: options.input, cwd: root, timeout: 10_000 })
  return { root, shims, bin, install, pathValue, write, run }
}

test('a blocked command is refused before the program starts, with the rule, where it came from and what to do', (t) => {
  const { install, write, run } = fixture(t)
  install('npm')
  write(resolveCommandRules([{ source: 'built-in', block: ['npm publish'] }]))
  const refused = run('npm', ['publish', '--otp', '123456'])
  assert.equal(refused.status, 1)
  assert.equal(refused.stdout, '', 'the program never ran')
  assert.match(refused.stderr, /`npm publish` is blocked in this sandbox/)
  assert.match(refused.stderr, /built-in/)
  assert.match(refused.stderr, /--allow-command 'npm publish'/)
  assert.match(refused.stderr, /was not run/)
  assert.match(refused.stderr, /tell the user/i)
  assert.doesNotMatch(refused.stderr, /123456/, 'arguments can hold secrets, so they are not repeated')
  assert.doesNotMatch(refused.stderr, /which path/, 'this is not about a path')
})

test('a command that is not blocked runs exactly as without the check', async (t) => {
  const { install, write, run, bin, shims, pathValue } = fixture(t)
  install('npm')
  install('cat2', 'cat; echo err >&2; exit 7')
  install('dies', 'kill -TERM $$')
  install('waits', 'trap "echo got-int; exit 5" INT; echo ready; while :; do sleep 0.05; done')
  write(rulesOf(['npm publish', 'cat2 x', 'dies x', 'waits x']))
  const args = ['run', '', 'a b', '"q"', "'", '*', '$(id)', '`id`', '-n', '--', 'publish', 'line\nbreak', '\\']
  assert.equal(run('npm', args).stdout, `${args.map(a => `ARG[${a}]`).join('\n')}\nRAN ${join(bin, 'npm')}\n`)
  const bytes = Buffer.from([0, 255, 10, 13, 128, 0])
  const piped = run('cat2', [], { input: bytes, encoding: 'buffer' })
  assert.deepEqual(piped.stdout, bytes)
  assert.equal(piped.stderr.toString(), 'err\n')
  assert.equal(piped.status, 7)
  assert.equal(run('dies').signal, 'SIGTERM')
  const child = spawn('waits', [], { env: { PATH: `${shims}:${pathValue}` } })
  let out = ''
  child.stdout.on('data', chunk => { out += chunk; if (out.includes('ready')) child.kill('SIGINT') })
  assert.equal(await new Promise(resolve => child.on('close', resolve)), 5)
  assert.match(out, /got-int/)
})

test('the check does not leak its own variables, does not call itself, and says when the program is gone', (t) => {
  const { install, write, run, shims, bin, pathValue, root } = fixture(t)
  install('npm', 'env; echo done')
  write(rulesOf(['npm publish']))
  const names = run('npm', ['x']).stdout.split('\n').map(line => line.split('=')[0]).filter(Boolean).sort()
  assert.deepEqual(names.filter(name => !['PATH', 'PWD', 'OLDPWD', 'SHLVL', '_', 'done'].includes(name)), [])
  const second = join(root, 'shims-again')
  mkdirSync(second)
  writeCommandShims(second, rulesOf(['npm publish']), { pathValue })
  assert.match(run('npm', ['x'], { env: { PATH: `${second}:${shims}:${pathValue}` } }).stdout, /done/, 'one check behind another ends at the program')
  rmSync(join(bin, 'npm'))
  const gone = run('npm', ['x'], { env: { PATH: `${shims}:${bin}` } })
  assert.equal(gone.status, 127)
  assert.match(gone.stderr, /npm.*not found/)
})

test('a program that is not installed is not made to look installed by a rule about its arguments', (t) => {
  const { install, write, run, shims } = fixture(t)
  install('npm')
  const written = write(rulesOf(['npm publish', 'vj-not-here publish', 'vj-tool']))
  assert.equal(existsSync(join(shims, 'vj-not-here')), false, 'tools look for a package manager by whether it is on PATH')
  assert.equal(existsSync(join(shims, 'vj-tool')), true, 'a program blocked whole always answers with the reason')
  assert.deepEqual([...written].sort(), ['npm', 'vj-tool'])
  assert.equal(statSync(join(shims, 'npm')).mode & 0o777, 0o555)
  assert.match(run('vj-tool').stderr, /`vj-tool` is blocked/)
})

test('the script and the judge give the same answer for the same words', (t) => {
  const { install, write, run } = fixture(t)
  const programs = ['npm', 'git', 'gh', 'terraform']
  for (const name of programs) install(name, 'echo RAN')
  const rules = rulesOf(['npm publish', 'git push --force', 'git push -f', 'gh repo delete', 'terraform', 'npm --global'], ['npm publish --dry-run', 'terraform plan', 'git push origin', 'git push --force --dry-run'])
  write(rules)
  const words = ['publish', 'push', 'repo', 'delete', 'plan', 'origin', '--force', '-f', '--force=1', '--dry-run', '--dry-run', '--dry-run=false', '--no-dry-run', '--no-dry', '--dry=0', 'false', '--global', '--registry', '--unknown', '--no-audit', '-d', '+x', 'always', '-C', '-c', '-R', '--', '-m', 'x', '', '-', 'a b']
  let seed = 7
  const pick = n => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed % n }
  let refusals = 0
  for (let i = 0; i < 600; i += 1) {
    const name = programs[pick(programs.length)]
    const args = Array.from({ length: pick(6) }, () => words[pick(words.length)])
    const expected = judgeCommand([name, ...args], rules).allowed
    const result = run(name, args)
    assert.equal(result.stdout === 'RAN\n', expected, JSON.stringify([name, ...args]))
    if (!expected) refusals += 1
  }
  assert.ok(refusals > 60 && refusals < 540, `both answers were exercised (${refusals} refusals)`)
})

test('a whole program is masked where it is installed, through links and in every PATH folder', (t) => {
  const { root, bin, install, shims } = fixture(t)
  const other = join(root, 'other')
  mkdirSync(other)
  install('deploy')
  install('deploy-1.2', undefined, other)
  symlinkSync('deploy-1.2', join(other, 'deploy'))
  const options = { shimDir: shims, pathValue: `${bin}:${other}:${bin}`, projectRoot: join(root, 'project'), visible: () => true }
  const found = commandMasks(rulesOf(['deploy', 'npm publish']), options)
  assert.deepEqual(found.masks.map(mask => mask.dest).sort(), [join(bin, 'deploy'), join(other, 'deploy-1.2')].sort())
  assert.ok(found.masks.every(mask => mask.source === join(shims, 'deploy')))
  assert.deepEqual(found.notes, [])
  assert.deepEqual(commandMasks(rulesOf(['npm publish', 'deploy'], ['deploy status']), options).masks, [], 'a program with an allowed use cannot be masked')
  assert.deepEqual(commandMasks(rulesOf(['deploy']), { ...options, projectRoot: root }).masks, [], 'the project is mounted later, so nothing in it can be masked')
  assert.deepEqual(commandMasks(rulesOf(['deploy']), { ...options, visible: () => false }).masks, [], 'a file the shell does not have needs no mask')
})

test('a file shared with a program that is not blocked is left alone and named, and one the session needs stops the start', (t) => {
  const { root, bin, install, shims } = fixture(t)
  install('multi')
  symlinkSync('multi', join(bin, 'halt2'))
  symlinkSync('multi', join(bin, 'reboot2'))
  const options = { shimDir: shims, pathValue: bin, projectRoot: join(root, 'project'), visible: () => true }
  const shared = commandMasks(rulesOf(['halt2']), options)
  assert.deepEqual(shared.masks, [])
  assert.match(shared.notes.join('\n'), /halt2.*multi.*by its full path/s)
  assert.equal(commandMasks(rulesOf(['halt2', 'reboot2', 'multi']), options).masks.length, 1, 'all its names are blocked, so the file can be')
  symlinkSync(realpathSync(process.execPath), join(bin, 'myruntime'))
  assert.throws(() => commandMasks(rulesOf(['myruntime']), options), /myruntime.*the session itself needs/s)
  symlinkSync(realpathSync('/bin/sh'), join(bin, 'myshell'))
  assert.throws(() => commandMasks(rulesOf(['myshell']), options), /myshell.*the session itself needs/s)
})

test('only a program is masked: not a data file of the same name, and not a different program whose name begins the same', (t) => {
  const { root, bin, install, shims } = fixture(t)
  const etc = join(root, 'etc')
  mkdirSync(etc)
  writeFileSync(join(etc, 'passwd2'), 'data\n')
  install('passwd2')
  install('Xorg2')
  symlinkSync('Xorg2', join(bin, 'X'))
  install('py3.12')
  symlinkSync('py3.12', join(bin, 'py3'))
  symlinkSync(join(etc, 'passwd2'), join(bin, 'link2'))
  const options = { shimDir: shims, pathValue: `${etc}:${bin}`, projectRoot: join(root, 'project'), visible: () => true }
  assert.deepEqual(commandMasks(rulesOf(['passwd2', 'link2']), options).masks.map(mask => mask.dest), [join(bin, 'passwd2')])
  const other = commandMasks(rulesOf(['X']), options)
  assert.deepEqual(other.masks, [])
  assert.match(other.notes.join(''), /Xorg2/)
  assert.deepEqual(commandMasks(rulesOf(['py3']), options).masks.map(mask => mask.dest), [join(bin, 'py3.12')])
})

test('PATH is read as the shell reads it: no patterns, and an empty entry is the current folder', (t) => {
  const { root, shims, bin, install, write, run } = fixture(t)
  install('vjtool', 'echo from-bin')
  write(rulesOf(['vjtool x']))
  const pattern = `${bin.slice(0, -1)}?`
  assert.equal(run('vjtool', [], { env: { PATH: `${shims}:${pattern}` } }).status, 127, 'a pattern is a folder name, not a match')
  install('vjtool', 'echo from-here', root)
  for (const path of [`${shims}::${bin}`, `${shims}:`]) assert.equal(run('vjtool', [], { env: { PATH: path } }).stdout, 'from-here\n', path)
})

test('a PATH entry with a link and ".." in it is followed as the kernel follows it', (t) => {
  const { root, bin, install, shims } = fixture(t)
  install('vjtool')
  mkdirSync(join(root, 'far', 'deep'), { recursive: true })
  symlinkSync(join(root, 'far', 'deep'), join(root, 'near'))
  install('vjtool', undefined, join(root, 'far'))
  const masksFor = pathValue => commandMasks(rulesOf(['vjtool']), { shimDir: shims, pathValue, projectRoot: join(root, 'project'), visible: () => true }).masks.map(mask => mask.dest)
  assert.deepEqual(masksFor(`${root}/near/..`), [join(root, 'far', 'vjtool')])
  assert.deepEqual(masksFor(`${bin}/missing/..`), [], 'a folder that is not there leads nowhere')
})

test('mount: listing works until it is blocked, and the lookup reads no patterns', (t) => {
  const { shims, bin, install, write, run } = fixture(t)
  writeNotice(shims, { writable: [], hidden: [] })
  install('mount', 'echo real-mount')
  assert.match(run('mount', ['-l']).stdout, /real-mount/)
  assert.equal(run('mount', ['-l'], { env: { PATH: `${shims}:${bin.slice(0, -1)}?` } }).status, 127)
  write(rulesOf(['mount']))
  const refused = run('mount', ['-l'])
  assert.equal(refused.status, 1)
  assert.match(refused.stderr, /can never work in this sandbox/)
  assert.doesNotMatch(refused.stderr, /--allow-command/)
  assert.throws(() => parseCommandsPolicy({ block: ['mount -l'] }, 'f', 'w'), /not needed/)
})

test('a program found through ".." keeps the name it is started by', async (t) => {
  const { findExecutable } = await load('guard/launch.js')
  const { root, bin, install } = fixture(t)
  install('multi3')
  symlinkSync('multi3', join(bin, 'asname'))
  mkdirSync(join(root, 'side'))
  assert.equal(findExecutable('asname', `${root}/side/../my tools`), join(bin, 'asname'))
})

test('a hard link found on PATH counts as another name for the same file', (t) => {
  const { root, bin, install, shims } = fixture(t)
  linkSync(install('real2'), join(bin, 'twin2'))
  const options = { shimDir: shims, pathValue: bin, projectRoot: join(root, 'project'), visible: () => true }
  assert.deepEqual(commandMasks(rulesOf(['real2']), options).masks.map(mask => mask.dest), [join(bin, 'real2')], 'masking one name leaves the other working, so it is masked')
})

test('the notice lists the refused commands, says the rest are free to run, and quotes and cuts the list', () => {
  const base = { writable: ['src'], hidden: [] }
  const text = buildNotice({ ...base, commands: resolveCommandRules([{ source: 'built-in', block: ['npm publish'], allow: ['npm publish --dry-run'] }, { source: 'default', block: ['terraform'] }]) })
  assert.match(text, /Commands:/)
  assert.match(text, /run any other command without asking/i)
  assert.match(text, /"npm publish"/)
  assert.match(text, /"terraform"/)
  assert.match(text, /except "npm publish --dry-run"/)
  assert.match(text, /do not look for another way/i)
  assert.doesNotMatch(buildNotice(base), /Commands:/)
  assert.match(buildNotice({ ...base, commands: rulesOf(['git push --force'], ['git push origin main --force']) }), /except "git push origin main --force"/)
  assert.match(buildNotice({ ...base, commands: rulesOf(Array.from({ length: 100 }, (_, i) => `tool${i}`)) }), /and 70 more/)
})

// A real Codex session told its user to allow `npm publish` in the dashboard, which has no such control.
test('the notice says how a refused command is really allowed, and that the dashboard cannot', () => {
  const text = buildNotice({ writable: ['src'], hidden: [], commands: rulesOf(['npm publish']) })
  assert.match(text, /The dashboard cannot allow a command/)
  assert.match(text, /new session with --allow-command/)
})

test('the old refusals stay, and a rule for one of them does not replace its answer', (t) => {
  const { shims, pathValue, write, run } = fixture(t)
  writeNotice(shims, { writable: [], hidden: [] })
  write(rulesOf(['sudo']))
  const result = run('sudo', ['ls'], { env: { PATH: `${shims}:${pathValue}` } })
  assert.equal(result.status, 1)
  assert.match(result.stderr, /not available in this sandbox|is blocked in this sandbox/)
  assert.match(readFileSync(join(shims, 'umount'), 'utf-8'), /blocked\.txt/)
})

test('an agent blocked whole gets the refusal in place of its launcher', (t) => {
  const { shims, write, run, install } = fixture(t)
  install('claude')
  writeNotice(shims, { writable: [], hidden: [] })
  assert.deepEqual(write(rulesOf(['claude'])), ['claude'])
  const result = run('claude', ['--version'])
  assert.equal(result.status, 1)
  assert.match(result.stderr, /`claude` is blocked in this sandbox/)
})

test('the user configuration holds rules for every session and for one agent, and refuses a bad one', () => {
  const config = parseUserConfig({ version: 1, default: { commands: { block: ['docker push'], allow: ['npm publish'] } }, agents: { claude: { commands: { block: ['npm publish'] } } } }, '/c/config.json')
  const layers = agent => effectiveUserSettings(config, agent).commands
  assert.deepEqual(layers(null), [{ source: 'default', block: ['docker push'], allow: ['npm publish'] }])
  assert.deepEqual(layers('claude').map(layer => layer.source), ['default', 'agents.claude'])
  assert.equal(allowed('npm publish', resolveCommandRules(layers('claude'))), false)
  assert.equal(allowed('npm publish', resolveCommandRules(layers('codex'))), true)
  assert.throws(() => parseUserConfig({ version: 1, default: { commands: { block: ['a;b'] } } }, '/c/config.json'), /config\.json.*commands/)
})
