// Manual smoke run: real Chrome, real CDP, local fixture. Not a test suite.
//   node scripts/smoke.ts                 # every case
//   node scripts/smoke.ts --only edge     # one case, by name
//   node scripts/smoke.ts --only main,forms

import type { AddressInfo } from 'node:net'
import type { Snapshot, SnapshotElement } from '../src/index.ts'
import type { CaseContext } from './cases.ts'

import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { readState, Session, start, stop, writeState } from '../src/index.ts'

import { cases } from './cases.ts'
import { fixtureBody, SLOW_DELAY } from './fixtures.ts'

const home = mkdtempSync(join(tmpdir(), 'chrome-use-smoke-'))
process.env.CHROME_USE_HOME = home
const port = 9399

const server = createServer((request, response) => {
  const { pathname } = new URL(request.url ?? '/', 'http://fixture.test')
  const body = fixtureBody(pathname)
  if (!body) {
    response.writeHead(404, { 'content-type': 'text/plain' })
    response.end(`no fixture at ${pathname}`)
    return
  }
  response.writeHead(200, { 'content-type': 'text/html' })
  // The cross-origin frame in the main page has to point at the real port.
  const delay = pathname === '/slow' ? SLOW_DELAY : 0
  setTimeout(() => response.end(body.replaceAll('PORT', String(httpPort))), delay)
})
await new Promise<void>((done) => server.listen(0, () => done()))
const httpPort = (server.address() as AddressInfo).port
const url = `http://127.0.0.1:${httpPort}/`

const only = parseOnly(process.argv.slice(2))
const selected = only ? cases.filter((testCase) => only.has(testCase.name)) : cases
if (only && selected.length !== cases.length) {
  const unknown = [...only].filter((name) => !cases.some((testCase) => testCase.name === name))
  if (unknown.length) {
    console.error(
      `Unknown case: ${unknown.join(', ')}. Available: ${cases.map((testCase) => testCase.name).join(', ')}`,
    )
    process.exit(2)
  }
}

let failed = 0
const failedCases = new Set<string>()
let current = ''

function check(name: string, condition: boolean, detail = ''): void {
  if (condition) {
    console.log(`  ok   ${name}`)
    return
  }
  failed++
  failedCases.add(current)
  console.log(`  FAIL ${name} ${detail}`)
}

function findByLabel(snap: Snapshot, text: string): SnapshotElement {
  const lower = text.toLowerCase()
  const found = snap.elements.find((element) => element.label.toLowerCase().includes(lower))
  if (!found) throw new Error(`the fixture lost its "${text}" element`)
  return found
}

function parseOnly(argv: string[]): Set<string> | undefined {
  const index = argv.indexOf('--only')
  const raw = index >= 0 ? argv[index + 1] : (process.env.SMOKE_ONLY ?? '')
  const names = (raw ?? '')
    .split(',')
    .map((name) => name.trim())
    .filter(Boolean)
  return names.length ? new Set(names) : undefined
}

try {
  const started = await start({ port, profile: join(home, 'profile'), url })
  console.log(`started on ${started.port}, ${started.reused ? 'reused' : 'new'}`)

  // Reusing a live Chrome with a missing state file must write it back.
  rmSync(join(home, 'state.json'), { force: true })
  const reused = await start({ port, profile: join(home, 'profile') })
  current = 'startup'
  check('reuse rewrites state', reused.reused && readState()?.port === port, JSON.stringify(readState()))
  // A state file that names a tab keeps it: dropping it would send the next
  // command to whichever tab Chrome happens to list first.
  const beforeRename = readState()
  if (!beforeRename) throw new Error('start wrote no state file to rename in')
  writeState({ ...beforeRename, tab: 'remembered-tab-id' })
  await start({ port, profile: join(home, 'profile') })
  check('reuse keeps the remembered tab', readState()?.tab === 'remembered-tab-id', JSON.stringify(readState()))

  const bu = await Session.connect({ port })
  const context: CaseContext = { bu, url, home, check, findByLabel }
  try {
    current = 'startup'
    check('background page has emulated focus', await bu.eval<boolean>('document.hasFocus()'))
    const window = await bu.send<{ bounds: { width: number; height: number } }>('Browser.getWindowForTarget', {
      targetId: bu.targetId,
    })
    check(
      'startup preserves window size',
      window.bounds.width === 1280 && window.bounds.height === 880,
      JSON.stringify(window.bounds),
    )
    check(
      'the fixture main page is what Chrome opened',
      (await bu.eval('document.title')) === 'fixture',
      String(await bu.eval('document.body.textContent.slice(0, 40)')),
    )

    for (const testCase of selected) {
      current = testCase.name
      console.log(`\n[${testCase.name}]`)
      await testCase.run(context)
    }
  } finally {
    bu.close()
  }
} finally {
  await stop()
  server.close()
  // Chrome releases its profile a moment after it exits, so a single unlink can
  // still hit a locked file on Windows. The run's result is what matters here.
  rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
}

if (failed) {
  console.log(`\n${failed} check(s) failed in: ${[...failedCases].join(', ')}`)
  console.log(`rerun them with: node scripts/smoke.ts --only ${[...failedCases].join(',')}`)
} else {
  console.log('\nall checks passed')
}
process.exitCode = failed ? 1 : 0
