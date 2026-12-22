// Spotlight-style launcher — opens on Cmd/Ctrl+Space, searches commands + vfs files.
// Re-read and re-executed on every boot via initd.run / /.initd.run.
const React = platform.getService('React')
const { createRoot } = platform.getService('ReactDOM')
const fs = platform.host.getFS()

// Installed apps: the /opt/apps folders as listed by pkg-manager/loader.js
// (`pkg.installed-apps`); the installed.json snapshot is only a fallback.
const readInstalledApps = () => {
  try { const list = platform.host.callCommand('pkg.installed-apps'); if (Array.isArray(list)) return list } catch (_) {}
  try { return JSON.parse(fs.readFileSync('/etc/pkg/installed.json', 'utf8') || '[]') } catch (_) { return [] }
}

// The registered commands. commands$ is an Observable (no getValue): it hands over the current
// list on subscribe.
const currentCommands = () => {
  let list = []
  try { platform.host.commands$.subscribe(v => { list = v || [] }).unsubscribe() } catch (_) {}
  return list
}

// Starts an app the way the dock does (runDockItem, src/core/layout/index.tsx): a command marked
// `callable` starts itself (an overlay such as App Drawer, or an app that opens its own window);
// any other app opens in a window. Calling a window app without one does nothing (YouTube Player,
// Notepad, …). An app still loading after boot is waited for.
const launchCommand = async (name) => {
  let cmd = platform.host.getCommand(name)
  if (!cmd) {
    try { await platform.host.callCommand('pkg.apps-ready') } catch (_) {}
    cmd = platform.host.getCommand(name)
  }
  if (!cmd) throw new Error(`${name} is not available`)
  if (cmd.meta?.callable === true) return platform.host.callCommand(cmd.name)
  return platform.host.openWindow(cmd.name)
}

const HOME = '/home/user1'
const SEARCH_DIRS = [HOME, '/bin', '/usr/bin', '/etc/settings']

const collectFiles = (dir, depth = 0) => {
  if (depth > 3) return []
  const results = []
  try {
    for (const name of fs.readdirSync(dir)) {
      const path = `${dir}/${name}`
      try {
        const stat = fs.statSync(path)
        if (stat.isDirectory()) results.push(...collectFiles(path, depth + 1))
        else results.push({ label: name, subtitle: path, type: 'file', path })
      } catch (_) {}
    }
  } catch (_) {}
  return results
}

const buildIndex = () => {
  const items = []
  const seen = new Set()
  // Apps registered as commands: those with a title and an icon, as in App Drawer. Commands
  // without them are plumbing that needs arguments (set-layout, systemd.stop, …).
  // Dedup by name (the first is the active registration). A callable:false app (Files) is still
  // listed below as an installed app.
  try {
    const active = new Set()
    for (const cmd of currentCommands()) {
      if (active.has(cmd.name)) continue
      active.add(cmd.name)
      if (cmd.meta?.callable === false || !cmd.meta?.title || !cmd.meta?.icon) continue
      seen.add(cmd.name)
      items.push({ label: String(cmd.meta.title), subtitle: `command: ${cmd.name}`, type: 'command', name: cmd.name, icon: cmd.meta.icon })
    }
  } catch (_) {}
  // Installed apps (covers HTML apps whose commands aren't registered at boot)
  try {
    const installed = readInstalledApps()
    for (const pkg of installed) {
      if (pkg.commandName && seen.has(pkg.commandName)) continue
      if (seen.has(pkg.id)) continue
      seen.add(pkg.commandName || pkg.id)
      items.push({
        label: pkg.name || pkg.id,
        subtitle: `app: ${pkg.id}`,
        type: 'installed-app',
        pkg,
        icon: pkg.icon,
      })
    }
  } catch (_) {}
  // Not-installed registry apps (fetched async, cached)
  if (_registryCache) {
    const installedIds = new Set(items.filter(i => i.type === 'command' || i.type === 'installed-app').map(i => i.type === 'installed-app' ? i.pkg?.id : null).filter(Boolean))
    try {
      const pkgInstalled = readInstalledApps()
      pkgInstalled.forEach(p => installedIds.add(p.id))
    } catch (_) {}
    for (const app of _registryCache) {
      if (installedIds.has(app.id)) continue
      if (seen.has(app.id)) continue
      seen.add(app.id)
      items.push({
        label: app.name || app.id,
        subtitle: `Not installed · ${app.category || 'App'}`,
        type: 'not-installed',
        app,
        icon: app.icon,
      })
    }
  }
  // VFS files
  for (const dir of SEARCH_DIRS) items.push(...collectFiles(dir))
  return items
}

let _registryCache = null
const fetchRegistryForSpotlight = async () => {
  try {
    const origin = platform.window.top?.location?.origin || ''
    const resp = await fetch(origin + '/registry.json')
    if (resp.ok) {
      const data = await resp.json()
      _registryCache = data.apps || []
    }
  } catch (_) {}
}
// Fetched the first time Spotlight opens (not at every boot): it only adds
// "install" suggestions for apps from the registry.
let _registryRequested = false

let overlayRoot = null
let overlayContainer = null

const Spotlight = ({ onClose }) => {
  const [query, setQuery] = React.useState('')
  const [results, setResults] = React.useState([])
  const [selected, setSelected] = React.useState(0)
  const inputRef = React.useRef(null)
  const indexRef = React.useRef(null)
  // Hover selects a row only once the pointer really moves: rows appearing under a resting
  // pointer would otherwise take the selection, and Enter would open that row, not the top match.
  const pointerRef = React.useRef(null)
  const hover = (i) => (e) => {
    const at = `${e.screenX},${e.screenY}`
    if (pointerRef.current === null) { pointerRef.current = at; return }
    if (pointerRef.current === at) return
    pointerRef.current = at
    setSelected(i)
  }

  React.useEffect(() => { inputRef.current?.focus() }, [])

  const getIndex = () => {
    if (!indexRef.current) indexRef.current = buildIndex()
    return indexRef.current
  }

  React.useEffect(() => {
    if (!query.trim()) { setResults([]); return }
    const q = query.toLowerCase()
    const matches = getIndex().filter(item => item.label.toLowerCase().includes(q) || item.subtitle.toLowerCase().includes(q)).slice(0, 10)
    setResults(matches)
    setSelected(0)
  }, [query])

  const run = (item) => {
    onClose()
    const failed = (err) => {
      console.error('spotlight: could not open', item.label, err)
      try { platform.host.callCommand('notify', { title: `Couldn't open ${item.label}`, body: String(err?.message || err), duration: 4000 }) } catch (_) {}
    }
    setTimeout(async () => {
      try {
        if (item.type === 'command') {
          await launchCommand(item.name)
        } else if (item.type === 'installed-app') {
          const pkg = item.pkg
          // installed.json is writable by any app: only open a main file inside the
          // app's own /opt/apps/<id> folder (audit BOOT-10).
          const openMain = () => {
            const { isValidAppId, isInside, normalizePath } = platform.host.pathPolicy
            if (!isValidAppId(pkg.id) || typeof pkg.mainFile !== 'string') throw new Error('no main file')
            const mainFile = normalizePath(pkg.mainFile)
            if (mainFile === `/opt/apps/${pkg.id}` || !isInside(`/opt/apps/${pkg.id}`, mainFile)) throw new Error('no main file')
            return platform.host.exec(platform, mainFile)
          }
          if (pkg.commandName) {
            try { await launchCommand(pkg.commandName) } catch (_) { await openMain() }
          } else {
            await openMain()
          }
        } else if (item.type === 'not-installed') {
          // The registry's app name is a value (the App Manager's search), never DSL source (audit APP-1)
          await platform.host.openWindow('ui.pkg-manager', item.app.name)
        } else {
          await platform.host.exec(platform, item.path)
        }
      } catch (err) { failed(err) }
    }, 80)
  }

  const onKeyDown = (e) => {
    if (e.key === 'Escape') { e.preventDefault(); onClose() }
    else if (e.key === 'ArrowDown') { e.preventDefault(); setSelected(s => Math.min(s + 1, results.length - 1)) }
    else if (e.key === 'ArrowUp') { e.preventDefault(); setSelected(s => Math.max(s - 1, 0)) }
    else if (e.key === 'Enter' && results[selected]) { e.preventDefault(); run(results[selected]) }
  }

  // Spatial glass look: --vs-* tokens from the desktop document (src/shared/glass.ts),
  // light or dark with data-appearance on its root.
  const overlayStyle = {
    position: 'fixed', inset: 0, zIndex: 999998,
    background: 'rgba(0,0,0,0.16)',
    display: 'flex', alignItems: 'flex-start', justifyContent: 'center',
    paddingTop: '18vh',
  }
  const boxStyle = {
    background: 'var(--vs-menu-bg, rgba(255,255,255,0.92))',
    backdropFilter: 'blur(40px) saturate(170%)', WebkitBackdropFilter: 'blur(40px) saturate(170%)',
    borderRadius: 26,
    boxShadow: 'var(--vs-surface-shadow, 0 12px 48px rgba(0,0,0,0.35)), inset 0 0 0 1px var(--vs-stroke, rgba(0,0,0,0.08))',
    width: 560, maxWidth: '90vw', overflow: 'hidden',
    color: 'var(--vs-text, #111)',
    fontFamily: 'var(--vs-font, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif)',
  }
  const inputStyle = {
    width: '100%', border: 'none', outline: 'none', background: 'transparent',
    padding: '20px 22px', fontSize: 21, color: 'var(--vs-text, #111)', fontFamily: 'inherit',
  }
  const itemStyle = (active) => ({
    margin: '0 6px', padding: '9px 14px', borderRadius: 14, cursor: 'pointer', display: 'flex', flexDirection: 'column',
    background: active ? 'var(--vs-fill-3, #0a84ff)' : 'transparent', color: 'var(--vs-text, #222)',
    boxShadow: active ? 'inset 0 0 0 1px var(--vs-stroke, transparent)' : 'none',
  })

  return (
    <div style={overlayStyle} onClick={onClose}>
      <div style={boxStyle} onClick={e => e.stopPropagation()}>
        <input
          ref={inputRef}
          className="wos-spotlight-input"
          style={inputStyle}
          placeholder="Search commands, files…"
          value={query}
          onChange={e => setQuery(e.target.value)}
          onKeyDown={onKeyDown}
        />
        {results.length > 0 && (
          <div style={{ borderTop: '1px solid var(--vs-separator, rgba(0,0,0,0.1))', maxHeight: 360, overflow: 'auto', padding: '6px 0' }}>
            {results.map((item, i) => (
              <div key={i} style={itemStyle(i === selected)} onMouseMove={hover(i)} onClick={() => run(item)}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                  {item.icon && <span className="material-symbols-outlined" style={{ fontSize: 19, color: 'var(--vs-text-2)', fontVariationSettings: "'FILL' 0, 'wght' 300" }}>{item.icon}</span>}
                  <span style={{ fontSize: 14, fontWeight: 500 }}>{item.label}</span>
                  {item.type === 'not-installed' && (
                    <span style={{ fontSize: 10, padding: '2px 8px', borderRadius: 999, background: 'var(--vs-fill-2, rgba(10,132,255,0.12))', color: 'var(--vs-text-2, #0a84ff)', fontWeight: 700 }}>
                      INSTALL
                    </span>
                  )}
                </div>
                <span style={{ fontSize: 11, color: 'var(--vs-text-3, #666)', marginTop: 1, marginLeft: item.icon ? 27 : 0 }}>{item.subtitle}</span>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  )
}

const openSpotlight = () => {
  if (!_registryRequested) { _registryRequested = true; fetchRegistryForSpotlight() }
  if (overlayContainer) return
  const topDocument = platform.window.top.document
  if (!topDocument.getElementById('wos-spotlight-css')) {
    const css = topDocument.createElement('style')
    css.id = 'wos-spotlight-css'
    css.textContent = '.wos-spotlight-input::placeholder{color:var(--vs-text-3,#888)}'
    topDocument.head.appendChild(css)
  }
  overlayContainer = topDocument.createElement('div')
  Object.assign(overlayContainer.style, { position: 'fixed', inset: '0', zIndex: '999997', pointerEvents: 'none' })
  overlayContainer.style.pointerEvents = 'auto'
  topDocument.body.appendChild(overlayContainer)
  overlayRoot = createRoot(overlayContainer)
  const close = () => {
    overlayRoot.unmount()
    overlayContainer.remove()
    overlayContainer = null
    overlayRoot = null
  }
  overlayRoot.render(React.createElement(Spotlight, { onClose: close }))
}

// callable: an overlay, started by calling it (never wrapped in a window by a launcher).
platform.host.registerCommand('spotlight', openSpotlight, { icon: 'search', title: 'Spotlight', callable: true })
