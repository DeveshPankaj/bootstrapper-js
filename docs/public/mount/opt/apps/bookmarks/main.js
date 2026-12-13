// Bookmarks: saved web links and vfs files or folders, sorted into groups.
// Registered as command('ui.bookmarks').
//
// Store: /home/user1/bookmarks.json
//   { "version": 2, "layout": "list" | "grid",
//     "groups":    [{ "id", "name", "collapsed" }],
//     "bookmarks": [{ "id", "title", "url" | "path", "group": <group id> | null,
//                     "openIn": "window" | "tab" | "app", "app"?: <command name>, "addedAt" }] }
// A bookmark has a web address (`url`) or a vfs path (`path`). The first version stored a
// bare array of { id, title, url }; it is read as version 2 with no groups and saved in the
// new shape on the next change.
//
// Opening:
//   - a link opens in a Browser window (ui.iframe: sandboxed, no referrer), in a new tab with
//     noopener,noreferrer (the site gets no window.opener to post IPC messages to, audit
//     APP-9), or in an app whose urlPatterns match it (decisions.md D18), the link passed as
//     a value;
//   - a file or folder opens with its viewer (host.getViewerCommand: folders in Files, scripts
//     in the editor) or another app that declared its extension. A bookmark never runs a
//     file (D10).
// Other apps can write the store, so everything read from it is checked: only http(s) links
// are ever opened (never a stored javascript: or data: URL), paths are normalized, and a
// stored app is used only while it still handles that link or file type.
const React = platform.getService('React')
const ReactDOM = platform.getService('ReactDOM')
const { useState, useEffect, useLayoutEffect, useMemo, useRef } = React

const BOOKMARKS_FILE = '/home/user1/bookmarks.json'
const HOME = '/home/user1'
const fs = platform.host.getFS()
const MAX_TITLE = 300
const MAX_URL = 4096
const MAX_NAME = 80
const NEW_GROUP = '__new'
const BOOKMARK_MIME = 'application/x-wos-bookmark'
const GROUP_MIME = 'application/x-wos-bookmark-group'
// What Files puts on a drag (both explorer copies).
const VFS_PATH_MIME = 'application/x-vfs-path'
const VFS_PATHS_MIME = 'application/x-vfs-paths'
const IS_MAC = /Mac|iPhone|iPad/.test(String(window.top?.navigator?.platform || ''))
const MOD = IS_MAC ? '⌘' : 'Ctrl'

const uid = (prefix) => `${prefix}${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`

// ── Addresses ────────────────────────────────────────────────────────────────

// A web address as typed: "example.com" becomes https://example.com/. Only http(s).
const normalizeUrl = (raw) => {
  const text = String(raw || '').trim()
  if (!text) return null
  const withScheme = /^[a-z][a-z0-9+.-]*:(?!\d)/i.test(text) ? text : `https://${text}`
  let url
  try { url = new URL(withScheme) } catch (_) { return null }
  if ((url.protocol !== 'https:' && url.protocol !== 'http:') || !url.hostname) return null
  return url.href.length <= MAX_URL ? url.href : null
}

// A stored link, only if it can be opened.
const safeHref = (raw) => {
  try {
    const url = new URL(String(raw))
    return url.protocol === 'https:' || url.protocol === 'http:' ? url.href : null
  } catch (_) { return null }
}

const hostOf = (href) => {
  try { return new URL(href).hostname.replace(/^www\./, '') } catch (_) { return '' }
}

const normalizePath = (raw) => {
  try {
    const path = platform.host.pathPolicy.normalizePath(String(raw))
    return path.length <= MAX_URL ? path : null
  } catch (_) { return null }
}
const baseName = (path) => (path === '/' ? '/' : path.slice(path.lastIndexOf('/') + 1))
const parentOf = (path) => { const i = path.lastIndexOf('/'); return i <= 0 ? '/' : path.slice(0, i) }
const tildify = (path) => (path === HOME ? '~' : path.startsWith(`${HOME}/`) ? `~${path.slice(HOME.length)}` : path)
const extOf = (path) => { const name = baseName(path); const dot = name.lastIndexOf('.'); return dot > 0 ? name.slice(dot + 1).toLowerCase() : '' }

// What the user typed: a vfs path (/… or ~/…) or a web address. { path } | { url } | null
const parseAddress = (raw) => {
  const text = String(raw || '').trim()
  if (!text) return null
  if (text === '~' || text.startsWith('~/') || (text.startsWith('/') && !text.startsWith('//'))) {
    const path = normalizePath(text === '~' ? HOME : text.startsWith('~/') ? `${HOME}/${text.slice(2)}` : text)
    return path ? { path } : null
  }
  const url = normalizeUrl(text)
  return url ? { url } : null
}

const FILE_KINDS = [
  [['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'avif', 'svg', 'ico'], 'image', 200],
  [['md', 'txt', 'log', 'rtf'], 'description', 215],
  [['js', 'ts', 'tsx', 'jsx', 'mjs', 'cjs', 'json', 'css', 'py', 'sh'], 'code', 265],
  [['html', 'htm'], 'html', 18],
  [['mp3', 'wav', 'ogg', 'flac', 'm4a', 'aac'], 'music_note', 330],
  [['mp4', 'webm', 'mov', 'mkv'], 'movie', 290],
  [['csv', 'tsv'], 'table', 145],
  [['db', 'sqlite', 'sqlite3'], 'database', 180],
  [['pdf'], 'picture_as_pdf', 2],
  [['zip', 'tar', 'gz', 'tgz'], 'folder_zip', 38],
  [['run'], 'terminal', 120],
]
const fileKind = (path, isDir) => {
  if (isDir) return { icon: 'folder', hue: 210 }
  const kind = FILE_KINDS.find(([exts]) => exts.includes(extOf(path)))
  return kind ? { icon: kind[1], hue: kind[2] } : { icon: 'draft', hue: 228 }
}

// ── Store ────────────────────────────────────────────────────────────────────

const idOf = (v) => (typeof v === 'string' || typeof v === 'number') && String(v) ? String(v).slice(0, 64) : ''
const COMMAND_RE = /^[\w.:-]{1,64}$/

const cleanStore = (raw) => {
  const groups = []
  const groupIds = new Set()
  for (const g of Array.isArray(raw?.groups) ? raw.groups : []) {
    const id = idOf(g?.id)
    const name = typeof g?.name === 'string' ? g.name.trim().slice(0, MAX_NAME) : ''
    if (!id || !name || groupIds.has(id)) continue
    groupIds.add(id)
    groups.push({ id, name, collapsed: g.collapsed === true })
  }
  const bookmarks = []
  const ids = new Set()
  for (const b of Array.isArray(raw) ? raw : Array.isArray(raw?.bookmarks) ? raw.bookmarks : []) {
    if (!b) continue
    const path = typeof b.path === 'string' && b.path.trim() ? normalizePath(b.path.trim()) : null
    const url = !path && typeof b.url === 'string' && b.url.trim() ? b.url.trim().slice(0, MAX_URL) : null
    if (!path && !url) continue
    let id = idOf(b.id)
    if (!id || ids.has(id)) id = uid('b')
    ids.add(id)
    const title = (typeof b.title === 'string' && b.title.trim() ? b.title.trim() : path ? baseName(path) : hostOf(url) || url).slice(0, MAX_TITLE)
    const group = b.group != null && groupIds.has(String(b.group)) ? String(b.group) : null
    const addedAt = Number.isFinite(b.addedAt) ? b.addedAt : Number.isFinite(Number(b.id)) ? Number(b.id) : 0
    const app = typeof b.app === 'string' && COMMAND_RE.test(b.app) ? b.app : null
    const openIn = b.openIn === 'tab' && url ? 'tab' : b.openIn === 'app' && app ? 'app' : 'window'
    bookmarks.push({ id, title, ...(path ? { path } : { url }), group, openIn, ...(openIn === 'app' ? { app } : {}), addedAt })
  }
  return { version: 2, layout: raw?.layout === 'grid' ? 'grid' : 'list', groups, bookmarks }
}

const readText = () => {
  try { return fs.readFileSync(BOOKMARKS_FILE, 'utf8') } catch (_) { return null }
}
const parseStore = (text) => {
  try { return cleanStore(JSON.parse(text)) } catch (_) { return cleanStore(null) }
}

// ── Targets and ways to open them ────────────────────────────────────────────

// What a bookmark (or a typed address) points at, read fresh on each render: files move,
// apps get installed and removed.
const targetOf = (b) => {
  if (b.path) {
    const path = normalizePath(b.path)
    let exists = false, isDir = false
    try { const st = fs.statSync(path); exists = true; isDir = st.isDirectory() } catch (_) {}
    return { kind: 'file', path, exists, isDir, ok: !!path && exists }
  }
  const href = safeHref(b.url)
  return { kind: 'link', href, ok: !!href }
}

// Apps whose urlPatterns match the link (decisions.md D18).
const linkHandlers = (href) => {
  try { return (href && platform.host.getLinkHandlers?.(href)) || [] } catch (_) { return [] }
}
// Apps that declared the file's extension (meta.fileExtensions), as in Files' "Open with".
const fileApps = (path) => {
  try { return platform.host.getCommandsForExtension(extOf(path)) || [] } catch (_) { return [] }
}
const commandInfo = (name) => {
  const meta = platform.host.getCommand(name)?.meta || {}
  return {
    title: typeof meta.title === 'string' && meta.title.trim() ? meta.title.trim().slice(0, 60) : name,
    icon: typeof meta.icon === 'string' && /^[a-z0-9_]{1,40}$/.test(meta.icon) ? meta.icon : 'apps',
  }
}

// The ways to open a target. Keys: 'window' (a Browser window; for a file, its viewer),
// 'tab' (links only) and 'app:<command>'.
const openChoices = (t) => {
  if (t.kind === 'link') {
    if (!t.href) return []
    return [
      { key: 'window', icon: 'web_asset', label: 'A window', menu: 'Open in a Window' },
      { key: 'tab', icon: 'open_in_new', label: 'A new tab', menu: 'Open in a New Tab' },
      ...linkHandlers(t.href).map((h) => ({ key: `app:${h.name}`, icon: h.icon, label: h.title, menu: `Open in ${h.title}`, app: true })),
    ]
  }
  if (!t.ok) return []
  if (t.isDir) return [{ key: 'window', icon: 'folder_open', label: 'Files', menu: 'Open in Files' }]
  const viewer = platform.host.getViewerCommand(t.path)
  const v = commandInfo(viewer)
  return [
    { key: 'window', icon: v.icon, label: v.title, menu: `Open in ${v.title}` },
    ...fileApps(t.path).filter((c) => c.name !== viewer).map((c) => ({
      key: `app:${c.name}`, icon: /^[a-z0-9_]{1,40}$/.test(String(c.icon)) ? c.icon : 'apps', label: c.title, menu: `Open with ${c.title}`, app: true, wildcard: c.wildcard,
    })),
  ]
}
const choiceOf = (b) => (b.openIn === 'app' && b.app ? `app:${b.app}` : b.openIn || 'window')
// A new bookmark for a link exactly one app handles opens in that app.
const defaultChoice = (address) => {
  if (!address?.url) return 'window'
  const apps = linkHandlers(address.url)
  return apps.length === 1 ? `app:${apps[0].name}` : 'window'
}
// { openIn, app? } for a choice key, if it's one of the target's choices; else the default.
const storedChoice = (target, key) => {
  if (!openChoices(target).some((c) => c.key === key) || key === 'window') return { openIn: 'window' }
  return key.startsWith('app:') ? { openIn: 'app', app: key.slice(4) } : { openIn: key }
}

// ── Opening ──────────────────────────────────────────────────────────────────

const notify = (title, body) => {
  try { platform.host.callCommand('notify', { title, body, duration: 4000 }) } catch (_) {}
}

const openTab = (href) => {
  window.top.open(href, '_blank', 'noopener,noreferrer')
}

const openFile = (t, choice) => {
  if (!t.path) { notify('Bookmark not opened', 'Its path is not valid.'); return }
  if (!t.exists) { notify('Not found', `${tildify(t.path)} was moved or deleted.`); return }
  // The viewer shows the file and never runs it (D10).
  let command = platform.host.getViewerCommand(t.path)
  if (choice.startsWith('app:') && !t.isDir) {
    const name = choice.slice(4)
    if (fileApps(t.path).some((c) => c.name === name)) command = name
  }
  try { platform.host.openWindow(command, t.path) }
  catch (e) { notify('Not opened', String(e?.message || e)) }
}

// how: a choice key ('window' | 'tab' | 'app:<command>'), or undefined for the bookmark's own.
const openBookmark = (b, how) => {
  const t = targetOf(b)
  const choice = how || choiceOf(b)
  if (t.kind === 'file') return openFile(t, choice)
  if (!t.href) {
    notify('Bookmark not opened', `Only http(s) links can be opened: ${String(b.url).slice(0, 80)}`)
    return
  }
  if (choice.startsWith('app:')) {
    // Only while that app still takes this link; otherwise a Browser window.
    const name = choice.slice(4)
    if (linkHandlers(t.href).some((h) => h.name === name)) {
      try { platform.host.openWindow(name, t.href); return } catch (_) {}
    }
  }
  if (choice === 'tab') return openTab(t.href)
  try { platform.host.openWindow('ui.iframe', t.href) }
  catch (_) { openTab(t.href) }
}

const showInFiles = (t) => {
  if (!t.path) return
  try { platform.host.openWindow('explorer', parentOf(t.path)) } catch (_) {}
}

// ── Small components ─────────────────────────────────────────────────────────

const Icon = ({ name, className = '' }) => (
  <span className={`material-symbols-outlined ${className}`} aria-hidden="true">{name}</span>
)

// The site's icon once it loads; until then (or if it never does) a coloured letter tile.
const Favicon = ({ href, title }) => {
  const host = hostOf(href)
  const [state, setState] = useState('loading') // 'loading' | 'loaded' | 'failed'
  useEffect(() => setState('loading'), [host])
  const seed = host || title || '?'
  const hue = [...seed].reduce((h, c) => (h * 31 + c.charCodeAt(0)) % 360, 7)
  return (
    <span className={`bm-fav${state === 'loaded' ? ' has-img' : ''}`} style={{ '--bm-hue': hue }}>
      <span className="bm-letter">{(title || host || '?').trim().charAt(0).toUpperCase() || '?'}</span>
      {host && state !== 'failed' && (
        <img src={`https://www.google.com/s2/favicons?domain=${encodeURIComponent(host)}&sz=64`} alt="" loading="lazy" referrerPolicy="no-referrer"
          onLoad={() => setState('loaded')} onError={() => setState('failed')} />
      )}
    </span>
  )
}

// A link's favicon, or a tile with the file's kind (greyed out while the file is missing).
const Thumb = ({ target, title }) => {
  if (!target) return <span className="bm-fav bm-file" style={{ '--bm-hue': 228 }}><Icon name="bookmark" /></span>
  if (target.kind === 'link') return <Favicon href={target.href} title={title} />
  const kind = fileKind(target.path || '', target.isDir)
  return (
    <span className={`bm-fav bm-file${target.ok ? '' : ' missing'}`} style={{ '--bm-hue': kind.hue }}>
      <Icon name={kind.icon} />
    </span>
  )
}

// A name being typed in place (new group, rename). Enter or leaving the field keeps it,
// Escape drops it.
const InlineName = ({ initial = '', placeholder, onDone }) => {
  const [value, setValue] = useState(initial)
  const ref = useRef(null)
  const finished = useRef(false)
  useEffect(() => { ref.current?.focus(); ref.current?.select() }, [])
  const finish = (keep) => {
    if (finished.current) return
    finished.current = true
    onDone(keep ? value.trim() : null)
  }
  return (
    <input ref={ref} className="bm-nav-input" value={value} maxLength={MAX_NAME} placeholder={placeholder} aria-label={placeholder}
      onChange={(e) => setValue(e.target.value)}
      onClick={(e) => e.stopPropagation()}
      onBlur={() => finish(true)}
      onKeyDown={(e) => {
        e.stopPropagation()
        if (e.key === 'Enter') finish(true)
        else if (e.key === 'Escape') finish(false)
      }} />
  )
}

// Context menu. Items: { icon, label, run, danger, checked } | '-' | { heading }.
const Menu = ({ menu, onClose }) => {
  const ref = useRef(null)
  const [pos, setPos] = useState({ left: menu.x, top: menu.y, visibility: 'hidden' })
  useLayoutEffect(() => {
    const el = ref.current
    const parent = el?.offsetParent
    if (!el || !parent) return
    const W = parent.clientWidth, H = parent.clientHeight, w = el.offsetWidth, h = el.offsetHeight
    let left = menu.x, top = menu.y
    if (left + w > W - 8) left = Math.max(8, left - w)
    if (top + h > H - 8) top = Math.max(8, H - 8 - h)
    setPos({ left, top })
  }, [menu])
  useEffect(() => {
    const el = ref.current
    const doc = el.ownerDocument
    const win = doc.defaultView
    el.querySelector('button')?.focus()
    const onDown = (e) => { if (!el.contains(e.target)) onClose() }
    const onKey = (e) => {
      if (e.key === 'Escape') { e.preventDefault(); onClose() }
      if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return
      e.preventDefault()
      const buttons = [...el.querySelectorAll('button')]
      const at = buttons.indexOf(doc.activeElement)
      const next = e.key === 'ArrowDown' ? (at + 1) % buttons.length : (at - 1 + buttons.length) % buttons.length
      buttons[next]?.focus()
    }
    doc.addEventListener('mousedown', onDown, true)
    doc.addEventListener('keydown', onKey, true)
    win.addEventListener('blur', onClose)
    return () => {
      doc.removeEventListener('mousedown', onDown, true)
      doc.removeEventListener('keydown', onKey, true)
      win.removeEventListener('blur', onClose)
    }
  }, [])
  return (
    <div className="bm-menu" ref={ref} role="menu" style={pos} onContextMenu={(e) => e.preventDefault()}>
      {menu.items.map((it, i) => it === '-' ? <hr key={i} />
        : it.heading ? <div key={i} className="bm-menu-label">{it.heading}</div>
        : (
          <button key={i} type="button" role="menuitem" className={it.danger ? 'danger' : ''} onClick={() => { onClose(); it.run() }}>
            <Icon name={it.icon || 'remove'} className={it.icon ? '' : 'bm-blank'} />
            <span className="bm-menu-text">{it.label}</span>
            {it.checked && <Icon name="check" className="bm-check" />}
          </button>
        ))}
    </div>
  )
}

const MAX_PICKER_ENTRIES = 500

// Browses the vfs for a file or folder to bookmark. A folder opens on click; a file is
// picked on click; "Choose" takes the folder that's open.
const FilePicker = ({ start, onPick, onCancel }) => {
  const [dir, setDir] = useState(start)
  const [, setTick] = useState(0)
  const listRef = useRef(null)
  // Lazy mounts (/mnt/ssh) list folders in the background and announce it.
  useEffect(() => {
    const top = window.top
    const onChanged = (e) => {
      const p = e?.detail?.path
      if (typeof p === 'string' && (p === dir || parentOf(p) === dir)) setTick((n) => n + 1)
    }
    top.addEventListener('vfs:changed', onChanged)
    return () => top.removeEventListener('vfs:changed', onChanged)
  }, [dir])
  useEffect(() => { listRef.current?.scrollTo?.(0, 0) }, [dir])
  let entries = []
  let failed = false
  try {
    entries = fs.readdirSync(dir)
      .filter((name) => !name.startsWith('.'))
      .slice(0, MAX_PICKER_ENTRIES)
      .map((name) => {
        const path = dir === '/' ? `/${name}` : `${dir}/${name}`
        let isDir = false
        try { isDir = fs.statSync(path).isDirectory() } catch (_) {}
        return { name, path, isDir }
      })
      .sort((a, b) => (a.isDir === b.isDir ? a.name.localeCompare(b.name, undefined, { numeric: true }) : a.isDir ? -1 : 1))
  } catch (_) { failed = true }
  return (
    <div className="bm-picker" onKeyDown={(e) => { if (e.key === 'Escape') { e.stopPropagation(); onCancel() } }}>
      <div className="bm-picker-bar">
        <button type="button" className="bm-icon-btn" title="Enclosing folder" aria-label="Enclosing folder" disabled={dir === '/'} onClick={() => setDir(parentOf(dir))}><Icon name="arrow_upward" /></button>
        <button type="button" className="bm-icon-btn" title="Home" aria-label="Home" onClick={() => setDir(HOME)}><Icon name="home" /></button>
        <div className="bm-picker-path" title={dir}>{tildify(dir)}</div>
      </div>
      <div className="bm-picker-list" ref={listRef} role="listbox" aria-label={`Contents of ${tildify(dir)}`}>
        {failed && <div className="bm-picker-empty">This folder can't be read.</div>}
        {!failed && !entries.length && <div className="bm-picker-empty">Empty folder</div>}
        {entries.map((it) => {
          const kind = fileKind(it.path, it.isDir)
          return (
            <button key={it.path} type="button" role="option" aria-selected="false" className="bm-picker-item" data-path={it.path}
              title={it.isDir ? `Open ${it.name}` : `Bookmark ${it.name}`}
              onClick={() => (it.isDir ? setDir(it.path) : onPick(it.path))}>
              <Icon name={kind.icon} className={it.isDir ? 'bm-folder-icon' : ''} />
              <span className="bm-picker-name">{it.name}</span>
              {it.isDir && <Icon name="chevron_right" className="bm-picker-chev" />}
            </button>
          )
        })}
      </div>
      <div className="bm-dialog-actions">
        <button type="button" className="bm-btn" onClick={onCancel}>Back</button>
        <button type="button" className="bm-btn primary" onClick={() => onPick(dir)}>Choose “{baseName(tildify(dir)) || dir}”</button>
      </div>
    </div>
  )
}

const BookmarkDialog = ({ initial, groups, bookmarks, onSave, onCancel }) => {
  const [form, setForm] = useState(initial)
  const [error, setError] = useState('')
  const [picking, setPicking] = useState(null) // the folder the picker starts in
  const addressRef = useRef(null)
  const set = (key) => (e) => { setError(''); setForm((f) => ({ ...f, [key]: e.target.value })) }
  const address = parseAddress(form.address)
  const target = address ? targetOf(address) : null
  const isFile = !!address?.path
  // Apps that only take "any file" stay in the bookmark's menu, not here.
  const choices = target ? openChoices(target).filter((c) => !c.wildcard) : []
  const wanted = form.openInPicked ? form.openIn : defaultChoice(address)
  const choice = choices.some((c) => c.key === wanted) ? wanted : 'window'
  const duplicate = address && bookmarks.find((b) => b.id !== form.id && (isFile ? b.path === address.path : !!b.url && safeHref(b.url) === address.url))
  const duplicateGroup = duplicate && groups.find((g) => g.id === duplicate.group)
  const apps = !isFile && choices.filter((c) => c.app)
  const submit = (e) => {
    e.preventDefault()
    const problem = onSave(form, choice)
    if (problem) setError(problem)
  }
  const startPicking = () => {
    let start = HOME
    if (target?.kind === 'file' && target.path) {
      if (target.ok && target.isDir) start = target.path
      else {
        try { if (fs.statSync(parentOf(target.path)).isDirectory()) start = parentOf(target.path) } catch (_) {}
      }
    }
    setPicking(start)
  }
  const pick = (path) => {
    setPicking(null)
    setError('')
    setForm((f) => ({ ...f, address: tildify(path) }))
    setTimeout(() => addressRef.current?.focus(), 0)
  }
  const heading = picking ? 'Choose a File or Folder' : form.mode === 'edit' ? 'Edit Bookmark' : 'Add Bookmark'
  return (
    <div className="bm-overlay" onMouseDown={(e) => { if (e.target === e.currentTarget) onCancel() }}>
      <form className={`bm-dialog${picking ? ' picking' : ''}`} role="dialog" aria-modal="true" aria-label={heading}
        onSubmit={submit} onKeyDown={(e) => { if (e.key === 'Escape') { e.stopPropagation(); onCancel() } }}>
        <div className="bm-dialog-head">
          {picking ? <span className="bm-fav bm-file" style={{ '--bm-hue': 210 }}><Icon name="folder_open" /></span>
            : <Thumb target={target} title={form.title || (address?.url ? hostOf(address.url) : '')} />}
          <h3>{heading}</h3>
        </div>
        {picking ? <FilePicker start={picking} onPick={pick} onCancel={() => setPicking(null)} /> : (
          <>
            <div className="bm-field">
              <span id="bm-address-label">Address</span>
              <div className="bm-address">
                <input ref={addressRef} name="address" autoFocus value={form.address} onChange={set('address')} aria-labelledby="bm-address-label"
                  placeholder="https://example.com or ~/Documents" spellCheck={false} autoComplete="off" />
                <button type="button" className="bm-btn sm" title="Pick a file or folder" onClick={startPicking}><Icon name="folder_open" />Choose…</button>
              </div>
              <small>A web address, or a file or folder on this computer.</small>
            </div>
            {duplicate && <div className="bm-note">Already saved as “{duplicate.title}”{duplicateGroup ? ` in ${duplicateGroup.name}` : ''}.</div>}
            {isFile && target && !target.exists && <div className="bm-note">Nothing at this path yet.</div>}
            <label className="bm-field">
              <span>Name</span>
              <input name="title" value={form.title} onChange={set('title')} maxLength={MAX_TITLE}
                placeholder={address ? (isFile ? baseName(address.path) : hostOf(address.url)) : 'Optional'} />
            </label>
            <label className="bm-field">
              <span>Group</span>
              <select name="group" value={form.group} onChange={set('group')}>
                <option value="">No group</option>
                {groups.map((g) => <option key={g.id} value={g.id}>{g.name}</option>)}
                <option value={NEW_GROUP}>New group…</option>
              </select>
            </label>
            {form.group === NEW_GROUP && (
              <label className="bm-field">
                <span>New group name</span>
                <input name="newGroup" autoFocus value={form.newGroup} onChange={set('newGroup')} maxLength={MAX_NAME} placeholder="e.g. Work" />
              </label>
            )}
            {choices.length > 1 && (
              <div className="bm-field">
                <span>{isFile ? 'Open with' : 'Open in'}</span>
                <div className="bm-seg wide" role="radiogroup" aria-label={isFile ? 'Open with' : 'Open in'}>
                  {choices.map((c) => (
                    <button key={c.key} type="button" role="radio" aria-checked={choice === c.key} className={choice === c.key ? 'on' : ''}
                      onClick={() => setForm((f) => ({ ...f, openIn: c.key, openInPicked: true }))}>
                      <Icon name={c.icon} /><span className="bm-seg-label">{c.label}</span>
                    </button>
                  ))}
                </div>
                {isFile
                  ? <small>Bookmarks show files; they never run them.</small>
                  : <small>{apps.length ? `${apps.map((a) => a.label).join(', ')} can open this link. ` : ''}Some sites can't be shown inside a window. Open those in a new tab.</small>}
              </div>
            )}
            {choices.length === 1 && <div className="bm-note">Opens in {choices[0].label}.</div>}
            {error && <div className="bm-error" role="alert">{error}</div>}
            <div className="bm-dialog-actions">
              <button type="button" className="bm-btn" onClick={onCancel}>Cancel</button>
              <button type="submit" className="bm-btn primary">{form.mode === 'edit' ? 'Save' : 'Add'}</button>
            </div>
          </>
        )}
      </form>
    </div>
  )
}

// ── App ──────────────────────────────────────────────────────────────────────

const App = () => {
  const initialText = useMemo(readText, [])
  const textRef = useRef(initialText)
  const [data, setData] = useState(() => parseStore(initialText))
  const dataRef = useRef(data)
  const [view, setView] = useState('all') // 'all' | 'none' (ungrouped) | a group id
  const [query, setQuery] = useState('')
  const [dialog, setDialog] = useState(null)
  const [menu, setMenu] = useState(null)
  const [toast, setToast] = useState(null)
  const [renaming, setRenaming] = useState(null)
  const [creating, setCreating] = useState(false)
  const [drag, setDrag] = useState(null) // { kind: 'bookmark' | 'group', id }
  const [dropKey, setDropKey] = useState(null)
  const [ungroupedCollapsed, setUngroupedCollapsed] = useState(false)
  const [, setRefresh] = useState(0)
  const rootRef = useRef(null)
  const searchRef = useRef(null)

  const commit = (next) => {
    const text = JSON.stringify(next, null, 2)
    try { fs.writeFileSync(BOOKMARKS_FILE, text) }
    catch (e) { notify('Bookmarks not saved', String(e?.message || e)); return }
    textRef.current = text
    dataRef.current = next
    setData(next)
  }
  const update = (fn) => commit(fn(dataRef.current))

  // When this window gets focus: another window (or app) may have changed the file, and
  // files may have moved or apps been installed, so re-read and re-render.
  useEffect(() => {
    const win = rootRef.current.ownerDocument.defaultView
    const onFocus = () => {
      setRefresh((n) => n + 1)
      const text = readText()
      if (text === textRef.current) return
      textRef.current = text
      const next = parseStore(text)
      dataRef.current = next
      setData(next)
    }
    win.addEventListener('focus', onFocus)
    return () => win.removeEventListener('focus', onFocus)
  }, [])

  useEffect(() => {
    if (!toast) return
    const t = setTimeout(() => setToast(null), 6000)
    return () => clearTimeout(t)
  }, [toast])

  const groupById = useMemo(() => new Map(data.groups.map((g) => [g.id, g])), [data.groups])
  const currentView = view === 'all' || view === 'none' || groupById.has(view) ? view : 'all'
  const counts = useMemo(() => {
    const c = { all: data.bookmarks.length, none: 0 }
    for (const b of data.bookmarks) {
      if (b.group) c[b.group] = (c[b.group] || 0) + 1
      else c.none++
    }
    return c
  }, [data.bookmarks])

  // ── Actions ──
  // prefill: { url } | { path }, plus an optional title and group.
  const startAdd = (prefill = {}) => {
    const group = prefill.group !== undefined ? prefill.group : groupById.has(currentView) ? currentView : ''
    const address = prefill.path ? tildify(prefill.path) : prefill.url || ''
    setDialog({ mode: 'add', address, title: prefill.title || '', group: group || '', newGroup: '', openIn: 'window', openInPicked: false })
  }
  const startEdit = (b) => setDialog({
    mode: 'edit', id: b.id, address: b.path ? tildify(b.path) : b.url, title: b.title, group: b.group || '', newGroup: '',
    openIn: choiceOf(b), openInPicked: true,
  })

  const saveDialog = (form, choice) => {
    const address = parseAddress(form.address)
    if (!address) return 'Enter a web address, like example.com, or a file path, like ~/Documents.'
    const d = dataRef.current
    let groups = d.groups
    let group = form.group || null
    if (group === NEW_GROUP) {
      const name = String(form.newGroup || '').trim().slice(0, MAX_NAME)
      if (!name) return 'Name the new group.'
      const existing = groups.find((g) => g.name.toLowerCase() === name.toLowerCase())
      if (existing) group = existing.id
      else {
        const g = { id: uid('g'), name, collapsed: false }
        groups = [...groups, g]
        group = g.id
      }
    }
    if (group && !groups.some((g) => g.id === group)) group = null
    const title = (String(form.title || '').trim() || (address.path ? baseName(address.path) : hostOf(address.url) || address.url)).slice(0, MAX_TITLE)
    const fields = { title, ...address, group, ...storedChoice(targetOf(address), choice) }
    if (form.mode === 'edit') {
      // Rebuilt from scratch, so a link turned into a file (or back) keeps no stale fields.
      commit({ ...d, groups, bookmarks: d.bookmarks.map((b) => b.id === form.id ? { id: b.id, ...fields, addedAt: b.addedAt } : b) })
    } else {
      commit({ ...d, groups, bookmarks: [...d.bookmarks, { id: uid('b'), ...fields, addedAt: Date.now() }] })
    }
    setDialog(null)
    return null
  }

  const removeBookmark = (id) => {
    const d = dataRef.current
    const index = d.bookmarks.findIndex((b) => b.id === id)
    if (index < 0) return
    const item = d.bookmarks[index]
    commit({ ...d, bookmarks: d.bookmarks.filter((b) => b.id !== id) })
    setToast({
      text: `Deleted “${item.title}”`,
      undo: () => update((cur) => {
        if (cur.bookmarks.some((b) => b.id === id)) return cur
        const list = [...cur.bookmarks]
        list.splice(Math.min(index, list.length), 0, { ...item, group: cur.groups.some((g) => g.id === item.group) ? item.group : null })
        return { ...cur, bookmarks: list }
      }),
    })
  }

  // Moves a bookmark into a group (null: ungrouped), before another bookmark or at the end.
  const moveBookmark = (id, group, beforeId = null) => update((d) => {
    const item = d.bookmarks.find((b) => b.id === id)
    if (!item || id === beforeId) return d
    const rest = d.bookmarks.filter((b) => b.id !== id)
    let at = beforeId ? rest.findIndex((b) => b.id === beforeId) : -1
    if (at < 0) at = rest.length
    rest.splice(at, 0, { ...item, group })
    return { ...d, bookmarks: rest }
  })

  const createGroup = (name) => {
    setCreating(false)
    if (!name) return
    const d = dataRef.current
    const existing = d.groups.find((g) => g.name.toLowerCase() === name.toLowerCase())
    if (existing) { setView(existing.id); return }
    const g = { id: uid('g'), name: name.slice(0, MAX_NAME), collapsed: false }
    commit({ ...d, groups: [...d.groups, g] })
    setView(g.id)
  }

  const renameGroup = (id, name) => {
    setRenaming(null)
    if (!name) return
    update((d) => ({ ...d, groups: d.groups.map((g) => g.id === id ? { ...g, name: name.slice(0, MAX_NAME) } : g) }))
  }

  const moveGroup = (id, beforeId) => update((d) => {
    const g = d.groups.find((x) => x.id === id)
    if (!g || id === beforeId) return d
    const rest = d.groups.filter((x) => x.id !== id)
    let at = rest.findIndex((x) => x.id === beforeId)
    if (at < 0) at = rest.length
    rest.splice(at, 0, g)
    return { ...d, groups: rest }
  })

  const toggleCollapsed = (id) => update((d) => ({ ...d, groups: d.groups.map((g) => g.id === id ? { ...g, collapsed: !g.collapsed } : g) }))

  const removeGroup = (id) => {
    const d = dataRef.current
    const index = d.groups.findIndex((g) => g.id === id)
    if (index < 0) return
    const group = d.groups[index]
    const members = new Set(d.bookmarks.filter((b) => b.group === id).map((b) => b.id))
    commit({ ...d, groups: d.groups.filter((g) => g.id !== id), bookmarks: d.bookmarks.map((b) => b.group === id ? { ...b, group: null } : b) })
    if (view === id) setView('all')
    setToast({
      text: members.size ? `Deleted “${group.name}”. Its ${plural(members.size, 'bookmark')} are now ungrouped.` : `Deleted “${group.name}”`,
      undo: () => update((cur) => {
        if (cur.groups.some((g) => g.id === id)) return cur
        const groups = [...cur.groups]
        groups.splice(Math.min(index, groups.length), 0, group)
        return { ...cur, groups, bookmarks: cur.bookmarks.map((b) => members.has(b.id) && b.group === null ? { ...b, group: id } : b) }
      }),
    })
  }

  // Copies a link, or a file's path.
  const copyAddress = (b) => {
    const what = b.path ? 'path' : 'link'
    const failed = () => setToast({ text: `Couldn't copy the ${what}` })
    try {
      rootRef.current.ownerDocument.defaultView.navigator.clipboard.writeText(b.path || b.url)
        .then(() => setToast({ text: b.path ? 'Path copied' : 'Link copied' }), failed)
    } catch (_) { failed() }
  }

  const setLayout = (layout) => update((d) => ({ ...d, layout }))

  // ── Menus ──
  const menuAt = (e, items) => {
    e.preventDefault()
    e.stopPropagation()
    const rect = rootRef.current.getBoundingClientRect()
    let x = e.clientX, y = e.clientY
    if (!x && !y) { const r = e.currentTarget.getBoundingClientRect(); x = r.left + 24; y = r.bottom - 4 }
    setMenu({ x: x - rect.left, y: y - rect.top, items })
  }

  const openItems = (b, t) => {
    const choices = openChoices(t)
    if (t.kind === 'link') return choices.map((c) => ({ icon: c.icon, label: c.menu, run: () => openBookmark(b, c.key) }))
    if (!t.ok) return [{ heading: t.path ? 'File not found' : 'Path not valid' }]
    const [viewer, ...apps] = choices
    return [
      { icon: viewer.icon, label: viewer.menu, run: () => openBookmark(b, 'window') },
      ...(apps.length ? [{ heading: 'Open With' }, ...apps.map((c) => ({ icon: c.icon, label: c.label, run: () => openBookmark(b, c.key) }))] : []),
    ]
  }

  const bookmarkMenu = (b) => {
    const t = targetOf(b)
    return [
      ...openItems(b, t),
      ...(t.kind === 'file' && t.path ? [{ icon: 'folder_open', label: 'Show in Files', run: () => showInFiles(t) }] : []),
      '-',
      { icon: 'edit', label: 'Edit…', run: () => startEdit(b) },
      { icon: b.path ? 'content_copy' : 'link', label: b.path ? 'Copy Path' : 'Copy Link', run: () => copyAddress(b) },
      '-',
      { heading: 'Move to' },
      { icon: 'inbox', label: 'No group', checked: !b.group, run: () => moveBookmark(b.id, null) },
      ...dataRef.current.groups.map((g) => ({ icon: 'folder', label: g.name, checked: b.group === g.id, run: () => moveBookmark(b.id, g.id) })),
      '-',
      { icon: 'delete', label: 'Delete', danger: true, run: () => removeBookmark(b.id) },
    ]
  }

  const groupMenu = (g) => [
    { icon: 'add', label: 'Add Bookmark Here…', run: () => startAdd({ group: g.id }) },
    { icon: 'edit', label: 'Rename', run: () => setRenaming(g.id) },
    '-',
    { icon: 'delete', label: 'Delete Group', danger: true, run: () => removeGroup(g.id) },
  ]

  // ── Keyboard and paste ──
  const dialogRef = useRef(dialog)
  dialogRef.current = dialog
  const startAddRef = useRef(startAdd)
  startAddRef.current = startAdd
  useEffect(() => {
    const doc = rootRef.current.ownerDocument
    const typing = (t) => t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable)
    const onKey = (e) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'f') { e.preventDefault(); searchRef.current?.focus(); searchRef.current?.select() }
      else if (e.key === '/' && !typing(e.target)) { e.preventDefault(); searchRef.current?.focus() }
    }
    // A link, or the path of an existing file, pasted outside a text field opens the Add
    // dialog with it.
    const onPaste = (e) => {
      if (typing(e.target) || dialogRef.current) return
      const text = (e.clipboardData?.getData('text/plain') || '').trim()
      const line = text.split(/\r?\n/)[0].trim()
      let prefill = null
      if (line.startsWith('/') || line.startsWith('~')) {
        const address = parseAddress(line)
        if (address?.path && fs.existsSync(address.path)) prefill = { path: address.path }
      } else {
        const url = normalizeUrl(text.split(/\s+/)[0])
        if (url && /[./]/.test(text)) prefill = { url }
      }
      if (!prefill) return
      e.preventDefault()
      startAddRef.current(prefill)
    }
    doc.addEventListener('keydown', onKey)
    doc.addEventListener('paste', onPaste)
    return () => { doc.removeEventListener('keydown', onKey); doc.removeEventListener('paste', onPaste) }
  }, [])

  // ── Drag and drop ──
  // Internal drags carry our own types. A link dragged in from elsewhere (another tab's
  // address bar, a page) carries text/uri-list; files and folders dragged from Files carry
  // their vfs paths. Either becomes a new bookmark.
  const EXTERNAL_TYPES = ['text/uri-list', VFS_PATH_MIME, VFS_PATHS_MIME]
  const isExternalDrop = (e) => !drag && [...e.dataTransfer.types].some((t) => EXTERNAL_TYPES.includes(t))
  const droppedLink = (e) => {
    const list = e.dataTransfer.getData('text/uri-list') || ''
    const url = normalizeUrl(list.split(/\r?\n/).find((l) => l && !l.startsWith('#')) || '')
    if (!url) return null
    let title = ''
    const html = e.dataTransfer.getData('text/html')
    if (html) {
      try { title = new DOMParser().parseFromString(html, 'text/html').querySelector('a')?.textContent?.trim() || '' } catch (_) {}
    }
    return { url, title: title.slice(0, MAX_TITLE) }
  }
  const droppedItems = (e) => {
    const dt = e.dataTransfer
    let paths = []
    try {
      const list = JSON.parse(dt.getData(VFS_PATHS_MIME) || '[]')
      if (Array.isArray(list)) paths = list.filter((p) => typeof p === 'string')
    } catch (_) {}
    if (!paths.length && dt.getData(VFS_PATH_MIME)) paths = [dt.getData(VFS_PATH_MIME)]
    const seen = new Set()
    const items = []
    for (const raw of paths.slice(0, 100)) {
      const path = normalizePath(raw)
      if (!path || seen.has(path)) continue
      seen.add(path)
      items.push({ path, title: baseName(path) })
    }
    if (items.length) return items
    const link = droppedLink(e)
    return link ? [link] : []
  }
  const addDropped = (e, group) => {
    const items = droppedItems(e)
    if (!items.length) return
    const now = Date.now()
    const added = items.map((it, i) => {
      const address = it.path ? { path: it.path } : { url: it.url }
      const title = (it.title || (it.path ? baseName(it.path) : hostOf(it.url))).slice(0, MAX_TITLE)
      return { id: uid('b'), title, ...address, group, ...storedChoice(targetOf(address), defaultChoice(address)), addedAt: now + i }
    })
    update((d) => ({ ...d, bookmarks: [...d.bookmarks, ...added] }))
    setToast({ text: added.length === 1 ? `Added “${added[0].title}”` : `Added ${plural(added.length, 'bookmark')}` })
  }
  const endDrag = () => { setDrag(null); setDropKey(null) }
  const leave = (key) => (e) => {
    if (!e.currentTarget.contains(e.relatedTarget)) setDropKey((k) => (k === key ? null : k))
  }

  // Drop target for "put it in this group" (sidebar items, section headers, the list itself).
  const groupDrop = (key, group) => ({
    onDragOver: (e) => {
      if (group === undefined) return
      if (drag?.kind === 'bookmark' || isExternalDrop(e)) {
        e.preventDefault()
        e.stopPropagation()
        e.dataTransfer.dropEffect = drag ? 'move' : 'copy'
        setDropKey(key)
      }
    },
    onDragLeave: leave(key),
    onDrop: (e) => {
      if (group === undefined) return
      e.preventDefault()
      e.stopPropagation()
      if (drag?.kind === 'bookmark') moveBookmark(drag.id, group)
      else addDropped(e, group)
      endDrag()
    },
  })

  // ── Rendering ──
  const terms = query.trim().toLowerCase().split(/\s+/).filter(Boolean)
  const matches = (b) => !terms.length || terms.every((t) =>
    b.title.toLowerCase().includes(t) || String(b.url || b.path || '').toLowerCase().includes(t) || (groupById.get(b.group)?.name || '').toLowerCase().includes(t))
  const inView = (b) => currentView === 'all' || (currentView === 'none' ? !b.group : b.group === currentView)
  const visible = data.bookmarks.filter((b) => inView(b) && matches(b))
  const grid = data.layout === 'grid'
  const viewName = currentView === 'all' ? 'All Bookmarks' : currentView === 'none' ? 'Ungrouped' : groupById.get(currentView).name

  const renderItem = (b, showGroup) => {
    const t = targetOf(b)
    const isLink = t.kind === 'link'
    const key = `item:${b.id}`
    const groupName = showGroup && b.group ? groupById.get(b.group)?.name : ''
    const choices = openChoices(t)
    const own = choices.find((c) => c.key === choiceOf(b)) || choices[0]
    // One-click alternatives: for a link, the apps that take it, then a tab, then a window
    // (whichever isn't the bookmark's own); for a file, where it is.
    const quick = isLink
      ? [...choices.filter((c) => c.app), ...choices.filter((c) => c.key === 'tab'), ...choices.filter((c) => c.key === 'window')]
        .filter((c) => c !== own).slice(0, 2)
        .map((c) => ({ icon: c.icon, title: c.menu, run: () => openBookmark(b, c.key) }))
      : t.path ? [{ icon: 'folder_open', title: 'Show in Files', run: () => showInFiles(t) }] : []
    const stop = (fn) => (e) => { e.stopPropagation(); fn(e) }
    const where = own ? `Click to open ${isLink ? 'in' : 'with'} ${own.label.replace(/^A /, 'a ')}` : isLink ? "This link can't be opened" : 'Not found'
    const tip = `${isLink ? (t.href || b.url) : (t.path || b.path)}\n${where}${isLink && t.href ? ` · ${MOD}-click for a new tab` : ''}`
    return (
      <div key={b.id} className={`${grid ? 'bm-tile' : 'bm-row'}${dropKey === key ? ' drop-before' : ''}${drag?.id === b.id ? ' dragging' : ''}`}
        role="link" tabIndex={0} data-id={b.id} data-kind={t.kind}
        title={tip}
        draggable
        onDragStart={(e) => {
          e.dataTransfer.setData(BOOKMARK_MIME, b.id)
          // A file goes out as text only: Files would move the file itself on a vfs-path drop.
          if (isLink && t.href) { e.dataTransfer.setData('text/uri-list', t.href); e.dataTransfer.setData('text/plain', t.href) }
          else if (t.path) e.dataTransfer.setData('text/plain', t.path)
          e.dataTransfer.effectAllowed = 'copyMove'
          setDrag({ kind: 'bookmark', id: b.id })
        }}
        onDragEnd={endDrag}
        onDragOver={(e) => {
          if (drag?.kind !== 'bookmark' || drag.id === b.id || terms.length) return
          e.preventDefault()
          e.stopPropagation()
          e.dataTransfer.dropEffect = 'move'
          setDropKey(key)
        }}
        onDragLeave={leave(key)}
        onDrop={(e) => {
          if (drag?.kind !== 'bookmark') return
          e.preventDefault()
          e.stopPropagation()
          moveBookmark(drag.id, b.group, b.id)
          endDrag()
        }}
        onClick={(e) => openBookmark(b, isLink && (e.metaKey || e.ctrlKey || e.shiftKey) ? 'tab' : undefined)}
        onMouseDown={(e) => { if (e.button === 1 && isLink) e.preventDefault() }}
        onAuxClick={(e) => { if (e.button === 1 && isLink) { e.preventDefault(); openBookmark(b, 'tab') } }}
        onKeyDown={(e) => {
          if (e.target !== e.currentTarget) return
          if (e.key === 'Enter') { e.preventDefault(); openBookmark(b, isLink && (e.metaKey || e.ctrlKey) ? 'tab' : undefined) }
          else if (e.key === 'Delete' || (e.key === 'Backspace' && (e.metaKey || e.ctrlKey))) { e.preventDefault(); removeBookmark(b.id) }
          else if (e.key === 'ContextMenu' || (e.shiftKey && e.key === 'F10')) menuAt(e, bookmarkMenu(b))
        }}
        onContextMenu={(e) => menuAt(e, bookmarkMenu(b))}>
        <Thumb target={t} title={b.title} />
        <div className="bm-text">
          <div className="bm-item-title">{b.title}</div>
          <div className="bm-item-meta">
            {isLink
              ? (t.href ? <span className="bm-host">{hostOf(t.href)}</span> : <span className="bm-bad">Can't be opened</span>)
              : (t.ok ? <span className="bm-host">{tildify(parentOf(t.path))}</span> : <span className="bm-bad">{t.path ? 'Missing' : 'Not a valid path'}</span>)}
            {own && own.key !== 'window' && <span className="bm-open-hint" title={`Opens ${isLink ? 'in' : 'with'} ${own.label.replace(/^A /, 'a ')}`}><Icon name={own.icon} /></span>}
            {groupName && <span className="bm-chip">{groupName}</span>}
          </div>
        </div>
        <div className="bm-actions">
          {quick.map((q) => (
            <button key={q.title} type="button" className="bm-icon-btn" title={q.title} aria-label={`${q.title}: ${b.title}`} onClick={stop(q.run)}><Icon name={q.icon} /></button>
          ))}
          <button type="button" className="bm-icon-btn" title="Edit" aria-label={`Edit ${b.title}`} onClick={stop(() => startEdit(b))}><Icon name="edit" /></button>
          <button type="button" className="bm-icon-btn" title="More" aria-label={`More for ${b.title}`} onClick={stop((e) => menuAt(e, bookmarkMenu(b)))}><Icon name="more_horiz" /></button>
        </div>
      </div>
    )
  }

  const renderItems = (list, showGroup = false) => (
    <div className={grid ? 'bm-grid' : 'bm-list'}>
      {list.map((b) => renderItem(b, showGroup))}
    </div>
  )

  const renderSection = (id, group, list) => {
    const key = `section:${id}`
    const collapsed = group ? group.collapsed : ungroupedCollapsed
    return (
      <section key={id} className="bm-section">
        <button type="button" className={`bm-section-head${collapsed ? ' collapsed' : ''}${dropKey === key ? ' drop' : ''}`}
          aria-expanded={!collapsed}
          onClick={() => group ? toggleCollapsed(group.id) : setUngroupedCollapsed((c) => !c)}
          onContextMenu={(e) => group ? menuAt(e, groupMenu(group)) : e.preventDefault()}
          {...groupDrop(key, group ? group.id : null)}>
          <Icon name="expand_more" className="bm-chev" />
          <Icon name={group ? 'folder' : 'inbox'} />
          <span className="bm-section-name">{group ? group.name : 'Ungrouped'}</span>
          <span className="bm-count">{list.length}</span>
        </button>
        {!collapsed && (list.length
          ? renderItems(list)
          : <div className="bm-section-empty">Empty. Drag bookmarks here.</div>)}
      </section>
    )
  }

  let content
  if (!data.bookmarks.length) {
    content = (
      <div className="bm-empty">
        <Icon name="bookmarks" />
        <h3>No bookmarks yet</h3>
        <p>Save a link, file or folder with Add, paste one here ({MOD}+V), or drag one in from another tab or from Files.</p>
        <button type="button" className="bm-btn primary" onClick={() => startAdd()}><Icon name="add" />Add Bookmark</button>
      </div>
    )
  } else if (terms.length) {
    content = visible.length
      ? renderItems(visible, currentView === 'all')
      : <div className="bm-empty"><Icon name="search_off" /><h3>No results</h3><p>Nothing in {viewName} matches “{query.trim()}”.</p></div>
  } else if (currentView === 'all' && data.groups.length) {
    const ungrouped = data.bookmarks.filter((b) => !b.group)
    content = (
      <>
        {data.groups.map((g) => renderSection(g.id, g, data.bookmarks.filter((b) => b.group === g.id)))}
        {ungrouped.length > 0 && renderSection('none', null, ungrouped)}
      </>
    )
  } else if (visible.length) {
    content = renderItems(visible)
  } else {
    content = (
      <div className="bm-empty">
        <Icon name="folder_open" />
        <h3>{currentView === 'none' ? 'Every bookmark is in a group' : 'This group is empty'}</h3>
        {currentView !== 'none' && <p>Drag bookmarks onto it, or add one.</p>}
        {currentView !== 'none' && <button type="button" className="bm-btn" onClick={() => startAdd()}><Icon name="add" />Add Bookmark</button>}
      </div>
    )
  }

  const renderNav = (id, icon, label, group = null) => {
    const key = `nav:${id}`
    if (group && renaming === group.id) {
      return <div key={id} className="bm-nav editing"><Icon name="folder" /><InlineName initial={group.name} placeholder="Group name" onDone={(name) => renameGroup(group.id, name)} /></div>
    }
    const target = id === 'all' ? undefined : id === 'none' ? null : id
    const drop = groupDrop(key, target)
    return (
      <button key={id} type="button" className={`bm-nav${currentView === id ? ' active' : ''}${dropKey === key ? ' drop' : ''}${drag?.id === id ? ' dragging' : ''}`}
        title={label} aria-current={currentView === id ? 'page' : undefined} data-view={id}
        onClick={() => setView(id)}
        onDoubleClick={group ? () => setRenaming(group.id) : undefined}
        onContextMenu={(e) => group ? menuAt(e, groupMenu(group)) : e.preventDefault()}
        draggable={!!group}
        onDragStart={group ? (e) => { e.dataTransfer.setData(GROUP_MIME, group.id); e.dataTransfer.effectAllowed = 'move'; setDrag({ kind: 'group', id: group.id }) } : undefined}
        onDragEnd={endDrag}
        onDragOver={(e) => {
          if (group && drag?.kind === 'group' && drag.id !== group.id) { e.preventDefault(); setDropKey(`${key}:before`); return }
          drop.onDragOver(e)
        }}
        onDragLeave={(e) => { if (!e.currentTarget.contains(e.relatedTarget)) setDropKey((k) => (k === key || k === `${key}:before` ? null : k)) }}
        onDrop={(e) => {
          if (group && drag?.kind === 'group') { e.preventDefault(); moveGroup(drag.id, group.id); endDrag(); return }
          drop.onDrop(e)
        }}
        data-drop-before={dropKey === `${key}:before` ? '' : undefined}>
        <Icon name={icon} />
        <span className="bm-nav-label">{label}</span>
        <span className="bm-count">{counts[id] || 0}</span>
      </button>
    )
  }

  return (
    <div className="bm-root" ref={rootRef}>
      <nav className="bm-side" aria-label="Groups">
        {renderNav('all', 'bookmarks', 'All Bookmarks')}
        {data.groups.length > 0 && renderNav('none', 'inbox', 'Ungrouped')}
        <div className="bm-side-label">
          <span>Groups</span>
          <button type="button" className="bm-icon-btn" title="New group" aria-label="New group" onClick={() => setCreating(true)}><Icon name="create_new_folder" /></button>
        </div>
        {data.groups.map((g) => renderNav(g.id, 'folder', g.name, g))}
        {creating && <div className="bm-nav editing"><Icon name="folder" /><InlineName placeholder="Group name" onDone={createGroup} /></div>}
        {!data.groups.length && !creating && (
          <button type="button" className="bm-side-hint" onClick={() => setCreating(true)}>Make groups to sort your bookmarks, like Work or Reading.</button>
        )}
      </nav>

      <main className="bm-main">
        <header className="bm-toolbar">
          <label className="bm-search">
            <Icon name="search" />
            <input ref={searchRef} type="search" placeholder="Search" aria-label="Search bookmarks" value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={(e) => { if (e.key === 'Escape') { setQuery(''); e.currentTarget.blur() } }} />
          </label>
          <div className="bm-seg" role="group" aria-label="Layout">
            <button type="button" className={grid ? '' : 'on'} title="List" aria-pressed={!grid} onClick={() => setLayout('list')}><Icon name="view_list" /></button>
            <button type="button" className={grid ? 'on' : ''} title="Grid" aria-pressed={grid} onClick={() => setLayout('grid')}><Icon name="grid_view" /></button>
          </div>
          <button type="button" className="bm-btn primary" onClick={() => startAdd()} title="Add a bookmark"><Icon name="add" /><span className="bm-btn-label">Add</span></button>
        </header>
        <div className={`bm-scroll${dropKey === 'list' ? ' drop' : ''}`}
          {...groupDrop('list', currentView === 'all' ? (drag ? undefined : null) : currentView === 'none' ? null : currentView)}>
          <div className="bm-title">
            <h2>{viewName}</h2>
            <small>{plural(terms.length ? visible.length : (counts[currentView] || 0), terms.length ? 'result' : 'bookmark')}</small>
            {groupById.has(currentView) && (
              <button type="button" className="bm-icon-btn" title="Group actions" aria-label="Group actions" onClick={(e) => menuAt(e, groupMenu(groupById.get(currentView)))}><Icon name="more_horiz" /></button>
            )}
          </div>
          {content}
        </div>
      </main>

      {menu && <Menu menu={menu} onClose={() => setMenu(null)} />}
      {dialog && <BookmarkDialog initial={dialog} groups={data.groups} bookmarks={data.bookmarks} onSave={saveDialog} onCancel={() => setDialog(null)} />}
      {toast && (
        <div className="bm-toast" role="status">
          <span>{toast.text}</span>
          {toast.undo && <button type="button" onClick={() => { const undo = toast.undo; setToast(null); undo() }}>Undo</button>}
        </div>
      )}
    </div>
  )
}

// ── Styles ───────────────────────────────────────────────────────────────────

const CSS = `
/* Spatial glass look (same --vs-* tokens as Settings, Files and App Manager). The window
   paints the frosted material (props.setWindowMaterial('glass')); this page is transparent.
   data-appearance comes from platform.host.appearance$ (light / dark). */
:root {
  --vs-font: -apple-system, BlinkMacSystemFont, "SF Pro Text", "SF Pro Display", Inter, "Segoe UI", Helvetica, Arial, sans-serif;
  --vs-text: rgba(255, 255, 255, 0.96);
  --vs-text-2: rgba(255, 255, 255, 0.66);
  --vs-text-3: rgba(255, 255, 255, 0.44);
  --vs-fill: rgba(255, 255, 255, 0.075);
  --vs-fill-2: rgba(255, 255, 255, 0.13);
  --vs-fill-3: rgba(255, 255, 255, 0.21);
  --vs-recessed: rgba(0, 0, 0, 0.20);
  --vs-stroke: rgba(255, 255, 255, 0.13);
  --vs-separator: rgba(255, 255, 255, 0.09);
  --vs-sidebar: rgba(255, 255, 255, 0.045);
  --vs-selected-rim: rgba(255, 255, 255, 0.6);
  --vs-strong: rgba(255, 255, 255, 0.94);
  --vs-on-strong: #1c1c1e;
  --vs-scroll: rgba(255, 255, 255, 0.22);
  --vs-menu-bg: rgba(58, 58, 64, 0.82);
  --vs-dialog-bg: rgba(54, 54, 60, 0.88);
  --vs-danger: #ff7a70;
  --vs-ease: cubic-bezier(0.2, 0.8, 0.2, 1);
}
:root[data-appearance="light"] {
  --vs-text: rgba(0, 0, 0, 0.86);
  --vs-text-2: rgba(0, 0, 0, 0.56);
  --vs-text-3: rgba(0, 0, 0, 0.38);
  --vs-fill: rgba(255, 255, 255, 0.50);
  --vs-fill-2: rgba(0, 0, 0, 0.06);
  --vs-fill-3: rgba(255, 255, 255, 0.88);
  --vs-recessed: rgba(0, 0, 0, 0.06);
  --vs-stroke: rgba(0, 0, 0, 0.07);
  --vs-separator: rgba(0, 0, 0, 0.08);
  --vs-sidebar: rgba(255, 255, 255, 0.28);
  --vs-selected-rim: rgba(0, 0, 0, 0.22);
  --vs-strong: #1c1c1e;
  --vs-on-strong: #ffffff;
  --vs-scroll: rgba(0, 0, 0, 0.22);
  --vs-menu-bg: rgba(250, 250, 252, 0.88);
  --vs-dialog-bg: rgba(246, 246, 249, 0.92);
  --vs-danger: #d70015;
}
html, body { margin: 0; height: 100%; background: transparent; }
* { box-sizing: border-box; scrollbar-width: thin; scrollbar-color: var(--vs-scroll) transparent; }
@font-face {
  font-family: 'Material Symbols Outlined';
  font-style: normal;
  font-weight: 100 700;
  src: url(https://fonts.gstatic.com/s/materialsymbolsoutlined/v138/kJEhBvYX7BgnkSrUwT8OhrdQw4oELdPIeeII9v6oFsLjBuVY.woff2) format('woff2');
}
.material-symbols-outlined {
  font-family: 'Material Symbols Outlined';
  font-weight: normal;
  font-style: normal;
  font-size: 20px;
  line-height: 1;
  letter-spacing: normal;
  text-transform: none;
  display: inline-block;
  white-space: nowrap;
  word-wrap: normal;
  direction: ltr;
  -webkit-font-smoothing: antialiased;
  font-variation-settings: 'FILL' 0, 'wght' 300;
  user-select: none;
  width: 1em;
  height: 1em;
  overflow: hidden;
  flex-shrink: 0;
}

.bm-root { position: relative; display: flex; height: 100%; overflow: hidden; font-family: var(--vs-font); font-size: 13px; color: var(--vs-text); -webkit-font-smoothing: antialiased; }
.bm-root button, .bm-root input, .bm-root select { font-family: inherit; }

/* Sidebar */
.bm-side { width: 212px; flex-shrink: 0; display: flex; flex-direction: column; gap: 2px; padding: 12px 10px; overflow-y: auto; background: var(--vs-sidebar); border-right: 1px solid var(--vs-separator); }
.bm-side-label { display: flex; align-items: center; padding: 14px 2px 4px 12px; font-size: 11px; font-weight: 600; letter-spacing: 0.06em; text-transform: uppercase; color: var(--vs-text-3); }
.bm-side-label span { flex: 1; }
.bm-nav { position: relative; display: flex; align-items: center; gap: 10px; width: 100%; min-height: 34px; padding: 6px 10px 6px 12px; border: 0; border-radius: 12px; background: transparent; color: var(--vs-text); font-size: 13px; font-weight: 500; text-align: left; cursor: pointer; transition: background 0.18s var(--vs-ease), box-shadow 0.18s var(--vs-ease); }
.bm-nav:hover { background: var(--vs-fill); }
.bm-nav.active { background: var(--vs-fill-3); box-shadow: inset 0 0 0 1px var(--vs-stroke), 0 1px 3px rgba(0, 0, 0, 0.06); font-weight: 600; }
.bm-nav.drop { box-shadow: inset 0 0 0 2px var(--vs-selected-rim); }
.bm-nav.dragging { opacity: 0.4; }
.bm-nav[data-drop-before]::before { content: ''; position: absolute; left: 12px; right: 12px; top: -2px; height: 2px; border-radius: 2px; background: var(--vs-strong); }
.bm-nav .material-symbols-outlined { font-size: 19px; color: var(--vs-text-2); }
.bm-nav.active .material-symbols-outlined { color: var(--vs-text); }
.bm-nav.editing { cursor: default; background: var(--vs-fill); }
.bm-nav-label { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.bm-count { font-size: 11.5px; font-weight: 500; color: var(--vs-text-3); font-variant-numeric: tabular-nums; }
.bm-nav-input { flex: 1; min-width: 0; height: 26px; padding: 0 8px; border: 0; border-radius: 8px; background: var(--vs-recessed); box-shadow: 0 0 0 2px var(--vs-selected-rim); color: var(--vs-text); font-size: 13px; outline: none; }
.bm-side-hint { margin: 2px 4px; padding: 10px 12px; border: 1px dashed var(--vs-stroke); border-radius: 12px; background: transparent; color: var(--vs-text-3); font-size: 12px; line-height: 1.45; text-align: left; cursor: pointer; }
.bm-side-hint:hover { color: var(--vs-text-2); background: var(--vs-fill); }

/* Buttons */
.bm-icon-btn { display: inline-grid; place-items: center; flex-shrink: 0; width: 28px; height: 28px; padding: 0; border: 0; border-radius: 999px; background: transparent; color: var(--vs-text-2); cursor: pointer; transition: background 0.18s var(--vs-ease), color 0.18s var(--vs-ease); }
.bm-icon-btn:hover { background: var(--vs-fill-2); color: var(--vs-text); }
.bm-icon-btn .material-symbols-outlined { font-size: 18px; }
.bm-btn { display: inline-flex; align-items: center; gap: 6px; height: 32px; padding: 0 16px; border: 0; border-radius: 999px; background: var(--vs-fill-2); box-shadow: inset 0 0 0 1px var(--vs-stroke); color: var(--vs-text); font-size: 13px; font-weight: 500; white-space: nowrap; cursor: pointer; transition: background 0.18s var(--vs-ease), transform 0.18s var(--vs-ease); }
.bm-btn:hover { background: var(--vs-fill-3); }
.bm-btn:active { transform: scale(0.97); }
.bm-btn.primary { background: var(--vs-strong); box-shadow: none; color: var(--vs-on-strong); font-weight: 600; }
.bm-btn.primary:hover { filter: brightness(1.08); }
.bm-btn .material-symbols-outlined { font-size: 18px; margin-left: -4px; }
.bm-seg { display: inline-flex; flex-shrink: 0; padding: 2px; border-radius: 999px; background: var(--vs-recessed); }
.bm-seg button { display: inline-flex; align-items: center; justify-content: center; gap: 6px; height: 28px; min-width: 34px; padding: 0 10px; border: 0; border-radius: 999px; background: transparent; color: var(--vs-text-2); font-size: 12.5px; font-weight: 500; cursor: pointer; transition: background 0.18s var(--vs-ease), color 0.18s var(--vs-ease); }
.bm-seg button:hover { color: var(--vs-text); }
.bm-seg button.on { background: var(--vs-fill-3); color: var(--vs-text); box-shadow: 0 1px 3px rgba(0, 0, 0, 0.12), inset 0 0 0 1px var(--vs-stroke); }
.bm-seg .material-symbols-outlined { font-size: 17px; }
.bm-seg.wide { display: flex; flex-wrap: wrap; border-radius: 17px; }
.bm-seg.wide button { flex: 1 1 auto; height: 30px; min-width: 0; }
.bm-seg-label { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }

/* Main column */
.bm-main { flex: 1; min-width: 0; display: flex; flex-direction: column; }
.bm-toolbar { display: flex; align-items: center; gap: 10px; padding: 12px 16px; border-bottom: 1px solid var(--vs-separator); flex-shrink: 0; }
.bm-title { display: flex; align-items: center; gap: 8px; min-height: 30px; padding: 4px 6px 8px 8px; }
.bm-title h2 { min-width: 0; margin: 0; overflow: hidden; font-size: 20px; font-weight: 700; letter-spacing: -0.015em; text-overflow: ellipsis; white-space: nowrap; }
.bm-title small { flex-shrink: 0; margin-top: 3px; color: var(--vs-text-3); font-size: 12px; }
.bm-search { position: relative; flex: 1 1 auto; min-width: 90px; max-width: 420px; margin-right: auto; }
.bm-search .material-symbols-outlined { position: absolute; left: 10px; top: 50%; transform: translateY(-50%); font-size: 17px; color: var(--vs-text-3); pointer-events: none; }
.bm-search input { width: 100%; height: 32px; padding: 0 12px 0 32px; border: 0; border-radius: 999px; background: var(--vs-recessed); box-shadow: inset 0 1px 2px rgba(0, 0, 0, 0.12); color: var(--vs-text); font-size: 13px; outline: none; }
.bm-search input::placeholder { color: var(--vs-text-3); }
.bm-search input:focus { box-shadow: inset 0 1px 2px rgba(0, 0, 0, 0.12), 0 0 0 2px var(--vs-selected-rim); }
.bm-search input::-webkit-search-cancel-button { filter: grayscale(1); opacity: 0.5; }
.bm-scroll { flex: 1; min-height: 0; display: flex; flex-direction: column; overflow-y: auto; padding: 12px 12px 28px; transition: box-shadow 0.15s; }
.bm-scroll.drop { box-shadow: inset 0 0 0 2px var(--vs-selected-rim); }

/* Sections (All Bookmarks with groups) */
.bm-section + .bm-section { margin-top: 6px; }
.bm-section-head { display: flex; align-items: center; gap: 6px; width: 100%; height: 30px; margin-bottom: 2px; padding: 0 8px 0 4px; border: 0; border-radius: 10px; background: transparent; color: var(--vs-text-2); font-size: 12px; font-weight: 600; text-align: left; cursor: pointer; transition: background 0.15s var(--vs-ease); }
.bm-section-head:hover { background: var(--vs-fill); }
.bm-section-head.drop { box-shadow: inset 0 0 0 2px var(--vs-selected-rim); }
.bm-section-head .material-symbols-outlined { font-size: 16px; }
.bm-section-head .bm-chev { font-size: 18px; transition: transform 0.18s var(--vs-ease); }
.bm-section-head.collapsed .bm-chev { transform: rotate(-90deg); }
.bm-section-name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.bm-section-empty { padding: 4px 12px 10px 32px; color: var(--vs-text-3); font-size: 12px; }

/* Rows */
.bm-list { display: flex; flex-direction: column; gap: 1px; }
.bm-row { position: relative; display: flex; align-items: center; gap: 12px; min-height: 50px; padding: 6px 8px 6px 10px; border-radius: 14px; cursor: pointer; outline: none; transition: background 0.15s var(--vs-ease); }
.bm-row:hover { background: var(--vs-fill); }
.bm-row:focus-visible, .bm-tile:focus-visible { box-shadow: inset 0 0 0 2px var(--vs-selected-rim); }
.bm-row.drop-before::before { content: ''; position: absolute; left: 10px; right: 10px; top: -1px; height: 2px; border-radius: 2px; background: var(--vs-strong); }
.bm-row.dragging, .bm-tile.dragging { opacity: 0.4; }
.bm-fav { position: relative; flex-shrink: 0; display: grid; place-items: center; width: 34px; height: 34px; overflow: hidden; border-radius: 10px; background: var(--vs-fill-3); box-shadow: inset 0 0 0 1px var(--vs-stroke); }
.bm-fav img { position: absolute; inset: 0; width: 58%; height: 58%; margin: auto; object-fit: contain; opacity: 0; transition: opacity 0.2s; }
.bm-fav.has-img img { opacity: 1; }
.bm-fav.has-img .bm-letter { opacity: 0; }
/* A file or folder: its kind on a coloured tile, greyed out while it's missing. */
.bm-fav.bm-file { color: #fff; background: linear-gradient(135deg, hsl(var(--bm-hue) 62% 58%), hsl(calc(var(--bm-hue) + 30) 58% 44%)); box-shadow: none; }
.bm-fav.bm-file .material-symbols-outlined { font-size: 19px; font-variation-settings: 'FILL' 1, 'wght' 400; }
.bm-tile .bm-fav.bm-file .material-symbols-outlined { font-size: 25px; }
.bm-fav.missing { filter: grayscale(1); opacity: 0.5; }
.bm-letter { display: grid; place-items: center; width: 100%; height: 100%; transition: opacity 0.2s; color: #fff; font-size: 15px; font-weight: 700; background: linear-gradient(135deg, hsl(var(--bm-hue) 62% 58%), hsl(calc(var(--bm-hue) + 30) 58% 44%)); }
.bm-text { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 2px; }
.bm-item-title { overflow: hidden; font-size: 13.5px; font-weight: 500; text-overflow: ellipsis; white-space: nowrap; }
.bm-item-meta { display: flex; align-items: center; gap: 6px; min-width: 0; overflow: hidden; color: var(--vs-text-3); font-size: 11.5px; white-space: nowrap; }
.bm-host { overflow: hidden; text-overflow: ellipsis; }
.bm-bad { color: var(--vs-danger); }
.bm-open-hint { display: inline-flex; }
.bm-open-hint .material-symbols-outlined { font-size: 13px; }
.bm-chip { flex-shrink: 0; padding: 1px 8px; border-radius: 999px; background: var(--vs-fill-2); color: var(--vs-text-2); font-size: 10.5px; font-weight: 600; }
.bm-actions { display: flex; gap: 2px; opacity: 0; transition: opacity 0.15s; }
.bm-row:hover .bm-actions, .bm-row:focus-within .bm-actions, .bm-tile:hover .bm-actions, .bm-tile:focus-within .bm-actions { opacity: 1; }

/* Grid */
.bm-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(150px, 1fr)); gap: 10px; padding: 2px 2px 10px; }
.bm-tile { position: relative; display: flex; flex-direction: column; align-items: center; gap: 8px; min-width: 0; padding: 18px 12px 12px; border-radius: 18px; background: var(--vs-fill); box-shadow: inset 0 0 0 1px var(--vs-stroke); text-align: center; cursor: pointer; outline: none; transition: background 0.15s var(--vs-ease), transform 0.15s var(--vs-ease); }
.bm-tile:hover { background: var(--vs-fill-2); }
.bm-tile:active { transform: scale(0.98); }
.bm-tile.drop-before { box-shadow: inset 3px 0 0 var(--vs-strong), inset 0 0 0 1px var(--vs-stroke); }
.bm-tile .bm-fav { width: 46px; height: 46px; border-radius: 13px; }
.bm-tile .bm-letter { font-size: 20px; }
.bm-tile .bm-text { width: 100%; align-items: center; }
.bm-tile .bm-item-title { max-width: 100%; }
.bm-tile .bm-item-meta { justify-content: center; max-width: 100%; }
.bm-tile .bm-actions { position: absolute; top: 4px; right: 4px; padding: 2px; border-radius: 999px; background: var(--vs-menu-bg); box-shadow: inset 0 0 0 1px var(--vs-stroke); }

/* Empty states */
.bm-empty { flex: 1; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 8px; padding: 24px 24px 48px; color: var(--vs-text-2); text-align: center; }
.bm-empty > .material-symbols-outlined { font-size: 46px; color: var(--vs-text-3); }
.bm-empty h3 { margin: 4px 0 0; color: var(--vs-text); font-size: 15px; font-weight: 600; }
.bm-empty p { max-width: 330px; margin: 0 0 6px; font-size: 12.5px; line-height: 1.5; }

/* Context menu */
.bm-menu { position: absolute; z-index: 60; min-width: 200px; max-width: 280px; max-height: calc(100% - 16px); overflow-y: auto; padding: 5px; border-radius: 14px; background: var(--vs-menu-bg); -webkit-backdrop-filter: blur(30px) saturate(170%); backdrop-filter: blur(30px) saturate(170%); box-shadow: inset 0 0 0 1px var(--vs-stroke), 0 14px 40px rgba(0, 0, 0, 0.3); }
.bm-menu button { display: flex; align-items: center; gap: 9px; width: 100%; height: 30px; padding: 0 10px; border: 0; border-radius: 9px; background: transparent; color: var(--vs-text); font-size: 13px; text-align: left; cursor: pointer; }
.bm-menu button:hover, .bm-menu button:focus-visible { background: var(--vs-fill-2); outline: none; }
.bm-menu button.danger { color: var(--vs-danger); }
.bm-menu .material-symbols-outlined { width: 18px; font-size: 17px; color: var(--vs-text-2); }
.bm-menu button.danger .material-symbols-outlined { color: inherit; }
.bm-menu .bm-blank { visibility: hidden; }
.bm-menu-text { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.bm-menu .bm-check { color: var(--vs-text); }
.bm-menu hr { height: 1px; margin: 4px 8px; border: 0; background: var(--vs-separator); }
.bm-menu-label { padding: 6px 10px 2px; color: var(--vs-text-3); font-size: 11px; font-weight: 600; letter-spacing: 0.05em; text-transform: uppercase; }

/* Dialog */
.bm-overlay { position: absolute; inset: 0; z-index: 50; display: flex; align-items: center; justify-content: center; padding: 16px; background: rgba(0, 0, 0, 0.25); }
.bm-dialog { display: flex; flex-direction: column; gap: 12px; width: 410px; max-width: 100%; max-height: 100%; overflow-y: auto; padding: 20px; border-radius: 22px; background: var(--vs-dialog-bg); -webkit-backdrop-filter: blur(36px) saturate(170%); backdrop-filter: blur(36px) saturate(170%); box-shadow: inset 0 0 0 1px var(--vs-stroke), 0 24px 60px rgba(0, 0, 0, 0.35); }
.bm-dialog-head { display: flex; align-items: center; gap: 12px; }
.bm-dialog h3 { margin: 0; font-size: 15px; font-weight: 600; }
.bm-field { display: flex; flex-direction: column; gap: 5px; color: var(--vs-text-2); font-size: 12px; font-weight: 500; }
.bm-field input, .bm-field select { height: 34px; padding: 0 12px; border: 0; border-radius: 10px; background: var(--vs-recessed); box-shadow: inset 0 1px 2px rgba(0, 0, 0, 0.12); color: var(--vs-text); font-size: 13px; outline: none; }
.bm-field input::placeholder { color: var(--vs-text-3); }
.bm-field input:focus, .bm-field select:focus { box-shadow: inset 0 1px 2px rgba(0, 0, 0, 0.12), 0 0 0 2px var(--vs-selected-rim); }
.bm-field select option { color: #1c1c1e; }
.bm-field small { color: var(--vs-text-3); font-size: 11.5px; font-weight: 400; }
.bm-note { margin-top: -6px; color: var(--vs-text-2); font-size: 12px; }
.bm-error { color: var(--vs-danger); font-size: 12px; }
.bm-dialog-actions { display: flex; justify-content: flex-end; gap: 8px; margin-top: 4px; }
.bm-dialog-actions .bm-btn { min-width: 0; }
.bm-dialog-actions .bm-btn.primary { overflow: hidden; text-overflow: ellipsis; }
.bm-address { display: flex; gap: 8px; }
.bm-address input { flex: 1; min-width: 0; }
.bm-btn.sm { height: 34px; padding: 0 12px; font-size: 12.5px; }

/* File picker (inside the dialog) */
.bm-dialog.picking { width: 460px; }
.bm-picker { display: flex; flex-direction: column; gap: 10px; min-height: 0; }
.bm-picker-bar { display: flex; align-items: center; gap: 4px; }
.bm-picker-bar .bm-icon-btn:disabled { opacity: 0.35; cursor: default; background: transparent; }
.bm-picker-path { flex: 1; min-width: 0; height: 30px; margin-left: 4px; padding: 0 12px; overflow: hidden; border-radius: 999px; background: var(--vs-recessed); color: var(--vs-text-2); font-size: 12px; line-height: 30px; text-overflow: ellipsis; white-space: nowrap; }
.bm-picker-list { height: 260px; overflow-y: auto; padding: 4px; border-radius: 14px; background: var(--vs-recessed); }
.bm-picker-item { display: flex; align-items: center; gap: 10px; width: 100%; height: 32px; padding: 0 8px 0 10px; border: 0; border-radius: 9px; background: transparent; color: var(--vs-text); font-size: 13px; text-align: left; cursor: pointer; }
.bm-picker-item:hover, .bm-picker-item:focus-visible { background: var(--vs-fill-2); outline: none; }
.bm-picker-item .material-symbols-outlined { font-size: 18px; color: var(--vs-text-2); }
.bm-picker-item .bm-folder-icon { color: #64a8ff; font-variation-settings: 'FILL' 1, 'wght' 400; }
.bm-picker-name { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.bm-picker-item .bm-picker-chev { color: var(--vs-text-3); }
.bm-picker-empty { padding: 32px 12px; color: var(--vs-text-3); font-size: 12px; text-align: center; }

/* Toast */
.bm-toast { position: absolute; left: 50%; bottom: 16px; z-index: 70; display: flex; align-items: center; gap: 12px; max-width: calc(100% - 32px); padding: 6px 6px 6px 16px; border-radius: 999px; transform: translateX(-50%); background: var(--vs-menu-bg); -webkit-backdrop-filter: blur(30px) saturate(170%); backdrop-filter: blur(30px) saturate(170%); box-shadow: inset 0 0 0 1px var(--vs-stroke), 0 10px 30px rgba(0, 0, 0, 0.28); font-size: 12.5px; }
.bm-toast span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.bm-toast:not(:has(button)) { padding-right: 16px; }
.bm-toast button { height: 26px; padding: 0 12px; border: 0; border-radius: 999px; background: var(--vs-fill-2); box-shadow: inset 0 0 0 1px var(--vs-stroke); color: var(--vs-text); font-size: 12px; font-weight: 600; cursor: pointer; }
.bm-toast button:hover { background: var(--vs-fill-3); }

/* Narrow windows: an icon rail instead of the sidebar */
@media (max-width: 620px) {
  .bm-side { width: 58px; padding: 10px 8px; }
  .bm-nav { justify-content: center; padding: 6px; }
  .bm-nav-label, .bm-side .bm-count, .bm-side-label > span, .bm-side-hint { display: none; }
  .bm-side-label { justify-content: center; padding: 12px 0 4px; }
  .bm-nav.editing { position: absolute; left: 8px; z-index: 5; width: 200px; }
  .bm-btn-label { display: none; }
  .bm-toolbar .bm-btn { padding: 0 9px; }
  .bm-toolbar .bm-btn .material-symbols-outlined { margin: 0; }
}
`

const run = (body, props) => {
  if (!body) {
    platform.host.openWindow('ui.bookmarks')
    return
  }
  const doc = body.ownerDocument
  const win = doc.defaultView
  props.setTitle('Bookmarks')
  // Spatial glass look, light or dark (Settings › Window Manager › Themes › Mode).
  if (typeof props.setWindowMaterial === 'function') props.setWindowMaterial('glass')
  const sheet = new win.CSSStyleSheet()
  sheet.replaceSync(CSS)
  doc.adoptedStyleSheets = [...(doc.adoptedStyleSheets || []), sheet]
  const appearanceSub = platform.host.appearance$?.subscribe((a) => doc.documentElement.setAttribute('data-appearance', a))
  body.style.cssText = 'margin:0;height:100%;overflow:hidden;'
  const container = doc.createElement('div')
  container.style.cssText = 'height:100%;'
  body.appendChild(container)
  const root = ReactDOM.createRoot(container)
  root.render(React.createElement(App))
  props.setWindowView(true)
  // Room for the groups sidebar and a readable list.
  try {
    const r = props.getBoundingClientRect()
    const vw = platform.window.innerWidth, vh = platform.window.innerHeight
    props.setBoundingClientRect({ left: Math.max(8, Math.min(r.left, vw - 900)), top: Math.max(8, Math.min(r.top, vh - 600)), width: Math.min(880, vw - 16), height: Math.min(580, vh - 16) })
  } catch (_) {}
  props.onDestroy(() => {
    appearanceSub?.unsubscribe()
    setTimeout(() => root.unmount(), 0)
  })
}

platform.host.registerCommand('ui.bookmarks', run, { title: 'Bookmarks', icon: 'bookmarks' })
