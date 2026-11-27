import { fail } from './errors.ts'

/**
 * Position of a node in the outermost viewport. A frame reports its rectangles
 * relative to its own document, so every ancestor frame is added on the way up.
 */
const OFFSET = `function offsetOf(node) {
  let x = 0
  let y = 0
  let doc = node.ownerDocument
  while (doc && doc.defaultView && doc.defaultView.frameElement) {
    const frame = doc.defaultView.frameElement
    const rect = frame.getBoundingClientRect()
    x += rect.x + frame.clientLeft
    y += rect.y + frame.clientTop
    doc = frame.ownerDocument
  }
  return { x: x, y: y }
}`

const POINT = `function pointOf(element) {
  const rect = element.getBoundingClientRect()
  if (rect.width <= 0 || rect.height <= 0) return null
  const offset = offsetOf(element)
  const left = Math.max(rect.left + offset.x, 0)
  const top = Math.max(rect.top + offset.y, 0)
  const right = Math.min(rect.right + offset.x, innerWidth)
  const bottom = Math.min(rect.bottom + offset.y, innerHeight)
  if (right <= left || bottom <= top) return null
  return { x: (left + right) / 2, y: (top + bottom) / 2 }
}`

/** Walks up open shadow roots and frames to the root that owns the outermost viewport. */
const FRAME = `function frameOf(node) {
  let probe = node
  let doc = probe.ownerDocument
  while (probe.getRootNode().host) probe = probe.getRootNode().host
  while (doc.defaultView && doc.defaultView.frameElement) {
    probe = doc.defaultView.frameElement
    doc = probe.ownerDocument
  }
  return { probe: probe, doc: doc }
}`

/** True when every edge of the box sits inside the outermost viewport. */
const ONSCREEN = `function onScreen(element) {
  const rect = element.getBoundingClientRect()
  if (rect.width <= 0 || rect.height <= 0) return false
  const offset = offsetOf(element)
  return rect.left + offset.x >= 0 && rect.top + offset.y >= 0 &&
    rect.right + offset.x <= innerWidth && rect.bottom + offset.y <= innerHeight
}`

const CLICKABLE = `function clickable(element) {
  if (!element.checkVisibility({ checkVisibilityCSS: true })) return false
  if (element.checkVisibility({ checkOpacity: true })) return true
  return element.ownerDocument.defaultView.getComputedStyle(element).pointerEvents != 'none'
}`

/** The roles the element table lists, shared by the snapshot and role locators. */
const ROLE = `const ROLES = ['button', 'link', 'checkbox', 'radio', 'switch', 'tab', 'menuitem', 'menuitemradio', 'option', 'gridcell', 'combobox', 'textbox', 'searchbox', 'spinbutton']
  const roleOf = (element) => {
    const explicit = element.getAttribute('role')
    if (ROLES.includes(explicit)) return explicit
    if (element.tagName === 'BUTTON' || element.tagName === 'SUMMARY') return 'button'
    if (element.tagName === 'A') return 'link'
    if (element.tagName === 'SELECT') return 'combobox'
    if (element.tagName === 'TEXTAREA' || element.isContentEditable) return 'textbox'
    if (element.tagName === 'INPUT') {
      if (element.type === 'file') return 'file'
      if (['checkbox', 'radio'].includes(element.type)) return element.type
      if (['button', 'submit', 'reset', 'image'].includes(element.type)) return 'button'
      if (element.type === 'search') return 'searchbox'
      if (element.type === 'number') return 'spinbutton'
      if (['text', 'email', 'url', 'tel', 'password'].includes(element.type)) return 'textbox'
    }
    return null
  }`

/** The accessible name, the same words the element table shows. */
const NAME = String.raw`const nameOf = (element, seen) => {
    if (!element || seen.has(element)) return ''
    seen.add(element)
    const referenced = (element.getAttribute('aria-labelledby') || '').split(/\s+/)
      .map((id) => nameOf(element.ownerDocument.getElementById(id), seen)).filter(Boolean).join(' ')
    return referenced || element.getAttribute('aria-label') ||
      [...(element.labels || [])].map((label) => nameOf(label, seen)).filter(Boolean).join(' ') ||
      (['button', 'submit', 'reset'].includes(element.type) ? element.value : '') ||
      element.getAttribute('alt') ||
      (element.tagName === 'INPUT' ? '' : [...element.childNodes].map((node) => node.nodeType === 3
        ? node.textContent
        : node.nodeType === 1 && node.getAttribute('aria-hidden') !== 'true' ? nameOf(node, seen) : '').join(' ').trim()) ||
      element.getAttribute('title') || element.getAttribute('placeholder') || ''
  }`

/**
 * Matching for `text=`, `loc=...` and `xpath=` targets. A node inside another
 * matching node is the same target seen twice, so only the deepest one counts.
 */
const FIND = String.raw`${ROLE}
  ${NAME}
  const matches = (predicate) => {
    const hits = []
    for (const node of document.body ? document.body.querySelectorAll('*') : []) {
      if (!predicate(node)) continue
      if (!node.checkVisibility({ checkVisibilityCSS: true })) continue
      if (node.closest('[aria-hidden="true"],[inert]')) continue
      hits.push(node)
    }
    return hits.filter((node) => !hits.some((other) => other !== node && node.contains(other)))
  }
  const textOf = (node) => {
    const text = node.innerText == null ? node.textContent : node.innerText
    return String(text || '').replace(/\s+/g, ' ').trim()
  }
  // Text matches a region, and the region that reacts is usually one of them.
  const only = (hits) => {
    if (hits.length === 0) return { reason: 'gone' }
    if (hits.length > 1) {
      const controls = hits.filter((node) => roleOf(node) !== null)
      if (controls.length === 1) return { element: controls[0] }
      return { reason: 'ambiguous' }
    }
    return { element: hits[0] }
  }`

const SOURCE = String.raw`(limit, withLocators) => {
  if (!document.body) return null
  const cache = window.__chromeUse || (window.__chromeUse = { ids: new WeakMap(), nodes: new Map(), next: 1, token: Math.random().toString(36).slice(2, 7) })
  const identity = (element) => {
    if (!cache.ids.has(element)) cache.ids.set(element, cache.next++)
    const id = cache.ids.get(element)
    cache.nodes.set(id, element)
    return id
  }
  for (const [id, element] of cache.nodes) if (!element.isConnected) cache.nodes.delete(id)

  ${ROLE}
  // What a pointer cursor is not allowed to duplicate: the real control wins.
  const CONTROL = 'button,a[href],input,select,textarea,summary,[role="button"],[role="link"],[role="menuitem"],[role="option"],[role="tab"],[contenteditable="true"]'
  // Cheaper than matching a selector against every node on a large page.
  const isCandidate = (element) => {
    const tag = element.tagName
    if (tag == 'BUTTON' || tag == 'INPUT' || tag == 'TEXTAREA' || tag == 'SELECT' || tag == 'SUMMARY') return true
    if (tag == 'A') return element.hasAttribute('href')
    const role = element.getAttribute('role')
    if (role) return ROLES.includes(role)
    return element.getAttribute('contenteditable') == 'true'
  }
  const safe = (element) => element.type !== 'hidden'
  const visible = (element) => !element.closest('[aria-hidden="true"],[inert]') &&
    element.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })
  const actionable = (element) => !element.closest('[aria-hidden="true"],[inert]') && clickable(element)
  let hiddenFrames = 0
  const frameDocument = (frame) => {
    try {
      return frame.contentDocument
    } catch (error) {
      return null
    }
  }

  ${OFFSET}
  ${POINT}
  ${CLICKABLE}

  ${NAME}

  const contextOf = (element, label) => {
    const block = element.closest('article,li,tr,section,dd,div')
    if (!block) return ''
    const text = (block.innerText || '').replace(/\s+/g, ' ').trim()
    return text.length > label.length && text.length > 20 ? text.slice(0, 80) : ''
  }

  // Open shadow roots and same document frames are walked in place, so the
  // element table follows document order instead of stopping at the top root.
  // One pass collects the candidates and the visible text, so a page is walked
  // once no matter how large it is, and the text keeps document order across
  // shadow roots and frames.
  const candidates = []
  const pointers = new Set()
  const cursors = new Map()
  const words = []
  const ranges = new Map()
  const MAX_CANDIDATES = 800
  const MAX_POINTERS = 120
  let length = 0

  const cursorOf = (element) => {
    if (cursors.has(element)) return cursors.get(element)
    const value = element.ownerDocument.defaultView.getComputedStyle(element).cursor
    cursors.set(element, value)
    return value
  }

  // Cursor inherits, so the region that introduces it is the region that reacts
  // to a click. Whole cards, rows and custom triggers are clickable without a
  // role, and a page that sets a pointer cursor on everything collapses to body.
  const markPointer = (element) => {
    if (pointers.size >= MAX_POINTERS) return
    let top = element
    while (top.parentElement && top.parentElement !== top.ownerDocument.body && cursorOf(top.parentElement) == 'pointer') {
      top = top.parentElement
    }
    if (top.tagName == 'HTML' || top.tagName == 'BODY' || top.closest(CONTROL)) return
    pointers.add(top)
  }

  const readWords = (node) => {
    if (length >= 6000) return
    const parent = node.parentElement
    if (!parent) return
    const text = node.textContent.trim()
    if (!text) return
    const doc = parent.ownerDocument
    const view = doc.defaultView
    // The block box is the cheap geometric filter: one element rect, where the
    // per node range below costs more to build and measure. Most text on a large
    // page fails here, and the two tests agree on what is on screen.
    const box = parent.getBoundingClientRect()
    if (box.width <= 0 || box.height <= 0 || box.bottom <= 0 || box.top >= view.innerHeight || box.right <= 0 || box.left >= view.innerWidth) return
    let range = ranges.get(doc)
    if (!range) {
      range = doc.createRange()
      ranges.set(doc, range)
    }
    range.selectNodeContents(node)
    const rect = range.getBoundingClientRect()
    if (rect.width <= 0 || rect.height <= 0 || rect.right <= 0 || rect.bottom <= 0 || rect.left >= innerWidth || rect.top >= innerHeight) return
    if (parent.closest('script,style,noscript,template') || !visible(parent)) return
    // Skip links are clipped to a pixel, but their text range still measures big.
    const style = view.getComputedStyle(parent)
    if (style.clip != 'auto' || style.clipPath != 'none') return
    if (style.cursor == 'pointer' && !isCandidate(parent)) markPointer(parent)
    // A rect is reported in its frame's own viewport, so only a node inside one
    // needs the ancestor walk that maps it onto the outermost viewport.
    if (doc !== document) {
      const offset = offsetOf(parent)
      const x = rect.x + offset.x
      const y = rect.y + offset.y
      if (y + rect.height <= 0 || y >= innerHeight || x + rect.width <= 0 || x >= innerWidth) return
    }
    words.push(text)
    length += text.length
  }

  const walk = (root) => {
    const doc = root.ownerDocument || document
    const walker = doc.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT)
    let node
    while ((node = walker.nextNode())) {
      if (node.nodeType == 1) {
        const element = node
        if (candidates.length < MAX_CANDIDATES && isCandidate(element)) candidates.push(element)
        if (element.shadowRoot) walk(element.shadowRoot)
        if (element.tagName === 'IFRAME') {
          const child = frameDocument(element)
          if (child && child.body) walk(child.body)
          else hiddenFrames++
        }
      } else {
        readWords(node)
      }
    }
  }
  walk(document.body)

  const elements = []
  const actions = []
  const index = new Map()
  let truncated = 0

  const add = (element, role, kind, label, options) => {
    if (actions.length >= limit) {
      truncated++
      return
    }
    const ref = 'e' + identity(element) + '-' + cache.token
    const operation = kind === 'click' ? 'CLICK' : kind === 'fill' ? 'TYPE_TEXT' : kind === 'upload' ? 'UPLOAD' : 'SELECT'
    let entry = index.get(ref)
    if (!entry) {
      const context = contextOf(element, label)
      entry = Object.assign({
        ref: ref,
        role: role,
        label: label,
        context: context || undefined,
        operations: [],
        value: options.value || '',
        hidden: options.hidden || undefined,
      }, options.state)
      index.set(ref, entry)
      elements.push(entry)
    }
    if (!entry.operations.includes(operation)) entry.operations.push(operation)
    actions.push(Object.assign({ ref: ref, kind: kind, label: label }, options.action))
  }

  for (const element of candidates) {
    if (!safe(element) || !actionable(element) || element.matches(':disabled') || element.closest('[aria-disabled="true"]')) continue
    const role = roleOf(element)
    if (!role) continue
    // A card can be taller than the viewport, so aim at the middle of the part
    // that is actually on screen instead of dropping it as out of view.
    const point = pointOf(element)
    if (!point) continue
    if (role === 'gridcell' && element.querySelector('button,[role="button"]')) continue
    const label = (nameOf(element, new Set()) || element.getAttribute('name') || element.id || role)
      .replace(/\s+/g, ' ').trim()
    const state = {}
    for (const key of ['checked', 'selected', 'expanded']) {
      const aria = element.getAttribute('aria-' + key)
      if (aria !== null) state[key] = aria
    }
    if (element.type === 'checkbox' || element.type === 'radio') state.checked = String(element.checked)
    const value = element.type === 'password' ? (element.value ? '••••' : '')
      : 'value' in element ? String(element.value)
      : element.isContentEditable || role === 'combobox' ? element.innerText.trim() : ''
    const push = (kind, actionLabel, action) => add(element, role, kind, actionLabel, { state: state, value: value, action: action })

    if (element.type === 'file') {
      push('upload', label, { value: '' })
    } else if (element.tagName === 'SELECT') {
      const current = [...element.selectedOptions].map((option) => option.label).join(', ')
      for (const option of element.options) {
        if (option.selected || option.disabled || option.closest('optgroup[disabled]')) continue
        push('select', label + ' → ' + option.label, { value: option.value, current_value: current })
      }
    } else {
      const editable = !element.readOnly && element.getAttribute('aria-readonly') !== 'true' &&
        (['textbox', 'searchbox', 'spinbutton'].includes(role) ||
          (role === 'combobox' && ['INPUT', 'TEXTAREA'].includes(element.tagName)))
      push(editable ? 'fill' : 'click', label, { value: value })
      if (editable) push('click', 'Open ' + label, { value: value })
    }
  }

  // A region the page made clickable with a cursor but gave no role: a card, a
  // list row, an icon or a custom trigger. Anything holding a real control is
  // left out, because that control is listed on its own.
  for (const element of pointers) {
    if (!actionable(element) || element.matches(':disabled') || element.closest('[aria-disabled="true"]')) continue
    if (element.querySelector(CONTROL)) continue
    if (!pointOf(element)) continue
    const label = (nameOf(element, new Set()) || element.getAttribute('title') || '').replace(/\s+/g, ' ').trim()
    if (!label || label.length > 160) continue
    add(element, 'clickable', 'click', label, { action: { value: '' } })
  }

  // A styled upload box hides the input it opens with display or opacity, which
  // leaves it out of the walk above. Its ref still works, so it is listed anyway:
  // an upload the table never offered is a step the caller cannot take.
  for (const element of document.querySelectorAll('input[type=file]')) {
    if (index.has('e' + identity(element) + '-' + cache.token)) continue
    const label = (nameOf(element, new Set()) || element.getAttribute('name') || element.id || 'file')
      .replace(/\s+/g, ' ').trim()
    add(element, 'file', 'upload', label, { value: '', hidden: true })
  }

  if (withLocators) {
    const counts = new Map()
    for (const entry of elements) {
      const key = entry.role + '\u0000' + entry.label
      counts.set(key, (counts.get(key) || 0) + 1)
    }
    for (const entry of elements) {
      // A label with a quote or a newline cannot be carried in a locator, a
      // select entry is named after its options, and a pointer region has no
      // role to find it by again. Those keep working through their ref.
      if (!entry.label || entry.label.length > 80) continue
      if (/["\\\n\r]/.test(entry.label)) continue
      if (entry.role === 'clickable' || entry.label.includes(' → ')) continue
      if (counts.get(entry.role + '\u0000' + entry.label) !== 1) continue
      entry.loc = 'role:' + entry.role + '[name="' + entry.label + '"]'
    }
  }

  return {
    url: location.href,
    title: document.title,
    w: innerWidth,
    h: innerHeight,
    text: words.join('\n').slice(0, 6000),
    scroll: { y: scrollY, height: document.documentElement.scrollHeight },
    history: history.length,
    hiddenFrames: hiddenFrames,
    elements: elements,
    actions: actions,
    truncated: truncated,
  }
}`

interface ElementRef {
  token: string
  id: number
}

/** A ref from a snapshot, a CSS selector, or a locator that survives a new document. */
export type Target =
  | { ref: string }
  | { selector: string }
  | { text: string; exact: boolean }
  | { role: string; name?: string; substring?: boolean }
  | { href: string }
  | { xpath: string }

const REF = /^e\d+-[a-z0-9]+$/

function unquote(value: string): string {
  const trimmed = value.trim()
  if (trimmed.length < 2 || !trimmed.startsWith('"') || !trimmed.endsWith('"')) return trimmed
  return trimmed.slice(1, -1).replaceAll(/\\(.)/g, '$1')
}

/** The forms an error can list when a target is missing or unreadable. */
const TARGET_FORMS =
  'a ref, a CSS selector, text=..., loc=css:..., loc=role:...[name="..."], loc=href:..., or xpath=...'

/**
 * A ref is `e<node id>-<document token>`; a bare CSS selector is what the table
 * leaves out. The prefixed forms look an element up again after the ref is
 * stale, at the cost of a page-wide search and a uniqueness rule.
 */
export function parseTarget(target: string): Target {
  const wanted = target.trim()
  if (!wanted) fail('NOT_INTERACTABLE', `A target is required: ${TARGET_FORMS}`)
  if (REF.test(wanted)) return { ref: wanted }
  // A typo in a ref should say so instead of turning into a failed selector lookup.
  if (/^e\d/.test(wanted)) fail('STALE', `Malformed element ref ${wanted}; take a new snapshot`)
  if (wanted.startsWith('text=')) {
    const raw = wanted.slice(5)
    const exact = raw.length > 1 && raw.startsWith('"') && raw.endsWith('"')
    const text = (exact ? unquote(raw) : raw).replaceAll(/\s+/g, ' ').trim()
    if (!text) fail('NOT_INTERACTABLE', 'text= needs a string to look for')
    return { text, exact }
  }
  if (wanted.startsWith('xpath=')) {
    const xpath = wanted.slice(6).trim()
    if (!xpath) fail('NOT_INTERACTABLE', 'xpath= needs an expression')
    return { xpath }
  }
  if (wanted.startsWith('loc=')) return parseLocator(wanted.slice(4))
  return { selector: wanted }
}

function parseLocator(body: string): Target {
  if (body.startsWith('css:')) {
    const selector = body.slice(4).trim()
    if (!selector) fail('NOT_INTERACTABLE', 'loc=css: needs a selector')
    return { selector }
  }
  if (body.startsWith('href:')) {
    const href = unquote(body.slice(5))
    if (!href) fail('NOT_INTERACTABLE', 'loc=href: needs a URL fragment')
    return { href }
  }
  if (body.startsWith('role:')) {
    const match = /^role:([a-z]+)(?:\[name(\*?)=(.*)\])?$/i.exec(body)
    if (!match)
      fail(
        'NOT_INTERACTABLE',
        `Cannot read ${JSON.stringify(body)}; expected loc=role:<role>, optionally with [name="..."] or [name*="..."]`,
      )
    const [, role, star, raw] = match
    const name = raw === undefined ? undefined : unquote(raw)
    return { role: role.toLowerCase(), ...(name === undefined ? {} : { name, substring: star === '*' }) }
  }
  fail('NOT_INTERACTABLE', `Cannot read loc=${body}; expected css:, role: or href:`)
}

/** How a target is named in an error message. */
export function targetName(target: Target): string {
  if ('ref' in target) return target.ref
  if ('selector' in target) return target.selector
  if ('text' in target) return target.exact ? `text=${JSON.stringify(target.text)}` : `text=${target.text}`
  if ('role' in target) {
    const star = target.substring ? '*' : ''
    const name = target.name === undefined ? '' : `[name${star}=${JSON.stringify(target.name)}]`
    return `loc=role:${target.role}${name}`
  }
  if ('href' in target) return `loc=href:${target.href}`
  return `xpath=${target.xpath}`
}

/** The expression that reads the live nodes the action helpers resolve later. */
export function snapshotExpression(limit: number, locators = false): string {
  return `(${SOURCE})(${limit}, ${locators})`
}

/** Refs are `e<node id>-<document token>`, so a ref from an older document never resolves. */
function splitRef(ref: string): ElementRef {
  const match = /^e(\d+)-([a-z0-9]+)$/.exec(ref)
  if (!match) fail('STALE', `Malformed element ref ${ref}; take a new snapshot`)
  return { token: match[2], id: Number(match[1]) }
}

/** Declares `element`, or returns `{ reason }` when the target no longer points at a live node. */
function locate(target: Target): string {
  if ('selector' in target) {
    return `let element = null
    try { element = document.querySelector(${JSON.stringify(target.selector)}) } catch (error) { return { reason: 'bad-selector' } }
    if (!element || !element.isConnected) return { reason: 'gone' }`
  }
  if ('ref' in target) {
    const { token, id } = splitRef(target.ref)
    return `const cache = window.__chromeUse
    if (!cache || cache.token !== ${JSON.stringify(token)}) return { reason: 'gone' }
    const element = cache.nodes.get(${id})
    if (!element || !element.isConnected) return { reason: 'gone' }`
  }
  if ('xpath' in target) {
    return `let element = null
    try {
      const found = document.evaluate(${JSON.stringify(target.xpath)}, document, null, XPathResult.ORDERED_NODE_SNAPSHOT_TYPE, null)
      if (found.snapshotLength > 1) return { reason: 'ambiguous' }
      element = found.snapshotItem(0)
    } catch (error) { return { reason: 'bad-selector' } }
    if (!element || !element.isConnected) return { reason: 'gone' }`
  }
  if ('text' in target) {
    const exact = target.exact
    return `${FIND}
    const wanted = ${JSON.stringify(target.text)}
    const found = only(matches((node) => {
      const text = textOf(node)
      return ${exact ? 'text === wanted' : 'text.toLowerCase().includes(wanted.toLowerCase())'}
    }))
    if (found.reason) return found
    const element = found.element`
  }
  if ('role' in target) {
    const name = target.name === undefined ? 'null' : JSON.stringify(target.name)
    const substring = target.substring === true
    return `${FIND}
    const role = ${JSON.stringify(target.role)}
    const wanted = ${name}
    const found = only(matches((node) => {
      if (roleOf(node) !== role) return false
      if (wanted === null) return true
      const label = nameOf(node, new Set()).replace(/\\s+/g, ' ').trim()
      return ${substring ? 'label.toLowerCase().includes(wanted.toLowerCase())' : 'label === wanted'}
    }))
    if (found.reason) return found
    const element = found.element`
  }
  const wanted = JSON.stringify(target.href.toLowerCase())
  return `${FIND}
    const found = only(matches((node) => node.tagName === 'A' && String(node.href || '').toLowerCase().includes(${wanted})))
    if (found.reason) return found
    const element = found.element`
}

/** Evaluates to the live node behind a target, which is what the DOM domain wants. */
export function nodeExpression(target: Target): string {
  return `(() => {
    const outcome = (() => {
      ${locate(target)}
      return { element: element }
    })()
    // A failed lookup must not hand an object to the DOM domain as if it were a node.
    if (outcome.reason) throw new Error('chrome-use: ' + outcome.reason)
    return outcome.element
  })()`
}

/**
 * Resolves a target into a clickable point. An element that is already fully on
 * screen is left where it is, so acting on the page does not move it under the
 * user; anything else is centered before the point is taken.
 */
export function resolveExpression(target: Target): string {
  return `(async () => {
    ${locate(target)}
    if (element.matches(':disabled') || element.closest('[aria-disabled="true"],[inert]')) return { reason: 'disabled' }
    ${OFFSET}
    ${POINT}
    ${CLICKABLE}
    ${FRAME}
    ${ONSCREEN}
    if (!clickable(element)) return { reason: 'hidden' }
    const rect = element.getBoundingClientRect()
    if (rect.width <= 0 || rect.height <= 0) return { reason: 'hidden' }
    // 'instant' keeps a page that scrolls smoothly from moving the point after
    // this expression returns, before the event is dispatched.
    const center = () => element.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' })
    const hit = () => {
      const point = pointOf(element)
      if (!point) return null
      const { probe, doc } = frameOf(element)
      const top = doc.elementFromPoint(point.x, point.y)
      return top && (probe === top || probe.contains(top)) ? point : null
    }
    if (!onScreen(element)) center()
    let point = hit()
    // A banner, a dialog, or a page that is still settling can cover an element
    // that is already on screen. Centering once moves it out from under a fixed
    // header; the frames let a transient overlay finish animating.
    if (!point) {
      center()
      for (let attempt = 0; attempt < 3 && !point; attempt++) {
        await new Promise((resolve) => requestAnimationFrame(resolve))
        point = hit()
      }
    }
    if (!point) return { reason: pointOf(element) ? 'covered' : 'outside' }
    return point
  })()`
}

/** Whether the pointer currently rests on the target, for a hover that reports itself. */
export function hoverStateExpression(target: Target): string {
  return `(() => {
    const found = (() => {
      ${locate(target)}
      return { element: element }
    })()
    if (found.reason) return found
    return { hovered: found.element.matches(':hover') }
  })()`
}

/**
 * Rejects a field that would swallow the text: disabled, read only, not a text
 * control, a segmented date input, or a value longer than the field allows.
 * This cannot promise a controlled component keeps what it was given; the value
 * is read back after typing for that.
 */
export function textCheckExpression(target: Target, text: string): string {
  return `(() => {
    ${locate(target)}
    if (element.matches(':disabled') || element.closest('[aria-disabled="true"],[inert]')) return { reason: 'disabled' }
    if (element.readOnly || element.getAttribute('aria-readonly') === 'true') return { reason: 'readonly' }
    const field = element.tagName === 'INPUT' || element.tagName === 'TEXTAREA'
    if (!field && !element.isContentEditable) return { reason: 'not-text' }
    if (element.tagName === 'INPUT') {
      const type = String(element.type || 'text').toLowerCase()
      if (['button', 'checkbox', 'color', 'file', 'hidden', 'image', 'radio', 'range', 'reset', 'submit'].includes(type)) return { reason: 'not-text' }
      // insertText cannot fill the segmented date and time controls.
      if (['date', 'datetime-local', 'month', 'time', 'week'].includes(type)) return { reason: 'structured' }
      const max = element.maxLength
      if (max >= 0 && ${JSON.stringify(text)}.length > max) return { reason: 'too-long', max: max }
    }
    return { ok: true }
  })()`
}

/** Reads the live value of a field, so a value the page reverted shows up. */
export function readValueExpression(target: Target): string {
  return `(() => {
    ${locate(target)}
    const field = element.tagName === 'INPUT' || element.tagName === 'TEXTAREA' || element.tagName === 'SELECT'
    const value = field ? String(element.value ?? '') : String(element.innerText ?? '')
    return { value: value, secret: element.type === 'password' }
  })()`
}

/** Lists the files a file input holds, so an attach that did not land shows up. */
export function filesExpression(target: Target): string {
  return `(() => {
    ${locate(target)}
    if (element.tagName !== 'INPUT' || element.type !== 'file') return { reason: 'not-file' }
    return { names: Array.from(element.files || [], (file) => file.name) }
  })()`
}

/**
 * Describes what a viewport point lands on, so a coordinate click can be read
 * before or after the press. Walks up to the nearest named ancestor: a label
 * inside a button describes the button better than the span does.
 */
export function hitExpression(x: number, y: number): string {
  return `(() => {
    let element = document.elementFromPoint(${x}, ${y})
    if (!element) return null
    const nameOf = (node) => (node.getAttribute('aria-label') || node.innerText || String(node.value == null ? '' : node.value) || node.getAttribute('title') || '').replace(/\\s+/g, ' ').trim()
    let label = ''
    for (let node = element; node && node !== document.body; node = node.parentElement) {
      label = nameOf(node).slice(0, 80)
      if (label) {
        element = node
        break
      }
    }
    const tag = element.tagName.toLowerCase()
    if (tag === 'html' || tag === 'body') return null
    const role = element.getAttribute('role') || tag
    return role + (label ? ' ' + JSON.stringify(label) : '')
  })()`
}

/**
 * Picks a native select option through the DOM, since a click only opens a popup
 * the browser draws outside the page. A value that is not there reports the
 * options that are, which is what makes a near miss fixable in one retry.
 */
export function selectExpression(target: Target, value: string): string {
  const wanted = JSON.stringify(value)
  return `(() => {
    ${locate(target)}
    if (element.tagName !== 'SELECT') return { reason: 'not-select' }
    const fold = (text) => text.replace(/\\s+/g, ' ').trim().toLowerCase()
    const options = [...element.options].filter((option) => !option.disabled)
    const sameOption = (option) => fold(option.value) === fold(${wanted}) || fold(option.label) === fold(${wanted})
    const starts = options.filter((option) => fold(option.label).startsWith(fold(${wanted})))
    const option = options.find(sameOption) || (starts.length === 1 ? starts[0] : undefined)
    if (!option) {
      return {
        reason: starts.length > 1 ? 'ambiguous-option' : 'no-option',
        options: (starts.length > 1 ? starts : options).slice(0, 40).map((option) => option.label),
      }
    }
    element.value = option.value
    element.dispatchEvent(new Event('input', { bubbles: true }))
    element.dispatchEvent(new Event('change', { bubbles: true }))
    return { ok: true, value: option.value, label: option.label }
  })()`
}
