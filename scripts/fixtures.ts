// The pages the smoke run drives. One local server answers all of them, so a
// case can be rerun on its own and start from a document it knows.

export const mainPage = `<!doctype html><html><head><title>fixture</title></head><body style="font:16px sans-serif">
<h1>Hotel search</h1>
<form onsubmit="event.preventDefault(); document.getElementById('out').textContent='enter:'+document.getElementById('where').value">
<label for="where">Where to?</label>
<input id="where" placeholder="City">
</form>
<label for="stay">Stay category</label>
<select id="stay"><option value="">Any</option><option value="design">Design</option><option value="budget">Budget</option></select>
<label><input type="checkbox" id="free"> Free cancellation</label>
<button id="go" onclick="document.getElementById('out').textContent='searched:'+document.getElementById('where').value+':'+document.getElementById('stay').value">Search</button>
<button id="pop" onclick="alert('hi there')">Popup</button>
<a id="blank" href="/detail" target="_blank">Open detail</a>
<input type="file" id="attach" aria-label="Attachment">
<deep-card></deep-card>
<iframe id="frame" src="/inner" width="320" height="120"></iframe>
<iframe id="other" src="http://localhost:PORT/inner" width="320" height="120"></iframe>
<p id="deep-out"></p>
<script>
  customElements.define('deep-card', class extends HTMLElement {
    constructor() {
      super()
      this.attachShadow({ mode: 'open' }).innerHTML = '<button id="shadow" onclick="this.getRootNode().host.dataset.clicked = 1">Shadow button</button><input aria-label="Shadow field">'
    }
  })
</script>
<p id="out"></p>
</body></html>`

export const innerPage = `<!doctype html><title>inner</title>
<button onclick="parent.document.getElementById('deep-out').textContent='inner'">Inner button</button>`

export const detailPage = '<!doctype html><title>detail</title><h1>Detail page</h1>'

// Scroll position, occlusion, hover menus, and fields that refuse what they are given.
export const edgePage = `<!doctype html><html><head><title>edge</title><style>
  body { margin: 0; font: 16px sans-serif; height: 3000px }
  #visible { margin-top: 100px }
  #covered { position: absolute; left: 0; width: 200px; height: 30px }
  #hover { display: inline-block; margin-top: 40px }
  #menu { display: none }
  #hoverwrap:hover #menu { display: block }
  .card { cursor: pointer; width: 240px; padding: 6px; border: 1px solid #ccc; margin: 6px }
  footer { position: fixed; bottom: 0; left: 0; right: 0; height: 140px; background: #fff; border-top: 1px solid #ccc }
</style></head><body>
<button id="visible">Visible button</button>
<button id="covered">Covered button</button>
<span id="hoverwrap"><span id="hover">Hover me</span>
<div id="menu" role="menu"><button role="menuitem" onclick="window.menu = 1">Menu item</button></div></span>
<div class="card" id="card" onclick="window.cardClicks = (window.cardClicks || 0) + 1">Design hotel with free cancellation</div>
<div class="card" id="wrapper"><span>Wrapper card</span><button onclick="window.innerClicks = 1">Inner action</button></div>
<button id="save" aria-label="Save order" onclick="window.saved = (window.saved || 0) + 1">Save order</button>
<a id="order" href="/detail">Order detail</a>
<button id="dup1" aria-label="Duplicate action">Duplicate action</button>
<button id="dup2" aria-label="Duplicate action">Duplicate action</button>
<button id="ask" onclick="window.answer = confirm('Discard draft?')">Ask before leaving</button>
<canvas id="board" width="160" height="60" style="display:block;margin:8px 0;border:1px solid #333" onclick="window.boardClicks = (window.boardClicks || 0) + 1"></canvas>
<form onsubmit="event.preventDefault()">
<label for="revert">Revert field</label><input id="revert">
<label for="scratch">Scratch field</label><input id="scratch">
<input type="file" id="guard" aria-label="Guarded upload" onchange="this.value = ''">
<label for="ro">Read only field</label><input id="ro" readonly value="fixed">
<label for="short">Short field</label><input id="short" maxlength="3">
<label for="pick">Pick</label><select id="pick"><option value="a">A</option><option value="b">B</option></select>
</form>
<footer onclick="window.wrongClicks = (window.wrongClicks || 0) + 1">sticky footer</footer>
<input type="file" id="hidden-upload" style="display:none" aria-label="Hidden attachment">
<button id="noop">Does nothing</button>
<button id="loading">Loads over the network</button>
<p id="fetched"></p>
<script>
  window.clicks = 0
  document.getElementById('visible').onclick = () => window.clicks++
  const covered = document.getElementById('covered')
  covered.style.top = (innerHeight - 30) + 'px'
  covered.onclick = () => window.clicks++
  const revert = document.getElementById('revert')
  revert.addEventListener('input', () => { revert.value = 'managed' })
  const pick = document.getElementById('pick')
  pick.addEventListener('change', () => { pick.value = 'a' })
  // The response arrives 400ms after the click and changes no DOM until then:
  // only the in-flight request says the click is still doing something.
  document.getElementById('loading').onclick = async () => {
    const body = await (await fetch('/slow')).text()
    document.getElementById('fetched').textContent = body
  }
</script>
</body></html>`

/** Milliseconds the slow endpoint waits before it answers. */
export const SLOW_DELAY = 400

/** The body the fixture server answers with, or undefined for an unknown path. */
export function fixtureBody(pathname: string): string | undefined {
  if (pathname === '/detail') return detailPage
  if (pathname === '/inner') return innerPage
  if (pathname === '/edge') return edgePage
  if (pathname === '/slow') return 'slow result'
  if (pathname === '/') return mainPage
}
