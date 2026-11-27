// Named smoke cases. Each one starts from a fixture page it navigates to, so a
// failing case can be rerun alone: node scripts/smoke.ts --only edge

import type { Session, Snapshot, SnapshotElement } from '../src/index.ts'

import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { buildRequest, ChromeUseError, collectActions, run, runScript } from '../src/index.ts'

export interface CaseContext {
  bu: Session
  /** Base url of the fixture server, ending in a slash. */
  url: string
  /** A scratch directory the run removes afterwards. */
  home: string
  check(name: string, condition: boolean, detail?: string): void
  findByLabel(snap: Snapshot, text: string): SnapshotElement
}

export interface Case {
  name: string
  run(ctx: CaseContext): Promise<void>
}

function errorCode(error: unknown): string {
  return error instanceof ChromeUseError ? error.code : String(error)
}

async function capture(action: () => Promise<unknown>): Promise<unknown> {
  try {
    await action()
  } catch (error) {
    return error
  }
}

/** The default page: text, a form, an alert, a popup tab, an upload, a shadow root, frames. */
async function mainCase({ bu, url, home, check, findByLabel }: CaseContext): Promise<void> {
  await bu.open(url)
  let snap = await bu.snap()
  check('snapshot has url', snap.url === url, snap.url)
  check('snapshot has text', snap.text.includes('Hotel search'), snap.text.slice(0, 40))
  check(
    'snapshot has searchbox',
    snap.elements.some((element) => element.role === 'textbox'),
  )
  check(
    'snapshot has select',
    snap.elements.some((element) => element.role === 'combobox'),
  )

  const where = findByLabel(snap, 'where to')
  snap = await bu.type(where.ref, 'Lisbon')
  const typed = snap.elements.find((element) => element.ref === where.ref)
  check('type sets value', typed?.value === 'Lisbon', typed?.value)

  const stay = snap.elements.find((element) => element.role === 'combobox')
  if (!stay) throw new Error('the fixture lost its select')
  snap = await bu.select(stay.ref, 'design')
  const selectAction = snap.actions.find((action) => action.kind === 'select')
  check(
    'select updates options',
    !!selectAction && selectAction.current_value === 'Design',
    JSON.stringify(selectAction?.current_value),
  )

  const search = findByLabel(snap, 'search')
  snap = await bu.click(search.ref)
  check('click runs the handler', snap.text.includes('searched:Lisbon:design'), snap.text.slice(0, 80))

  snap = await bu.type(where.ref, 'Porto')
  await bu.press('Enter')
  snap = await bu.snap()
  check('enter submits the form', snap.text.includes('enter:Porto'), snap.text.slice(0, 80))

  const popup = findByLabel(snap, 'popup')
  snap = await bu.click(popup.ref)
  check('alert counted', snap.dialogs >= 1, String(snap.dialogs))
  check('alert keeps what it said', snap.dialog === 'alert "hi there"', String(snap.dialog))

  // a target=_blank link opens a tab; the library never follows it on its own
  const original = bu.targetId
  const blank = findByLabel(await bu.snap(), 'open detail')
  const blankSnap = await bu.click(blank.ref)
  let tabs = await bu.tabs()
  for (let attempt = 0; attempt < 10 && !tabs.some((tab) => tab.url.endsWith('/detail')); attempt++) {
    await new Promise((done) => setTimeout(done, 100))
    tabs = await bu.tabs()
  }
  const detail = tabs.find((tab) => tab.url.endsWith('/detail'))
  check('target=_blank opens a tab', !!detail, JSON.stringify(tabs.map((tab) => tab.url)))
  check(
    'the snapshot names the tab it opened',
    !!blankSnap.popups?.some((popup) => popup.url.endsWith('/detail')),
    JSON.stringify(blankSnap.popups),
  )
  if (detail) {
    await bu.use(detail.id)
    check('use switches tab', (await bu.snap()).url.endsWith('/detail'))
  }
  const switched = collectActions(await bu.snap(), { tabs: await bu.tabs(), current: bu.targetId })
  check(
    'table offers switch controls',
    Object.values(switched.controls).some((control) => control.kind === 'switch'),
  )
  await bu.use(original)
  if (detail) {
    await bu.closeTab(detail.id)
    check('closeTab closes a tab', !(await bu.tabs()).some((tab) => tab.id === detail.id))
  }

  // file inputs are reachable and can be attached to
  await writeFile(join(home, 'note.txt'), 'hello')
  const attach = findByLabel(await bu.snap(), 'attachment')
  check('snapshot lists file inputs', attach?.role === 'file', JSON.stringify(attach))
  if (attach) {
    await bu.upload(attach.ref, [join(home, 'note.txt')])
    check('upload attaches a file', (await bu.eval('document.getElementById("attach").files[0]?.name')) === 'note.txt')
  }

  // open shadow roots and same origin frames are part of the page
  const deep = await bu.snap()
  const shadow = deep.elements.find((element) => element.label === 'Shadow button')
  const framed = deep.elements.find((element) => element.label === 'Inner button')
  check('snapshot reaches shadow roots', !!shadow, JSON.stringify(deep.elements.map((element) => element.label)))
  check('snapshot reaches same origin frames', !!framed, '')
  check('snapshot counts unreadable frames', deep.hiddenFrames === 1, String(deep.hiddenFrames))
  if (shadow) {
    await bu.click(shadow.ref)
    check('shadow button clicks', (await bu.eval('document.querySelector("deep-card").dataset.clicked')) === '1')
  }
  if (framed) {
    await bu.click(framed.ref)
    check('framed button clicks', (await bu.eval('document.getElementById("deep-out").textContent')) === 'inner')
  }

  // opening the same url twice must not keep the old scroll position
  await bu.eval('document.body.style.minHeight = "4000px"; window.scrollTo(0, 1200)')
  await bu.open(url)
  check('open resets the scroll position', (await bu.eval<number>('scrollY')) === 0, String(await bu.eval('scrollY')))

  // history back, once the tab has somewhere to go
  await bu.open(`${url}detail`)
  const back = collectActions(await bu.snap())
  const backControl = Object.values(back.controls).find((control) => control.kind === 'back')
  check('table offers back after a navigation', !!backControl, JSON.stringify(Object.keys(back.controls)))
  await bu.open(url)

  // table + request generation
  const field = findByLabel(await bu.snap(), 'where to')
  snap = await bu.type(field.ref, 'Porto')
  const table = collectActions(snap)
  check('table has click targets', Object.keys(table.targets.CLICK).length > 0)
  check('table has fill targets', Object.keys(table.targets.TYPE_TEXT).length > 0)
  check('table has wait control', !!table.controls.WAIT)
  const request = buildRequest({ goal: 'Search Lisbon design hotels', snap, table })
  check('request model default', request.model === 'typesafe/jev')
  check('request has operation question', !!request.questions.operation)
  check('request has target heads', !!request.questions.click_target && !!request.questions.type_text_target)
  const operation = request.questions.operation
  check('operation offers DONE and BLOCKED', 'DONE' in operation.criteria && 'BLOCKED' in operation.criteria)
  const criteria = request.questions.type_text_target.criteria
  check(
    'fill criteria keyed by ref',
    Object.keys(criteria).every((key) => /^e\d+-[a-z0-9]+$/.test(key)),
  )
  check(
    'fill criteria shows current value',
    Object.values(criteria).some((entry) => (entry as Record<string, unknown>).current_value === 'Porto'),
  )
  check('page text capped', request.state.page.text.length <= 6000)

  const dry = await run(bu, {
    goal: 'Search Lisbon',
    maxSteps: 1,
    jev: { baseUrl: '', apiKey: '', model: 'typesafe/jev' },
    dryRun: true,
  })
  check('run dry-run returns request', dry.status === 'dry-run' && !!dry.request, dry.status)
}

/** Clicking, hovering, pointing, naming an element again, and answering a dialog. */
async function edgeCase({ bu, url, home, check, findByLabel }: CaseContext): Promise<void> {
  await bu.open(`${url}edge`)
  const visible = findByLabel(await bu.snap(), 'visible button')
  await bu.click(visible.ref)
  check('a visible click does not scroll', (await bu.eval<number>('scrollY')) === 0, String(await bu.eval('scrollY')))
  check('a visible click lands', (await bu.eval<number>('window.clicks')) === 1, String(await bu.eval('window.clicks')))
  const covered = findByLabel(await bu.snap(), 'covered button')
  await bu.click(covered.ref)
  check('a covered click lands', (await bu.eval<number>('window.clicks')) === 2, String(await bu.eval('window.clicks')))
  check('a covered click never presses the footer', (await bu.eval('window.wrongClicks ?? 0')) === 0)

  // hover opens a menu the snapshot can then act on
  await bu.hover('#hover')
  const opened = await bu.snap()
  const item = opened.elements.find((element) => element.label === 'Menu item')
  check('hover reveals a menu', !!item, JSON.stringify(opened.elements.map((element) => element.label)))
  if (item) {
    await bu.click(item.ref)
    check('a hovered menu clicks', (await bu.eval('window.menu')) === 1)
  }

  // a region the page only marked with a pointer cursor is an element too
  let snap = await bu.snap()
  const card = findByLabel(snap, 'design hotel')
  check('a pointer region is listed', card.role === 'clickable', card.role)
  await bu.click(card.ref)
  check(
    'a pointer region clicks',
    (await bu.eval('window.cardClicks')) === 1,
    String(await bu.eval('window.cardClicks')),
  )
  snap = await bu.snap()
  const listed = snap.elements.map((element) => element.label)
  check('a region holding a control is left out', !listed.includes('Wrapper card'), JSON.stringify(listed))
  check('the control inside it is listed', listed.includes('Inner action'), JSON.stringify(listed))

  // an action reports what it did instead of leaving it to a diff of two snapshots
  const noop = findByLabel(await bu.snap(), 'does nothing')
  const quiet = await bu.click(noop.ref)
  check('a click that changes nothing says so', quiet.outcome?.kind === 'none', JSON.stringify(quiet.outcome))

  // a response that lands 400ms after the click is still part of the click
  const fetching = await bu.click(findByLabel(await bu.snap(), 'loads over the network').ref)
  const fetched = await bu.eval<string>('document.getElementById("fetched").textContent')
  check('settle waits for the request the click started', fetched === 'slow result', fetched)
  check(
    'the late update is reported as a change',
    fetching.outcome?.kind === 'changed',
    JSON.stringify(fetching.outcome),
  )

  // an upload box that hides its input still offers the upload
  await writeFile(join(home, 'note.txt'), 'hello')
  const hidden = (await bu.snap()).elements.find((element) => element.label === 'Hidden attachment')
  check('a hidden file input is listed', hidden?.hidden === true && hidden.role === 'file', JSON.stringify(hidden))
  if (hidden) {
    await bu.upload(hidden.ref, [join(home, 'note.txt')])
    check(
      'a hidden file input takes the file',
      (await bu.eval('document.getElementById("hidden-upload").files[0]?.name')) === 'note.txt',
    )
  }

  // targets that find the element again after a document changed
  await bu.click('loc=role:button[name="Save order"]')
  check('loc=role finds the button', (await bu.eval('window.saved')) === 1)
  const duplicated = await capture(() => bu.click('text=Duplicate action'))
  check('a target that matches twice is refused', errorCode(duplicated) === 'AMBIGUOUS', errorCode(duplicated))
  const missing = await capture(() => bu.click('loc=role:button[name="Not on this page"]'))
  check('a locator with no match is refused', errorCode(missing) === 'STALE', errorCode(missing))
  await bu.click('xpath=//button[@id="save"]')
  check('xpath finds the button', (await bu.eval('window.saved')) === 2, String(await bu.eval('window.saved')))
  await bu.click('text="Order detail"')
  check('text= follows the link', (await bu.eval<string>('location.pathname')).endsWith('/detail'))
  await bu.open(`${url}edge`)
  await bu.click('loc=href:/detail')
  check('loc=href follows the link', (await bu.eval<string>('location.pathname')).endsWith('/detail'))
  await bu.open(`${url}edge`)

  // locators are opt-in, so the default table keeps its width
  const located = await bu.snap({ locators: true })
  const save = located.elements.find((element) => element.label === 'Save order')
  check('snap --locators prints a role locator', save?.loc === 'role:button[name="Save order"]', String(save?.loc))
  const plain = await bu.snap()
  check(
    'a plain snapshot carries no locators',
    plain.elements.every((element) => element.loc === undefined),
  )

  // a confirm is a question, not a click to swallow
  const ask = findByLabel(await bu.snap(), 'ask before leaving')
  const pending = await capture(() => bu.click(ask.ref))
  check('a confirm is left open for the caller', errorCode(pending) === 'DIALOG_PENDING', errorCode(pending))
  const blocked = await capture(() => bu.snap())
  check('page commands do not wait on the dialog', errorCode(blocked) === 'DIALOG_PENDING', errorCode(blocked))
  await bu.acceptDialog()
  check('accepting the confirm answers yes', (await bu.eval('window.answer')) === true)
  await bu.snap()

  // a canvas has no role, so only a screenshot and a point can reach it
  await bu.eval('document.getElementById("board").scrollIntoView({ block: "center", behavior: "instant" })')
  const box = await bu.eval<{ x: number; y: number; width: number; height: number }>(
    'JSON.parse(JSON.stringify(document.getElementById("board").getBoundingClientRect()))',
  )
  const pointX = Math.round(box.x + box.width / 2)
  const pointY = Math.round(box.y + box.height / 2)
  const look = await bu.point(pointX, pointY, { dryRun: true })
  check('a point describes its target', look.hit === 'canvas', String(look.hit))
  check('a dry run presses nothing', (await bu.eval('window.boardClicks ?? 0')) === 0)
  await bu.point(pointX, pointY)
  check('a point clicks', (await bu.eval('window.boardClicks')) === 1, String(await bu.eval('window.boardClicks')))
  const outside = await capture(() => bu.point(-5, 5))
  check('a point outside the viewport is rejected', errorCode(outside) === 'NOT_INTERACTABLE', String(outside))
}

/** Fields that silently drop or revert what they were given are failures, not successes. */
async function formsCase({ bu, url, home, check, findByLabel }: CaseContext): Promise<void> {
  await bu.open(`${url}edge`)
  const revert = findByLabel(await bu.snap(), 'revert field')
  const reverted = await capture(() => bu.type(revert.ref, 'typed'))
  check('a reverted value is reported', errorCode(reverted) === 'INPUT_MISMATCH', String(reverted))

  const readonlyField = findByLabel(await bu.snap(), 'read only field')
  const readonly = await capture(() => bu.type(readonlyField.ref, 'x'))
  check('a read only field is rejected', errorCode(readonly) === 'NOT_INTERACTABLE', String(readonly))

  const shortField = findByLabel(await bu.snap(), 'short field')
  const tooLong = await capture(() => bu.type(shortField.ref, 'abcd'))
  check('a value over maxlength is rejected', errorCode(tooLong) === 'NOT_INTERACTABLE', String(tooLong))

  const pick = findByLabel(await bu.snap(), 'pick')
  const kept = await capture(() => bu.select(pick.ref, 'b'))
  check('a select the page reverts is reported', errorCode(kept) === 'INPUT_MISMATCH', String(kept))

  // an empty text clears the field, and an upload the page drops is a failure
  const scratch = findByLabel(await bu.snap(), 'scratch field')
  await bu.type(scratch.ref, 'abc')
  check('type fills the field', (await bu.eval<string>('document.getElementById("scratch").value')) === 'abc')
  await bu.type(scratch.ref, '')
  check('an empty type clears the field', (await bu.eval<string>('document.getElementById("scratch").value')) === '')

  await writeFile(join(home, 'note.txt'), 'hello')
  const guarded = findByLabel(await bu.snap(), 'guarded upload')
  const dropped = await capture(() => bu.upload(guarded.ref, [join(home, 'note.txt')]))
  check('a dropped upload is reported', errorCode(dropped) === 'INPUT_MISMATCH', String(dropped))
}

/** Waits, stale refs, scripts, and the raw protocol. */
async function runtimeCase({ bu, url, check, findByLabel }: CaseContext): Promise<void> {
  await bu.open(`${url}edge`)
  await bu.waitForText('sticky footer')
  await bu.waitForURL(/\/edge$/)
  await bu.waitFor('document.body !== null')
  const timedOut = await capture(() => bu.waitFor('false', { maxTime: 0.3 }))
  check('waitFor times out', errorCode(timedOut) === 'TIMEOUT', String(timedOut))

  await bu.open(url)
  const where = findByLabel(await bu.snap(), 'where to').ref
  await bu.open(`${url}detail`)
  const stale = await capture(() => bu.click(where))
  check('stale ref rejected', errorCode(stale) === 'STALE', String(stale))

  await bu.open(url)
  check('runScript binds cu', (await runScript(bu, 'const { url } = await cu.snap(); return url')) === url)
  check('runScript aliases bu to cu', (await runScript(bu, 'return bu === cu')) === true)

  const title = await bu.eval('document.title')
  check('eval works', title === 'fixture', String(title))

  const ids = await bu.send<{ targetInfos: unknown[] }>('Target.getTargets')
  check('raw cdp works', Array.isArray(ids.targetInfos))
}

export const cases: Case[] = [
  { name: 'main', run: mainCase },
  { name: 'edge', run: edgeCase },
  { name: 'forms', run: formsCase },
  { name: 'runtime', run: runtimeCase },
]
