#!/usr/bin/env node
// Actionlint-style sanity check for .github/workflows/, in plain Node
// with no dependencies (a YAML dependency would be one more thing to
// trust before the workflows themselves can be checked).
//
//   node scripts/check-workflows.mjs [--root <repo root>]
//
// This is a deliberately small subset parser, not a general YAML
// parser: it reads the indentation structure workflows here use and
// extracts the top-level `on:` triggers, every `permissions:` block,
// every `uses:` step and every non-comment line, so the checks below
// can run on those facts. A workflow written with YAML features
// outside that subset (anchors, multi-line flow collections) would
// need this parser extended first — and the tab check below still
// catches the one indentation error YAML itself forbids.
//
// Checks, per workflow file:
//   - no tab indentation (invalid YAML);
//   - no `pull_request_target` trigger or reference;
//   - no `npm publish` anywhere except release-rehearsal.yml, and
//     there every publish line must carry `--dry-run`;
// and for release-rehearsal.yml specifically:
//   - the only trigger is `workflow_dispatch` (never push, tag or PR);
//   - no `secrets.` reference on any non-comment line;
//   - every `permissions:` block allows only `contents: read` and
//     optionally `id-token: write` (the latter only if a future
//     provenance dry-run truly needs it), and `contents: read` is
//     granted somewhere.
//
// Exits 1 and prints `file:line: message` per finding. The test in
// packages/vajra/test/release-scripts.test.mjs imports the same
// functions, so the script and the test cannot drift apart.

import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const REHEARSAL = 'release-rehearsal.yml'

function indentOf(line) {
  return /^ */.exec(line)[0].length
}

function isBlankOrComment(line) {
  const trimmed = line.trim()
  return trimmed === '' || trimmed.startsWith('#')
}

/** Trigger names from the top-level `on:` value (block, scalar or flow list). */
function extractTriggers(lines) {
  for (let i = 0; i < lines.length; i++) {
    const match = /^on:\s*(.*?)\s*$/.exec(lines[i])
    if (!match) continue
    const rest = match[1].replace(/\s+#.*$/, '')
    if (rest.startsWith('[')) {
      return rest.slice(1, rest.lastIndexOf(']')).split(',').map(s => s.trim().replace(/^["']|["']$/g, '')).filter(Boolean)
    }
    if (rest) return [rest.replace(/^["']|["']$/g, '')]
    const triggers = []
    let triggerIndent = null
    for (let j = i + 1; j < lines.length; j++) {
      const line = lines[j]
      if (isBlankOrComment(line)) continue
      const indent = indentOf(line)
      if (indent === 0) break
      if (triggerIndent === null) triggerIndent = indent
      if (indent !== triggerIndent) continue
      const key = /^\s*-?\s*([A-Za-z][\w-]*):/.exec(line)
      if (key) triggers.push(key[1])
    }
    return triggers
  }
  return []
}

/** Every `permissions:` block as { line, entries: ["contents: read", ...] }. */
function extractPermissions(lines) {
  const blocks = []
  for (let i = 0; i < lines.length; i++) {
    if (isBlankOrComment(lines[i])) continue
    const match = /^(\s*)permissions:\s*(.*?)\s*$/.exec(lines[i])
    if (!match) continue
    const indent = match[1].length
    const entries = []
    if (match[2]) {
      entries.push(match[2].replace(/\s+#.*$/, ''))
    } else {
      for (let j = i + 1; j < lines.length; j++) {
        const line = lines[j]
        if (isBlankOrComment(line)) continue
        if (indentOf(line) <= indent) break
        entries.push(line.trim())
      }
    }
    blocks.push({ line: i + 1, entries })
  }
  return blocks
}

/** The facts the checks use, from one workflow's text. */
export function parseWorkflow(text) {
  const lines = text.split('\n')
  const uses = []
  const npmPublishLines = []
  const secretsLines = []
  const tabLines = []
  lines.forEach((line, index) => {
    if (/^\t|^\s*\t/.test(line)) tabLines.push(index + 1)
    if (isBlankOrComment(line)) return
    const used = /^\s*-?\s*uses:\s*["']?([^\s"']+)/.exec(line)
    if (used) uses.push({ value: used[1], line: index + 1 })
    if (/\bnpm\s+publish\b/.test(line)) npmPublishLines.push({ line: index + 1, text: line.trim() })
    if (/secrets\./.test(line)) secretsLines.push({ line: index + 1, text: line.trim() })
  })
  return {
    triggers: extractTriggers(lines),
    permissions: extractPermissions(lines),
    uses,
    npmPublishLines,
    secretsLines,
    tabLines,
    hasPullRequestTarget: /pull_request_target/.test(lines.filter(line => !isBlankOrComment(line)).join('\n')),
  }
}

/** Findings (`file:line: message`) for one workflow, named by base name. */
export function checkWorkflow(name, text) {
  const file = basename(name)
  const findings = []
  const at = (line, message) => findings.push(`${file}:${line}: ${message}`)
  const parsed = parseWorkflow(text)
  for (const line of parsed.tabLines) at(line, 'tab indentation is invalid YAML')
  if (parsed.hasPullRequestTarget) {
    const line = text.split('\n').findIndex(candidate => /pull_request_target/.test(candidate) && !isBlankOrComment(candidate)) + 1
    at(line || 1, 'pull_request_target must not be used (it runs with secrets in a fork PR context)')
  }
  for (const publish of parsed.npmPublishLines) {
    if (file !== REHEARSAL) {
      at(publish.line, 'only release-rehearsal.yml may run npm publish, and there only with --dry-run')
    } else if (!publish.text.includes('--dry-run')) {
      at(publish.line, 'every npm publish line must carry --dry-run in the rehearsal workflow')
    }
  }
  if (file === REHEARSAL) {
    if (!(parsed.triggers.length === 1 && parsed.triggers[0] === 'workflow_dispatch')) {
      at(1, `release-rehearsal.yml must trigger only on workflow_dispatch, found [${parsed.triggers.join(', ')}]`)
    }
    for (const secret of parsed.secretsLines) {
      at(secret.line, 'release-rehearsal.yml must not reference any secret')
    }
    let grantsRead = false
    for (const block of parsed.permissions) {
      for (const entry of block.entries) {
        if (/^contents:\s*read$/.test(entry)) grantsRead = true
        else if (!/^id-token:\s*write$/.test(entry)) {
          at(block.line, `release-rehearsal.yml permission '${entry}' is not allowed (contents: read, and id-token: write only if a provenance dry-run needs it)`)
        }
      }
    }
    if (!grantsRead) at(1, 'release-rehearsal.yml must grant contents: read')
  }
  return findings
}

/** Findings for every workflow in a .github/workflows directory. */
export function checkWorkflowsDir(workflowsDir) {
  if (!existsSync(workflowsDir)) return [`${basename(workflowsDir)}: directory does not exist`]
  const findings = []
  for (const name of readdirSync(workflowsDir).filter(n => /\.ya?ml$/.test(n)).sort()) {
    findings.push(...checkWorkflow(name, readFileSync(join(workflowsDir, name), 'utf-8')))
  }
  return findings
}

function main() {
  const argv = process.argv.slice(2)
  let root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--root' && argv[i + 1]) root = resolve(argv[++i])
    else if (argv[i] === '--help' || argv[i] === '-h') {
      console.log('usage: node scripts/check-workflows.mjs [--root <repo root>]')
      return
    } else {
      console.log(`check-workflows: unknown argument '${argv[i]}'`)
      process.exitCode = 1
      return
    }
  }
  const findings = checkWorkflowsDir(join(root, '.github', 'workflows'))
  for (const finding of findings) console.log(finding)
  if (findings.length) process.exitCode = 1
  else console.log('check-workflows: no findings')
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main()
