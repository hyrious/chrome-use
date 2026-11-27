import type { TargetInfo } from './cdp.ts'
import type { Target } from './page.ts'
import type { Snapshot, SnapshotAction, SnapshotPopup, SnapshotResult } from './snapshot.ts'

import { writeFile } from 'node:fs/promises'
import { basename } from 'node:path'

import { browserInfo, CDP, listTargets } from './cdp.ts'
import { ChromeUseError, fail, messageOf } from './errors.ts'
import { isNavigating, Liveness } from './liveness.ts'
import {
  filesExpression,
  hitExpression,
  hoverStateExpression,
  nodeExpression,
  parseTarget,
  readValueExpression,
  resolveExpression,
  selectExpression,
  snapshotExpression,
  targetName,
  textCheckExpression,
} from './page.ts'
import { readState, writeState } from './state.ts'
import { delay } from './time.ts'

export interface ConnectOptions {
  tab?: string
  port?: number
  /** Attach only: no Page.enable and no readiness wait, so a stuck page can still be answered. */
  bare?: boolean
}

export interface SnapOptions {
  limit?: number
  /** Adds a locator that finds each element again, at the cost of a longer table. */
  locators?: boolean
}

export interface ScreenshotOptions {
  full?: boolean
}

export interface IdleOptions {
  /** Cap in seconds; the wait resolves false when it expires. */
  maxTime?: number
}

export interface WaitOptions {
  /** Cap in seconds; the wait throws TIMEOUT when it expires. */
  maxTime?: number
}

export interface PointOptions {
  /** Describe what is under the point without pressing it. */
  dryRun?: boolean
}

export interface TabInfo {
  id: string
  url: string
  title: string
}

export interface Point {
  x: number
  y: number
}

interface KeySpec {
  code: string
  keyCode: number
  /** Text the key down must carry to run the default action, e.g. submit a form. */
  text?: string
}

interface TargetHit {
  x?: number
  y?: number
  reason?: string
}

/** A navigation belongs to the top frame when its frame has no parent. */
function isTopFrame(params: Record<string, unknown>): boolean {
  const { frame } = params as { frame?: { parentId?: string | null } }
  return frame?.parentId == null
}

/** Drops whitespace so a field that reformats what it was given still counts as filled. */
const squash = (value: string): string => value.replaceAll(/\s+/g, '')

const KEYS: Record<string, KeySpec> = {
  Enter: { code: 'Enter', keyCode: 13, text: '\r' },
  Tab: { code: 'Tab', keyCode: 9 },
  Escape: { code: 'Escape', keyCode: 27 },
  Backspace: { code: 'Backspace', keyCode: 8 },
  Delete: { code: 'Delete', keyCode: 46 },
  ArrowUp: { code: 'ArrowUp', keyCode: 38 },
  ArrowDown: { code: 'ArrowDown', keyCode: 40 },
  ArrowLeft: { code: 'ArrowLeft', keyCode: 37 },
  ArrowRight: { code: 'ArrowRight', keyCode: 39 },
  Home: { code: 'Home', keyCode: 36 },
  End: { code: 'End', keyCode: 35 },
  PageUp: { code: 'PageUp', keyCode: 33 },
  PageDown: { code: 'PageDown', keyCode: 34 },
  ' ': { code: 'Space', keyCode: 32, text: ' ' },
}

/** Bit flags the Input domain expects in `modifiers`. */
const MODIFIERS: Record<string, number> = {
  alt: 1,
  option: 1,
  control: 2,
  ctrl: 2,
  meta: 4,
  command: 4,
  cmd: 4,
  super: 4,
  shift: 8,
}

const ALIASES: Record<string, string> = { esc: 'Escape', return: 'Enter', space: ' ', del: 'Delete' }

/** Editor commands a synthetic chord has to name explicitly; key events alone do not run them. */
const COMMANDS: Record<string, string> = { a: 'selectAll', c: 'copy', v: 'paste', x: 'cut', z: 'undo', y: 'redo' }

interface Chord {
  name: string
  modifiers: number
}

/** Reads `Control+a`, `Meta+Shift+z`, or a bare `Enter` into a key plus its modifier bits. */
function parseChord(key: string): Chord {
  const parts = key.split('+')
  const raw = parts.pop() ?? ''
  const name = ALIASES[raw.toLowerCase()] ?? raw
  if (!name) fail('NOT_INTERACTABLE', 'press needs a key')
  let modifiers = 0
  for (const part of parts) {
    const bit = MODIFIERS[part.toLowerCase()]
    if (bit == null) fail('NOT_INTERACTABLE', `Unknown modifier ${part} in ${key}`)
    modifiers |= bit
  }
  return { name, modifiers }
}

async function createPage(cdp: CDP): Promise<TargetInfo> {
  const { targetId } = await cdp.send<{ targetId: string }>('Target.createTarget', {
    url: 'about:blank',
    background: true,
  })
  return { id: targetId, type: 'page', url: 'about:blank', title: '' }
}

function matchTarget(targets: TargetInfo[], wanted: string): TargetInfo | undefined {
  const byId = targets.find((target) => target.id === wanted)
  if (byId) return byId
  const byPrefix = targets.find((target) => target.id.startsWith(wanted))
  if (byPrefix) return byPrefix
  const index = Number(wanted)
  if (Number.isInteger(index)) return targets[index]
}

function pickTarget(targets: TargetInfo[], wanted?: string): TargetInfo {
  if (!wanted) {
    const first = targets[0]
    if (!first) fail('NO_TARGET', 'Chrome has no page tab open')
    return first
  }
  const found = matchTarget(targets, wanted)
  if (!found) fail('NO_TARGET', `No tab matches ${wanted}; run chrome-use status to list tabs`)
  return found
}

/**
 * The tab `start` opened, once it is listed. Chrome lists a new target a moment
 * after it is created, so a remembered tab is waited for rather than passed over
 * in favor of whichever tab happens to be first.
 */
async function findRemembered(
  port: number,
  remembered: string | undefined,
  timeout = 2000,
): Promise<TargetInfo | undefined> {
  if (!remembered) return undefined
  const deadline = Date.now() + timeout
  while (true) {
    const found = matchTarget(await listTargets(port), remembered)
    if (found || Date.now() >= deadline) return found
    await delay(50)
  }
}

/** One attached tab: actions, snapshots, and the raw protocol behind them. */
export class Session {
  readonly port: number
  readonly cdp: CDP
  targetId: string
  private sessionId: string
  private dialogs = 0
  private dialog?: string
  /** A dialog the page is waiting on, left unanswered because the choice is the caller's. */
  private pendingDialog?: { type: string; message: string }
  /** Resolvers waiting for a dialog to open, so a blocked input call can return. */
  private dialogWaiters = new Set<() => void>()
  /** Tabs that appeared since the last snapshot, from Target.targetCreated. */
  private opened: SnapshotPopup[] = []
  private detach: () => void
  private watchTabs: () => void = () => {}
  /** What is known about whether the attached tab has finished reacting. */
  private readonly live: Liveness

  private constructor(cdp: CDP, sessionId: string, port: number, targetId: string) {
    this.cdp = cdp
    this.sessionId = sessionId
    this.port = port
    this.targetId = targetId
    this.live = new Liveness({ evaluate: (expression) => this.eval(expression) })
    this.detach = cdp.on((event) => {
      if (event.sessionId !== sessionId) return
      this.live.observe(event)
      if (event.method !== 'Page.javascriptDialogOpening') return
      // The page asked something. Accept it, like a user who pressed the button
      // expected, but keep the words: a tool that swallows a "delete everything?"
      // leaves the caller with no way to notice.
      const { type, message } = event.params as { type?: string; message?: string }
      const kind = type ?? 'dialog'
      this.dialogs++
      this.dialog = `${kind} ${JSON.stringify(message ?? '')}`
      // An alert has one answer, so pressing the button that asked is enough. A
      // confirm, a prompt or a beforeunload asks a question with real
      // consequences; answering it here would spend a decision the caller never
      // made. Keep it open and say which one is waiting.
      if (kind === 'alert') {
        cdp.send('Page.handleJavaScriptDialog', { accept: true }, sessionId).catch(() => {})
        return
      }
      this.pendingDialog = { type: kind, message: message ?? '' }
      for (const waiter of [...this.dialogWaiters]) waiter()
    })
  }

  static async connect(options: ConnectOptions = {}): Promise<Session> {
    const state = readState()
    const port = options.port ?? state?.port ?? 9333
    const info = await browserInfo(port).catch(() => {
      fail('NOT_RUNNING', `Chrome is not listening on port ${port}; run: chrome-use start`)
    })
    const cdp = await CDP.open(info.webSocketDebuggerUrl)
    // A remembered tab may have been closed, and listTargets hides Chrome's internal pages.
    const targets = await listTargets(port)
    const remembered = options.tab ?? state?.tab
    const target = options.tab
      ? pickTarget(targets, options.tab)
      : ((await findRemembered(port, remembered)) ?? targets[0] ?? (await createPage(cdp)))
    const session = new Session(cdp, await cdp.attach(target.id), port, target.id)
    if (options.bare) return session
    await session.enable()
    // The tab may still be loading a page the caller just opened.
    await session.waitForReady(10)
    session.watchNewTabs(targets.map((entry) => entry.id))
    return session
  }

  /** Raw CDP on the current tab. Every method is available, no wrapper needed. */
  send<T = unknown>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    return this.cdp.send<T>(method, params, this.sessionId)
  }

  async eval<T = unknown>(expression: string, timeout = 30_000): Promise<T> {
    this.assertAnswered()
    const result = await this.cdp.send<{
      exceptionDetails?: { exception?: { description?: string }; text?: string }
      result?: { value?: unknown }
    }>('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }, this.sessionId, timeout)
    const details = result.exceptionDetails
    if (details) {
      fail('EVAL_ERROR', details.exception?.description ?? details.text ?? 'evaluation failed')
    }
    return result.result?.value as T
  }

  async snap(options: SnapOptions = {}): Promise<Snapshot> {
    this.assertAnswered()
    const limit = options.limit ?? 250
    for (let attempt = 0; attempt < 20; attempt++) {
      let value: Omit<Snapshot, 'dialogs' | 'dialog' | 'popups'> | null = null
      try {
        value = await this.eval(snapshotExpression(limit, options.locators === true))
      } catch (error) {
        // The document was replaced while it was being read: read the new one.
        if (!isNavigating(error)) throw error
      }
      // A null means the document has no body yet, which is only true mid-navigation.
      if (value) {
        // A tab is created before it navigates, so its URL can arrive a beat
        // after the click that opened it. Wait only when a line would be blank.
        if (this.opened.some((popup) => !popup.url)) {
          const deadline = Date.now() + 150
          while (Date.now() < deadline && this.opened.some((popup) => !popup.url)) await delay(10)
        }
        const popups = this.opened.splice(0, this.opened.length)
        const snap: Snapshot = { ...value, dialogs: this.dialogs }
        if (this.dialog) snap.dialog = this.dialog
        if (popups.length) snap.popups = popups
        return snap
      }
      await delay(50)
    }
    fail('STALE', 'The page never settled; take a new snapshot')
  }

  async open(url: string): Promise<Snapshot> {
    this.assertAnswered()
    await this.dispatch('Page.navigate', { url }, 15_000).catch(async (error) => {
      if (error instanceof ChromeUseError && error.code === 'TIMEOUT') {
        await this.stopLoading()
        fail(
          'NETWORK',
          `Navigating to ${url} never answered; the browser cannot reach the network. If it needs a proxy, restart it: chrome-use stop && chrome-use start -x <proxy>`,
        )
      }
      throw error
    })
    await this.waitForReady(15)
    // readyState says the document is complete, not that the page has stopped
    // fetching; a landing page often renders its first result after that.
    await this.live.settle({ cap: 1500 })
    // Chrome keeps the scroll position when the same url is opened twice, which
    // hides the top of the page from the next snapshot.
    await this.eval('window.scrollTo(0, 0)').catch(() => {})
    const landed = await this.eval<string>('location.href').catch(() => '')
    if (landed.startsWith('chrome-error://')) {
      await this.stopLoading()
      const reason = this.live.failure ? ` (${this.live.failure})` : ''
      fail(
        'NETWORK',
        `Chrome cannot load ${url}${reason}; it shows an error page. If the network needs a proxy, restart it: chrome-use stop && chrome-use start -x <proxy>`,
      )
    }
    return this.snap()
  }

  /** Resolves once the document and its readable frames report complete, or maxTime passes. */
  async waitForReady(maxTime = 3): Promise<void> {
    const ready = `document.readyState == 'complete' && [...document.querySelectorAll('iframe')].every((frame) => {
      try {
        return !frame.contentDocument || frame.contentDocument.readyState == 'complete'
      } catch (error) {
        return true
      }
    })`
    const deadline = Date.now() + maxTime * 1000
    let silent = false
    while (Date.now() < deadline) {
      try {
        // A short cap per probe: a page held by a dialog never answers one.
        if (await this.eval<boolean>(ready, 1000)) return
      } catch (error) {
        if (!(error instanceof ChromeUseError && error.code === 'TIMEOUT')) throw error
        silent = true
      }
      await delay(50)
    }
    if (silent)
      fail(
        'PAGE_UNRESPONSIVE',
        `The page did not answer a command within ${maxTime}s. A JavaScript dialog does this; so does a main thread busy enough to block the document. If a dialog is showing, answer it: chrome-use dialog accept | chrome-use dialog dismiss. Otherwise take a snapshot to see what the page is doing`,
      )
  }

  async click(target: string): Promise<SnapshotResult> {
    this.assertAnswered()
    const wanted = parseTarget(target)
    return await this.acted(async () => this.mouse(await this.pointOf(wanted)))
  }

  async type(target: string, text: string): Promise<SnapshotResult> {
    this.assertAnswered()
    const wanted = parseTarget(target)
    const name = targetName(wanted)
    const check = await this.eval<{ reason?: string; max?: number }>(textCheckExpression(wanted, text))
    if (check.reason === 'gone') fail('STALE', `Element ${name} is not on the page any more; take a new snapshot`)
    if (check.reason === 'bad-selector') fail('NOT_INTERACTABLE', `${name} is not a valid CSS selector or XPath`)
    if (check.reason === 'ambiguous')
      fail('AMBIGUOUS', `${name} matches more than one element; use a ref from snap, or a more specific target`)
    if (check.reason === 'disabled') fail('NOT_INTERACTABLE', `Element ${name} is disabled`)
    if (check.reason === 'readonly') fail('NOT_INTERACTABLE', `Element ${name} is read only`)
    if (check.reason === 'not-text')
      fail('NOT_INTERACTABLE', `Element ${name} does not take text; use click, upload or select`)
    if (check.reason === 'structured')
      fail('NOT_INTERACTABLE', `Element ${name} is a segmented date field; set its value with eval instead of typing`)
    if (check.reason === 'too-long') fail('NOT_INTERACTABLE', `Element ${name} accepts at most ${check.max} characters`)
    const snapshot = await this.acted(async () => {
      await this.mouse(await this.pointOf(wanted))
      // Select what is already there first, so typing replaces instead of appending.
      // An empty text clears the field, which is the only way to say "no value".
      const selectAll = process.platform === 'darwin' ? 'Meta+a' : 'Control+a'
      await this.dispatchChord(parseChord(selectAll))
      if (text) await this.dispatch('Input.insertText', { text })
      else await this.dispatchChord(parseChord('Backspace'))
    })
    // Text a controlled input drops is a failed fill, not a filled field.
    const held = await this.eval<{ value?: string; secret?: boolean }>(readValueExpression(wanted))
    if (held.value !== undefined && squash(held.value) !== squash(text)) {
      const shown = held.secret ? '•'.repeat(held.value.length) : held.value.slice(0, 60)
      fail('INPUT_MISMATCH', `Element ${name} shows ${JSON.stringify(shown)} after typing; the page changed the value`)
    }
    return snapshot
  }

  /** Moves the pointer over a target and leaves it there, for menus that open on hover. */
  async hover(target: string): Promise<SnapshotResult> {
    this.assertAnswered()
    const wanted = parseTarget(target)
    return await this.acted(async () => {
      for (let attempt = 0; ; attempt++) {
        await this.mouse(await this.pointOf(wanted), true)
        // Bringing the target into view and moving the pointer are two steps; the
        // compositor can apply the move against the old scroll offset and leave
        // hover on whatever was under the previous point. Ask the element itself
        // instead of assuming the move landed.
        const state = await this.eval<{ hovered?: boolean; reason?: string }>(hoverStateExpression(wanted))
        if (state.reason === 'gone') fail('STALE', `Element ${target} is not on the page any more; take a new snapshot`)
        if (state.reason) fail('NOT_INTERACTABLE', `Element ${target} cannot be hovered (${state.reason})`)
        if (state.hovered) return
        if (attempt >= 1)
          fail('NOT_INTERACTABLE', `The pointer did not land on ${targetName(wanted)}; take a screenshot and use point`)
        await delay(16)
      }
    })
  }

  /**
   * Clicks a point in the viewport, for what the element table cannot see: a
   * canvas, a drawing, an unnamed SVG. The snapshot says what the point landed
   * on, and a dry run reports it without pressing anything.
   */
  async point(x: number, y: number, options: PointOptions = {}): Promise<Snapshot> {
    this.assertAnswered()
    const viewport = await this.eval<{ w: number; h: number }>('({ w: innerWidth, h: innerHeight })')
    if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || y < 0 || x >= viewport.w || y >= viewport.h)
      fail(
        'NOT_INTERACTABLE',
        `Point ${x},${y} is outside the ${viewport.w} by ${viewport.h} viewport; take a new screenshot`,
      )
    const hit = await this.eval<string | null>(hitExpression(x, y))
    if (!hit) fail('NOT_INTERACTABLE', `Nothing is at ${x},${y}; take a new screenshot`)
    if (options.dryRun) return { ...(await this.snap()), hit }
    return { ...(await this.acted(() => this.mouse({ x, y }))), hit }
  }

  async select(target: string, value: string): Promise<SnapshotResult> {
    this.assertAnswered()
    const wanted = parseTarget(target)
    const name = targetName(wanted)
    const snapshot = await this.acted(async () => {
      const result = await this.eval<{ reason?: string; options?: string[] }>(selectExpression(wanted, value))
      if (result.reason === 'gone') fail('STALE', `Element ${name} is gone; take a new snapshot`)
      if (result.reason === 'bad-selector') fail('NOT_INTERACTABLE', `${name} is not a valid CSS selector or XPath`)
      if (result.reason === 'ambiguous')
        fail('AMBIGUOUS', `${name} matches more than one element; use a ref from snap, or a more specific target`)
      if (result.reason === 'not-select') fail('NOT_INTERACTABLE', `Element ${target} is not a native select`)
      if (result.reason === 'no-option' || result.reason === 'ambiguous-option') {
        const seen = result.options?.length
          ? `; it offers ${result.options.map((option) => JSON.stringify(option)).join(', ')}`
          : ''
        const why = result.reason === 'ambiguous-option' ? 'several options start with' : 'no option matches'
        fail('NOT_INTERACTABLE', `Element ${name} has ${why} ${JSON.stringify(value)}${seen}`)
      }
    })
    // A controlled select can put the old option back after the events fired.
    const shown = await this.eval<{ value?: string }>(readValueExpression(wanted))
    if (shown.value !== undefined && shown.value !== value)
      fail(
        'INPUT_MISMATCH',
        `Element ${target} shows ${JSON.stringify(shown.value.slice(0, 60))} after selecting; the page did not keep it`,
      )
    return snapshot
  }

  async press(key: string): Promise<SnapshotResult> {
    this.assertAnswered()
    const chord = parseChord(key)
    return await this.acted(async () => {
      await this.dispatchChord(chord)
      // Enter and Space often submit, and the page can start moving a moment later.
      if (chord.name !== 'Enter' && chord.name !== ' ') return
      await this.waitForNavigation()
      await this.waitForReady(10)
    })
  }

  /** A ref from snap, or a CSS selector when the snapshot never listed the node. */
  async upload(target: string, files: string[]): Promise<SnapshotResult> {
    this.assertAnswered()
    const wanted = parseTarget(target)
    const snapshot = await this.acted(async () => {
      const evaluated = await this.cdp.send<{
        result: { objectId?: string }
        exceptionDetails?: { exception?: { description?: string }; text?: string }
      }>('Runtime.evaluate', { expression: nodeExpression(wanted), objectGroup: 'chrome-use' }, this.sessionId)
      const objectId = evaluated.result?.objectId
      if (!objectId) {
        const why = evaluated.exceptionDetails?.exception?.description ?? evaluated.exceptionDetails?.text ?? ''
        if (why.includes('ambiguous'))
          fail('AMBIGUOUS', `${targetName(wanted)} matches more than one element; use a ref from snap`)
        fail('STALE', `Element ${target} is not on the page any more; take a new snapshot`)
      }
      try {
        await this.dispatch('DOM.setFileInputFiles', { files, objectId })
      } finally {
        await this.cdp.send('Runtime.releaseObjectGroup', { objectGroup: 'chrome-use' }, this.sessionId).catch(() => {})
      }
    })
    const held = await this.eval<{ names?: string[]; reason?: string }>(filesExpression(wanted))
    if (held.reason === 'not-file') fail('NOT_INTERACTABLE', `Element ${target} is not a file input`)
    if (held.reason === 'ambiguous')
      fail('AMBIGUOUS', `${targetName(wanted)} matches more than one element; use a ref from snap`)
    const expected = files.map((file) => basename(file))
    const actual = held.names ?? []
    if (actual.length !== expected.length || expected.some((name, index) => name !== actual[index]))
      fail(
        'INPUT_MISMATCH',
        `Element ${target} holds ${JSON.stringify(actual)} after the upload; the page did not keep the file(s)`,
      )
    return snapshot
  }

  /** Runs one action that came from a snapshot or a decision. */
  async act(action: SnapshotAction, text?: string): Promise<SnapshotResult> {
    if (action.kind === 'click') return this.click(action.ref)
    if (action.kind === 'select') return this.select(action.ref, action.value)
    if (typeof text !== 'string') fail('NEEDS_TEXT', `No text to type into ${action.label}`)
    return this.type(action.ref, text)
  }

  /**
   * Resolves true once the page has stopped loading and changing, false when
   * maxTime seconds pass first. Waits on the same evidence an action does: no
   * request in flight and no mutation for the quiet window. A page that keeps
   * polling resolves false rather than hanging.
   */
  async waitForIdle(options: IdleOptions = {}): Promise<boolean> {
    return await this.live.waitForQuiet((options.maxTime ?? 3) * 1000)
  }

  /** Polls the page until `expression` is truthy. */
  async waitFor<T = unknown>(expression: string, options: WaitOptions = {}): Promise<T> {
    return this.poll<T>(expression, (value) => value != null && value !== false && value !== '', options)
  }

  /** Polls until location.href equals `wanted`, or matches the expression. */
  async waitForURL(wanted: string | RegExp, options: WaitOptions = {}): Promise<void> {
    const pattern = typeof wanted === 'string' ? undefined : new RegExp(wanted.source, wanted.flags)
    await this.poll(
      'location.href',
      (value) => typeof value === 'string' && (pattern ? pattern.test(value) : value === wanted),
      options,
    )
  }

  /** Polls until the page text contains `text`. */
  async waitForText(text: string, options: WaitOptions & { exact?: boolean } = {}): Promise<void> {
    const wanted = text.replaceAll(/\s+/g, ' ').trim().toLowerCase()
    await this.poll(
      '(document.body ? document.body.innerText : "").replace(/\\s+/g, " ").trim()',
      (value) => {
        const page = typeof value === 'string' ? value.toLowerCase() : ''
        return options.exact ? page === wanted : page.includes(wanted)
      },
      options,
    )
  }

  private async poll<T = unknown>(
    expression: string,
    done: (value: unknown) => boolean,
    options: WaitOptions = {},
  ): Promise<T> {
    const maxTime = options.maxTime ?? 10
    const deadline = Date.now() + maxTime * 1000
    while (true) {
      const value = await this.eval<T>(expression).catch(() => undefined)
      if (done(value)) return value as T
      if (Date.now() >= deadline) fail('TIMEOUT', `The page did not reach the expected state within ${maxTime}s`)
      await delay(200)
    }
  }

  async screenshot(file?: string, options: ScreenshotOptions = {}): Promise<Buffer> {
    const shot = await this.cdp.send<{ data: string }>(
      'Page.captureScreenshot',
      options.full ? await this.fullPageParams() : { format: 'png' },
      this.sessionId,
    )
    const buffer = Buffer.from(shot.data, 'base64')
    if (file) await writeFile(file, buffer)
    return buffer
  }

  async tabs(): Promise<TabInfo[]> {
    const targets = await listTargets(this.port)
    return targets.map((target) => ({ id: target.id, url: target.url, title: target.title }))
  }

  /** Closes a tab, the attached one by default. */
  async closeTab(targetId = this.targetId): Promise<void> {
    await this.cdp.send('Target.closeTarget', { targetId })
    const state = readState()
    if (state && state.tab === targetId) writeState({ ...state, tab: undefined })
  }

  async use(tab: string): Promise<void> {
    const target = pickTarget(await listTargets(this.port), tab)
    this.sessionId = await this.cdp.attach(target.id)
    this.targetId = target.id
    await this.enable()
    this.remember()
  }

  close(): void {
    this.watchTabs()
    this.detach()
    this.cdp.close()
  }

  /** Resolves when the tab starts a top level navigation, or when maxTime seconds pass. */ private waitForNavigation(
    maxTime = 0.8,
  ): Promise<void> {
    return new Promise((done) => {
      let off = () => {}
      const timer = setTimeout(() => {
        off()
        done()
      }, maxTime * 1000)
      off = this.cdp.on((event) => {
        if (event.sessionId !== this.sessionId) return
        if (event.method === 'Page.frameNavigated' && isTopFrame(event.params)) {
          clearTimeout(timer)
          off()
          done()
        }
      })
    })
  }

  private async stopLoading(): Promise<void> {
    await this.cdp.send('Page.stopLoading', {}, this.sessionId).catch(() => {})
  }

  private async enable(): Promise<void> {
    await this.cdp.send('DOM.enable', {}, this.sessionId)
    await this.cdp.send('Page.enable', {}, this.sessionId)
    await this.cdp.send('Runtime.enable', {}, this.sessionId)
    // Network events are what tell an update that only an XHR carried apart from
    // an action that did nothing.
    await this.cdp.send('Network.enable', {}, this.sessionId)
    // Page focus is independent of the user's active window and keyboard focus.
    await this.cdp.send('Emulation.setFocusEmulationEnabled', { enabled: true }, this.sessionId)
    await this.cdp.send('Page.setLifecycleEventsEnabled', { enabled: true }, this.sessionId)
  }

  private async fullPageParams(): Promise<Record<string, unknown>> {
    const metrics = await this.cdp.send<{ cssContentSize: { width: number; height: number } }>(
      'Page.getLayoutMetrics',
      {},
      this.sessionId,
    )
    const { width, height } = metrics.cssContentSize
    return { format: 'png', captureBeyondViewport: true, clip: { x: 0, y: 0, width, height, scale: 1 } }
  }

  private async dispatchChord(chord: Chord): Promise<void> {
    const spec = KEYS[chord.name]
    const base: Record<string, unknown> = { key: chord.name, modifiers: chord.modifiers }
    if (spec) {
      base.code = spec.code
      base.windowsVirtualKeyCode = spec.keyCode
      base.nativeVirtualKeyCode = spec.keyCode
      // Enter and Space only run their default action, such as submitting a form or
      // activating a button, when the key down carries text. Other keys work raw.
      if (spec.text && !chord.modifiers) {
        base.text = spec.text
        base.unmodifiedText = spec.text
      }
    } else if (chord.name.length === 1) {
      if (/[a-z]/i.test(chord.name)) base.code = `Key${chord.name.toUpperCase()}`
      else if (/[0-9]/.test(chord.name)) base.code = `Digit${chord.name}`
      if (!chord.modifiers) base.text = chord.name
    } else {
      fail('NOT_INTERACTABLE', `Unknown key ${chord.name}`)
    }
    const command = chord.modifiers ? COMMANDS[chord.name.toLowerCase()] : undefined
    if (command) base.commands = [command]
    await this.dispatch('Input.dispatchKeyEvent', { type: base.text ? 'keyDown' : 'rawKeyDown', ...base })
    await this.dispatch('Input.dispatchKeyEvent', { type: 'keyUp', ...base })
  }

  private remember(): void {
    const state = readState()
    if (state) writeState({ ...state, tab: this.targetId })
  }

  private async pointOf(target: Target): Promise<Point> {
    const hit = await this.eval<TargetHit>(resolveExpression(target))
    const name = targetName(target)
    if (hit.reason === 'gone' || hit.reason === 'hidden') {
      fail('STALE', `Element ${name} is not on the page any more; take a new snapshot`)
    }
    if (hit.reason === 'bad-selector') fail('NOT_INTERACTABLE', `${name} is not a valid CSS selector or XPath`)
    if (hit.reason === 'ambiguous')
      fail('AMBIGUOUS', `${name} matches more than one element; use a ref from snap, or a more specific target`)
    if (hit.reason) {
      fail('NOT_INTERACTABLE', `Element ${name} cannot be clicked (${hit.reason}); take a new snapshot`)
    }
    const { x, y } = hit
    if (x == null || y == null) fail('NOT_INTERACTABLE', `Element ${name} has no position; take a new snapshot`)
    return { x, y }
  }

  private async mouse(point: Point, hover = false): Promise<void> {
    await this.dispatch('Input.dispatchMouseEvent', { type: 'mouseMoved', x: point.x, y: point.y })
    if (hover) return
    for (const type of ['mousePressed', 'mouseReleased']) {
      await this.dispatch('Input.dispatchMouseEvent', {
        type,
        x: point.x,
        y: point.y,
        button: 'left',
        clickCount: 1,
      })
    }
  }

  /** Answers the dialog the page is waiting on. The text goes to a prompt. */
  async acceptDialog(promptText?: string): Promise<void> {
    await this.answerDialog(true, promptText)
  }

  async dismissDialog(): Promise<void> {
    await this.answerDialog(false)
  }

  private async answerDialog(accept: boolean, promptText?: string): Promise<void> {
    try {
      await this.cdp.send(
        'Page.handleJavaScriptDialog',
        { accept, ...(promptText === undefined ? {} : { promptText }) },
        this.sessionId,
        5_000,
      )
    } catch (error) {
      fail('NOT_INTERACTABLE', `No JavaScript dialog is waiting to be answered (${messageOf(error)})`)
    }
    this.pendingDialog = undefined
  }

  /**
   * Refuses every page command while a dialog is unanswered: Chromium holds
   * renderer messages until the dialog closes, so sending one only spends a
   * timeout to learn the same thing this check already knows.
   */
  private assertAnswered(): void {
    if (!this.pendingDialog) return
    const { type, message } = this.pendingDialog
    fail(
      'DIALOG_PENDING',
      `The page is waiting on ${type} ${JSON.stringify(message)}; nothing was answered. Answer it, then continue: chrome-use dialog accept | chrome-use dialog dismiss`,
    )
  }

  /**
   * Sends a command that can open a dialog. A click on `confirm()` never acks:
   * the renderer is held until someone answers, so waiting for the ack would
   * hide the question behind a timeout. The send keeps running; the caller gets
   * control back the moment the dialog is known.
   */
  private async dispatch(method: string, params: Record<string, unknown>, timeout = 30_000): Promise<void> {
    this.assertAnswered()
    const pending = this.cdp.send(method, params, this.sessionId, timeout)
    // The command finishes long after the caller moved on, or fails because the
    // dialog was dismissed into a navigation. Neither is this call's business.
    pending.catch(() => {})
    let cancel = () => {}
    const opened = new Promise<void>((resolve) => {
      const waiter = () => resolve()
      this.dialogWaiters.add(waiter)
      cancel = () => this.dialogWaiters.delete(waiter)
    })
    try {
      await Promise.race([pending, opened])
    } finally {
      cancel()
    }
  }

  /**
   * Watches tabs the page opens, so a popup is named in the snapshot that
   * follows the action instead of only in the next `status` call. Discover
   * events also cover tabs the user opens, which is the same information: the
   * line says "new tab" rather than claiming the page opened it.
   */
  private watchNewTabs(knownIds: string[]): void {
    const seen = new Set(knownIds)
    seen.add(this.targetId)
    this.cdp.send('Target.setDiscoverTargets', { discover: true }).catch(() => {})
    this.watchTabs = this.cdp.on((event) => {
      const info = event.params.targetInfo as
        | { targetId?: string; type?: string; url?: string; title?: string; openerId?: string }
        | undefined
      const page = info?.type === 'page' ? info : undefined
      if (!page?.targetId) return
      if (/^(devtools|chrome-extension|chrome):/.test(page.url ?? '')) return
      if (event.method === 'Target.targetInfoChanged') {
        // A new tab is announced before it navigates, so its URL arrives later.
        const popup = this.opened.find((entry) => entry.id === page.targetId)
        if (popup) {
          popup.url = page.url || popup.url
          popup.title = page.title || popup.title
        }
        return
      }
      if (event.method !== 'Target.targetCreated') return
      if (seen.has(page.targetId)) return
      seen.add(page.targetId)
      this.opened.push({
        id: page.targetId,
        url: page.url ?? '',
        title: page.title ?? '',
        ...(page.openerId ? { opener: page.openerId } : {}),
      })
      if (this.opened.length > 5) this.opened.shift()
    })
  }

  /**
   * Runs one action and returns the snapshot it produced, with what the action
   * did to the page. Every action goes through here, so an outcome is measured by
   * the action that caused it instead of inferred from two snapshots by a caller.
   */
  private async acted(run: () => Promise<void>): Promise<SnapshotResult> {
    const before = await this.live.probe()
    const began = Date.now()
    await run()
    const after = await this.live.settle({ since: began })
    return { ...(await this.snap()), outcome: this.live.outcome(before, after) }
  }
}

/** Shorthand for `Session.connect`, which is what most scripts and the CLI use. */
export function connect(options: ConnectOptions = {}): Promise<Session> {
  return Session.connect(options)
}
