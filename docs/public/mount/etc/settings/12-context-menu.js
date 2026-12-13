const React = platform.getService('React')
const ReactDOM = platform.getService('ReactDOM')
const { utils } = platform.getService('settings')
const { fs, FilePicker, origin } = utils

// Settings › Context Menu: a visual editor for /etc/contextmenu.json, the menu
// you get when you right-click the desktop (src/core/layout/index.tsx reads it on
// every right-click). An item is one of:
//   app      { command, window: true, args? }   opens an app window (args: one value)
//   file     { open: "/path" }                   opens it like a double-click in Files
//            { cmd: RUN_SCRIPT, args: [path] }   or runs a script without asking
//   command  { cmd, args? }                      DSL, values only through $args
//            { command, args? }                  or calls a registered command
//   submenu  { type: "submenu", children }       a menu beside this one
//   section  { type: "group", children }         items inline under a heading
//   divider  { type: "divider" }
// plus an optional `icon` (a Material Symbols name). Fields this editor doesn't
// know are kept as they are.

const MENU_FILE = '/etc/contextmenu.json'
const DEFAULT_MENU_URL = `${origin || ''}/public/mount/etc/contextmenu.json`
// Keep in step with MAX_SUBMENU_DEPTH in src/core/layout/contextmenu.tsx: a
// submenu nested deeper than this shows empty on the desktop.
const MAX_SUBMENU_DEPTH = 4
const ICON_NAME = /^[a-z0-9_]{1,40}$/
const RUN_SCRIPT = "service('root', 'exec') ($args[0])"
const SCRIPT_FILE = /\.(js|run)$/i
const FALLBACK_TITLES = ['Explorer', 'Settings', 'Terminal'] // what the desktop shows for an empty menu

const BUILT_IN_APPS = [
  { name: 'Notepad', commandName: 'ui.notepad', icon: 'edit_note' },
  { name: 'Browser', commandName: 'ui.iframe', icon: 'public' },
]

const ICONS = [
  'folder', 'folder_open', 'description', 'article', 'edit_note', 'terminal', 'code', 'data_object',
  'settings', 'tune', 'palette', 'wallpaper', 'keyboard', 'apps', 'widgets', 'dashboard',
  'package_2', 'extension', 'search', 'travel_explore', 'public', 'language', 'link', 'bookmark',
  'star', 'favorite', 'home', 'person', 'group', 'mail', 'chat', 'call',
  'image', 'photo_library', 'movie', 'music_note', 'headphones', 'mic', 'videocam', 'play_arrow',
  'calendar_month', 'schedule', 'alarm', 'timer', 'calculate', 'table_chart', 'bar_chart', 'monitoring',
  'cloud', 'cloud_download', 'download', 'upload', 'sync', 'refresh', 'restart_alt', 'power_settings_new',
  'fullscreen', 'fullscreen_exit', 'open_in_new', 'launch', 'dark_mode', 'light_mode', 'contrast', 'visibility',
  'lock', 'key', 'shield', 'notifications', 'bolt', 'build', 'construction', 'bug_report',
  'computer', 'monitor', 'dns', 'storage', 'memory', 'lan', 'wifi', 'hub',
  'science', 'school', 'work', 'shopping_cart', 'sports_esports', 'map', 'explore', 'rocket_launch',
  'help', 'info', 'add', 'delete', 'content_copy', 'edit', 'check', 'close',
]

const KIND_LABELS = { app: 'App', file: 'File', command: 'Command', submenu: 'Submenu', group: 'Section', divider: 'Divider' }
const KIND_ICONS = { app: 'apps', file: 'description', command: 'code', submenu: 'chevron_right', group: 'segment', divider: 'horizontal_rule' }

// ── Items ────────────────────────────────────────────────────────────────────

let keySeq = 0
const newKey = () => `k${++keySeq}`
const newId = () => `item-${Date.now().toString(36)}${(++keySeq).toString(36)}`
const isContainer = (n) => n.type === 'submenu' || n.type === 'group'
const validIcon = (v) => typeof v === 'string' && ICON_NAME.test(v)

const kindOf = (n) => {
  if (n.type === 'divider' || n.type === 'submenu' || n.type === 'group') return n.type
  if (typeof n.command === 'string' && n.window) return 'app'
  if (typeof n.open === 'string') return 'file'
  if (n.cmd === RUN_SCRIPT && Array.isArray(n.args) && typeof n.args[0] === 'string') return 'file'
  return 'command'
}
const isAction = (n) => ['app', 'file', 'command'].includes(kindOf(n))
const filePathOf = (n) => typeof n.open === 'string' ? n.open : (n.cmd === RUN_SCRIPT && Array.isArray(n.args) ? String(n.args[0] ?? '') : '')
const runsScript = (n) => n.cmd === RUN_SCRIPT
const commandMode = (n) => (typeof n.command === 'string' && !n.window && typeof n.cmd !== 'string') ? 'call' : 'script'

// Parsed JSON → editor nodes (each with a private `_k` key for React and selection).
const normalize = (raw) => {
  if (!Array.isArray(raw)) throw new Error('The menu must be a JSON array of items.')
  let dropped = 0
  const walk = (list) => list.flatMap(item => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) { dropped++; return [] }
    const type = ['action', 'group', 'divider', 'submenu'].includes(item.type) ? item.type : 'action'
    const node = { ...item, type, _k: newKey() }
    node.id = item.id === undefined || item.id === null || item.id === '' ? newId() : String(item.id)
    node.title = type === 'divider' ? (typeof item.title === 'string' ? item.title : '') : String(item.title ?? '')
    if (isContainer(node)) node.children = walk(Array.isArray(item.children) ? item.children : [])
    else delete node.children
    return [node]
  })
  return { items: walk(raw), dropped }
}

const FIELD_ORDER = ['id', 'type', 'title', 'icon', 'command', 'window', 'args', 'open', 'cmd']
const clean = (list) => list.map(n => {
  const out = {}
  for (const k of FIELD_ORDER) if (n[k] !== undefined) out[k] = n[k]
  for (const [k, v] of Object.entries(n)) if (!(k in out) && k !== '_k' && k !== 'children' && v !== undefined) out[k] = v
  if (!out.icon) delete out.icon
  if (Array.isArray(out.args) && !out.args.length) delete out.args
  if (isContainer(n)) out.children = clean(n.children || [])
  return out
})

// One line per item, containers spread over lines: easy to read and to edit by hand.
const formatMenu = (list, pad = '') => {
  if (!list.length) return '[]'
  const ind = pad + '    '
  const fields = (obj) => Object.entries(obj).map(([k, v]) => `${JSON.stringify(k)}: ${JSON.stringify(v)}`).join(', ')
  return '[\n' + list.map(n => {
    if (!Array.isArray(n.children)) return `${ind}{ ${fields(n)} }`
    const { children, ...head } = n
    return `${ind}{\n${ind}    ${fields(head)},\n${ind}    "children": ${formatMenu(children, ind + '    ')}\n${ind}}`
  }).join(',\n') + '\n' + pad + ']'
}
const serialize = (items) => formatMenu(clean(items)) + '\n'

// ── Tree helpers (immutable; a path is a list of child indexes) ────────────

const findPath = (list, key, base = []) => {
  for (let i = 0; i < list.length; i++) {
    const n = list[i]
    if (n._k === key) return [...base, i]
    if (n.children) { const p = findPath(n.children, key, [...base, i]); if (p) return p }
  }
  return null
}
const getAt = (list, path) => {
  let node = null, cur = list
  for (const i of path) { node = cur ? cur[i] : undefined; cur = node && node.children }
  return node || null
}
const updateList = (list, parentPath, fn) => {
  if (!parentPath.length) return fn(list)
  const [i, ...rest] = parentPath
  return list.map((n, j) => j === i ? { ...n, children: updateList(n.children || [], rest, fn) } : n)
}
const updateNode = (list, path, fn) =>
  updateList(list, path.slice(0, -1), l => l.map((n, j) => j === path[path.length - 1] ? fn(n) : n))
const removeAt = (list, path) =>
  [updateList(list, path.slice(0, -1), l => l.filter((_, j) => j !== path[path.length - 1])), getAt(list, path)]
const insertAt = (list, parentPath, index, node) =>
  updateList(list, parentPath, l => [...l.slice(0, index), node, ...l.slice(index)])
const ancestorsOf = (list, path) => path.slice(0, -1).map((_, d) => getAt(list, path.slice(0, d + 1)))
const containsKey = (node, key) => node._k === key || (node.children || []).some(c => containsKey(c, key))
const cloneFresh = (n) => ({ ...n, _k: newKey(), id: newId(), ...(n.children ? { children: n.children.map(cloneFresh) } : {}) })

// Submenu levels: how many submenus a parent sits in (itself included), and how
// many levels of submenus a node brings along (-1: none).
const submenuLevel = (list, parentPath) =>
  parentPath.map((_, d) => getAt(list, parentPath.slice(0, d + 1))).filter(n => n && n.type === 'submenu').length
const submenuDepth = (n) => {
  const inner = Math.max(-1, ...(n.children || []).map(submenuDepth))
  return n.type === 'submenu' ? inner + 1 : inner
}

// Whether `node` may go into the list at parentPath (null parent: the menu itself).
const placementProblem = (list, node, parentPath) => {
  const parent = parentPath.length ? getAt(list, parentPath) : null
  if (parent && containsKey(node, parent._k)) return "An item can't go inside itself."
  if (parent && parent.type === 'group' && !isAction(node)) return 'A section holds only apps, files and commands.'
  const depth = submenuDepth(node)
  if (depth >= 0 && submenuLevel(list, parentPath) + depth >= MAX_SUBMENU_DEPTH) return `Submenus go ${MAX_SUBMENU_DEPTH} levels deep at most.`
  return null
}

// Moves the node with `key` into parentKey's list (null: the menu), before
// `beforeKey` or after `afterKey` (neither: at the end).
const moveNode = (list, key, { parentKey = null, beforeKey = null, afterKey = null }) => {
  const path = findPath(list, key)
  if (!path) return list
  const [without, node] = removeAt(list, path)
  const parentPath = parentKey ? findPath(without, parentKey) : []
  if (!parentPath) return list
  if (placementProblem(without, node, parentPath)) return list
  const siblings = parentPath.length ? (getAt(without, parentPath).children || []) : without
  let index = siblings.length
  if (beforeKey) { const i = siblings.findIndex(n => n._k === beforeKey); if (i >= 0) index = i }
  else if (afterKey) { const i = siblings.findIndex(n => n._k === afterKey); if (i >= 0) index = i + 1 }
  return insertAt(without, parentPath, index, node)
}

// ── What the desktop will do with an item ─────────────────────────────────

const pathExists = (p) => { try { return fs.existsSync(p) } catch (_) { return false } }
const isDirectory = (p) => { try { return fs.statSync(p).isDirectory() } catch (_) { return false } }
let installedApps = []
const commandTitle = (name) => {
  const app = [...installedApps, ...BUILT_IN_APPS].find(a => a.commandName === name)
  if (app) return app.name
  const c = name && platform.host.getCommand(name)
  return (c && c.meta && typeof c.meta.title === 'string' && c.meta.title) || name
}
const baseName = (p) => String(p || '').split('/').filter(Boolean).pop() || p
const iconForPath = (p) => {
  if (isDirectory(p)) return 'folder'
  const ext = (String(p).match(/\.([a-z0-9]+)$/i) || [])[1]?.toLowerCase()
  if (['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'ico', 'bmp'].includes(ext)) return 'image'
  if (['mp3', 'wav', 'ogg', 'm4a', 'flac'].includes(ext)) return 'music_note'
  if (['mp4', 'webm', 'mov'].includes(ext)) return 'movie'
  if (ext === 'html' || ext === 'htm') return 'web'
  if (ext === 'md') return 'article'
  if (ext === 'js' || ext === 'run') return 'code'
  if (ext === 'csv' || ext === 'tsv') return 'table_chart'
  return 'description'
}
const isSystemScriptPath = (p) => SCRIPT_FILE.test(p) && /^\/(bin|usr\/bin|opt\/apps)\//.test(p)

const describeFile = (n) => {
  const p = filePathOf(n)
  if (!p) return 'Opens it the way a double-click in Files does.'
  if (runsScript(n)) return 'Runs the script straight away, without asking. Only use scripts you trust.'
  if (!pathExists(p)) return 'Opens it the way a double-click in Files does.'
  if (isDirectory(p)) return 'Opens the folder in Files.'
  if (isSystemScriptPath(p)) return 'Runs it: a script in a system folder runs when opened.'
  let viewer = ''
  try { viewer = platform.host.getViewerCommand(p) } catch (_) {}
  return viewer ? `Opens in ${commandTitle(viewer)}.` : 'Opens it the way a double-click in Files does.'
}

const scriptError = (source) => {
  try { new Function('service', 'command', '$args', 'platform', `return (async () => {\n${source}\n})();`); return null }
  catch (err) {
    if (err && err.name === 'EvalError') return null // no eval here (CSP): can't check, the desktop will tell
    return err && err.message ? err.message : String(err)
  }
}

const problemsOf = (node, level) => {
  const out = []
  const kind = kindOf(node)
  if (kind !== 'divider' && !String(node.title || '').trim()) out.push('Give it a title.')
  if (node.icon && !validIcon(node.icon)) out.push('The icon must be a Material Symbols name, like "folder".')
  if (kind === 'app') {
    if (!node.command) out.push('Choose an app.')
    else if (!platform.host.getCommand(node.command)) out.push(`"${node.command}" isn't installed, so this item does nothing.`)
  } else if (kind === 'file') {
    const p = filePathOf(node)
    if (!p) out.push('Choose a file or folder.')
    else if (!p.startsWith('/')) out.push('Use a full path, starting with /.')
    else if (!pathExists(p)) out.push(`${p} doesn't exist.`)
  } else if (kind === 'command') {
    if (commandMode(node) === 'call') {
      if (!node.command) out.push('Enter a command name.')
      else if (!platform.host.getCommand(node.command)) out.push(`No command is called "${node.command}".`)
    } else if (!String(node.cmd || '').trim()) {
      out.push('Write the command to run.')
    } else {
      const err = scriptError(node.cmd)
      if (err) out.push(`The command has a syntax error: ${err}`)
    }
  } else if (kind === 'submenu') {
    if (level >= MAX_SUBMENU_DEPTH) out.push(`Too deep: submenus go ${MAX_SUBMENU_DEPTH} levels deep, so this one shows empty.`)
    else if (!(node.children || []).length) out.push('This submenu is empty.')
  } else if (kind === 'group') {
    if (!(node.children || []).length) out.push('This section is empty.')
    if ((node.children || []).some(c => !isAction(c))) out.push('A section shows only apps, files and commands; other items in it are hidden.')
  }
  return out
}

// key → problems, for every item.
const collectProblems = (list) => {
  const map = new Map()
  const walk = (nodes, level) => nodes.forEach(n => {
    const p = problemsOf(n, level)
    if (p.length) map.set(n._k, p)
    if (n.children) walk(n.children, level + (n.type === 'submenu' ? 1 : 0))
  })
  walk(list, 0)
  return map
}

const summaryOf = (n) => {
  const kind = kindOf(n)
  if (kind === 'app') return `App · ${commandTitle(n.command)}`
  if (kind === 'file') return `${runsScript(n) ? 'Script' : 'File'} · ${baseName(filePathOf(n)) || 'none chosen'}`
  if (kind === 'command') return commandMode(n) === 'call' ? `Command · ${n.command}` : 'Command'
  if (kind === 'submenu' || kind === 'group') {
    const count = (n.children || []).length
    return `${KIND_LABELS[kind]} · ${count} ${count === 1 ? 'item' : 'items'}`
  }
  return ''
}

// The item a toolbar "Add" button creates.
const makeItem = (kind) => {
  const base = { _k: newKey(), id: newId() }
  if (kind === 'divider') return { ...base, type: 'divider', title: '' }
  if (kind === 'submenu') return { ...base, type: 'submenu', title: 'New Submenu', icon: 'folder', children: [] }
  if (kind === 'app') return { ...base, type: 'action', title: '', command: '', window: true }
  if (kind === 'file') return { ...base, type: 'action', title: '', open: '' }
  return { ...base, type: 'action', title: 'New Command', icon: 'code', cmd: '' }
}

// Switches an action between app / file / command, dropping the other kinds' fields.
const withKind = (n, kind) => {
  const { command, window: _w, args, open, cmd, ...rest } = n
  if (kind === 'app') return { ...rest, command: '', window: true }
  if (kind === 'file') return { ...rest, open: '' }
  return { ...rest, cmd: '' }
}

const readMenuFile = () => {
  let text = null
  try {
    if (!fs.existsSync(MENU_FILE)) return { items: [], missing: true }
    text = fs.readFileSync(MENU_FILE, 'utf8')
    return { ...normalize(JSON.parse(text)), text }
  } catch (err) {
    return { items: [], text, error: err && err.message ? err.message : String(err) }
  }
}

const listInstalledApps = () => {
  try {
    const list = platform.host.callCommand('pkg.installed-apps')
    if (Array.isArray(list)) {
      return installedApps = list.filter(a => a && typeof a.commandName === 'string' && a.commandName)
        .map(a => ({ name: String(a.name || a.id), commandName: a.commandName, icon: validIcon(a.icon) ? a.icon : 'apps' }))
        .sort((a, b) => a.name.localeCompare(b.name))
    }
  } catch (_) {}
  return []
}

const readSettingsSections = () => {
  let sections = []
  try {
    const sub = platform.host.settingsSections$.subscribe(list => { sections = list })
    sub.unsubscribe()
  } catch (_) {}
  return sections.map(s => ({ name: s.name, title: (s.meta && s.meta.title) || s.name }))
}

// Unsaved work survives switching to another Settings page (the section is
// unmounted, this script isn't re-run), as long as the file hasn't changed since.
let draft = null

// ── Styles ───────────────────────────────────────────────────────────────────

const CSS = `
.cm-page { max-width: 68rem; container: cm / inline-size; }
.cm-page .material-symbols-outlined { font-variation-settings: 'FILL' 0, 'wght' 400; }
.cm-bar {
  position: sticky; top: -2.1rem; z-index: 5;
  display: flex; align-items: center; gap: 0.5rem; flex-wrap: wrap;
  margin: 0 -0.6rem 0.9rem; padding: 0.55rem 0.6rem;
  border-radius: var(--vs-radius-md);
  background: var(--vs-dialog-bg); box-shadow: inset 0 0 0 1px var(--vs-stroke), 0 8px 24px rgba(0,0,0,0.16);
  backdrop-filter: blur(24px) saturate(160%); -webkit-backdrop-filter: blur(24px) saturate(160%);
}
.cm-status { display: flex; align-items: center; gap: 0.4rem; font-size: 0.84rem; color: var(--vs-text-2); margin-right: auto; min-width: 0; }
.cm-status .dot { width: 8px; height: 8px; border-radius: 50%; background: var(--vs-text-3); flex-shrink: 0; }
.cm-status.dirty .dot { background: var(--vs-warning); }
.cm-status.saved .dot { background: var(--vs-on); }
.cm-status-text { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.cm-icon-btn {
  width: 2rem; height: 2rem; border-radius: 50%; border: 0; display: inline-flex; align-items: center; justify-content: center;
  background: transparent; color: var(--vs-text); cursor: pointer; flex-shrink: 0;
}
.cm-icon-btn:hover:not(:disabled) { background: var(--vs-fill-2); }
.cm-icon-btn:disabled { opacity: 0.35; cursor: default; }
.cm-icon-btn .material-symbols-outlined { font-size: 1.2rem; }
.settings-btn.cm-small { padding: 0.38rem 0.85rem; font-size: 0.82rem; }
.settings-btn.cm-danger:hover { background: rgba(255, 69, 58, 0.24); }
.cm-add { display: flex; align-items: center; gap: 0.4rem; flex-wrap: wrap; margin-bottom: 0.35rem; }
.cm-add-label { font-size: 0.84rem; color: var(--vs-text-2); margin-right: 0.15rem; }
.cm-add .settings-btn { display: inline-flex; align-items: center; gap: 0.3rem; padding: 0.38rem 0.8rem 0.38rem 0.6rem; font-size: 0.82rem; }
.cm-add .settings-btn .material-symbols-outlined { font-size: 1.05rem; }
.cm-add-target { font-size: 0.78rem; color: var(--vs-text-3); margin: 0 0 0.9rem; min-height: 1em; }
.cm-banner {
  display: flex; align-items: center; gap: 0.7rem; flex-wrap: wrap; margin-bottom: 0.9rem; padding: 0.75rem 1rem;
  border-radius: var(--vs-radius-md); background: var(--vs-fill); box-shadow: inset 0 0 0 1px var(--vs-stroke); font-size: 0.86rem;
}
.cm-banner.error { box-shadow: inset 0 0 0 1px var(--vs-danger); }
.cm-banner > span { flex: 1; min-width: 12rem; }

.cm-layout { display: grid; grid-template-columns: minmax(0, 1fr); gap: 1rem; align-items: start; }
.cm-preview-col { order: -1; }
@container cm (min-width: 740px) {
  .cm-layout { grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); }
  .cm-preview-col { order: 0; position: sticky; top: 2.4rem; }
  .cm-preview-toggle { display: none; }
}

/* Tree */
.cm-tree { display: flex; flex-direction: column; gap: 4px; }
.cm-children { margin-left: 1.15rem; padding-left: 0.55rem; border-left: 1px solid var(--vs-separator); display: flex; flex-direction: column; gap: 4px; margin-top: 4px; }
.cm-row {
  position: relative; display: flex; align-items: center; gap: 0.45rem; min-height: 2.55rem; padding: 0 0.55rem 0 0.25rem;
  border-radius: var(--vs-radius-sm); background: var(--vs-fill); box-shadow: inset 0 0 0 1px var(--vs-stroke);
  cursor: pointer; user-select: none; outline: none;
}
.cm-row:hover { background: var(--vs-fill-2); }
.cm-node.selected > .cm-row { background: var(--vs-fill-3); box-shadow: inset 0 0 0 1.5px var(--vs-selected-rim); }
.cm-row:focus-visible { box-shadow: inset 0 0 0 2px var(--vs-accent); }
.cm-node.dragging > .cm-row { opacity: 0.45; }
.cm-row.drop-before::before, .cm-row.drop-after::after {
  content: ''; position: absolute; left: 6px; right: 6px; height: 2px; border-radius: 2px; background: var(--vs-accent); pointer-events: none;
}
.cm-row.drop-before::before { top: -4px; }
.cm-row.drop-after::after { bottom: -4px; }
.cm-row.drop-inside { box-shadow: inset 0 0 0 2px var(--vs-accent); }
.cm-grip { font-size: 1.1rem; color: var(--vs-text-3); cursor: grab; }
.cm-caret { width: 1.5rem; height: 1.5rem; border: 0; padding: 0; border-radius: 50%; background: transparent; color: var(--vs-text-2); cursor: pointer; display: inline-flex; align-items: center; justify-content: center; flex-shrink: 0; }
.cm-caret:hover { background: var(--vs-fill-2); }
.cm-caret .material-symbols-outlined { font-size: 1.15rem; }
.cm-caret-space { width: 1.5rem; flex-shrink: 0; }
.cm-row-icon { font-size: 1.15rem; width: 1.3rem; text-align: center; flex-shrink: 0; }
.cm-row-icon.faint { color: var(--vs-text-3); }
.cm-row-title { font-size: 0.9rem; font-weight: 500; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0; }
.cm-row-title.untitled { color: var(--vs-text-3); font-style: italic; font-weight: 400; }
.cm-row-meta { margin-left: auto; padding-left: 0.5rem; font-size: 0.76rem; color: var(--vs-text-3); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; min-width: 0; flex-shrink: 1; }
.cm-row-warn { font-size: 1.05rem; color: var(--vs-warning); flex-shrink: 0; }
.cm-divider-line { flex: 1; height: 1px; background: var(--vs-text-3); opacity: 0.6; margin: 0 0.3rem; }
.cm-empty-drop { font-size: 0.8rem; color: var(--vs-text-3); padding: 0.55rem 0.7rem; border-radius: var(--vs-radius-sm); border: 1px dashed var(--vs-separator); }
.cm-empty-drop.drop-inside { border-color: var(--vs-accent); color: var(--vs-text-2); }
.cm-tree-empty { padding: 1.6rem 1rem; text-align: center; color: var(--vs-text-3); font-size: 0.88rem; border-radius: var(--vs-radius-md); border: 1px dashed var(--vs-separator); }

/* Inspector (opens under the selected row) */
.cm-inspector {
  margin: 4px 0 2px; padding: 0.85rem 0.95rem 0.8rem; border-radius: var(--vs-radius-md);
  background: var(--vs-fill); box-shadow: inset 0 0 0 1px var(--vs-stroke); display: flex; flex-direction: column; gap: 0.75rem;
  cursor: default;
}
.cm-field { display: flex; flex-direction: column; gap: 0.3rem; min-width: 0; flex: 1; }
.cm-field > span { font-size: 0.78rem; font-weight: 600; color: var(--vs-text-2); }
.cm-field input, .cm-field select, .cm-field textarea { width: 100%; box-sizing: border-box; }
.cm-field textarea { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 0.82rem; resize: vertical; min-height: 4.2rem; }
.cm-field-row { display: flex; gap: 0.6rem; align-items: flex-end; flex-wrap: wrap; }
.cm-inline { display: flex; gap: 0.45rem; flex-wrap: wrap; align-items: center; }
.cm-switch { display: flex; align-items: center; gap: 0.6rem; font-size: 0.86rem; cursor: pointer; }
.cm-note { font-size: 0.8rem; color: var(--vs-text-3); line-height: 1.45; margin: 0; }
.cm-note code, .cm-problems code { color: var(--vs-text-2); }
.cm-problems { display: flex; flex-direction: column; gap: 0.25rem; }
.cm-problem { display: flex; gap: 0.4rem; align-items: flex-start; font-size: 0.8rem; color: var(--vs-warning); line-height: 1.35; }
.cm-problem .material-symbols-outlined { font-size: 1rem; }
.cm-actions { display: flex; align-items: center; gap: 0.25rem; flex-wrap: wrap; padding-top: 0.6rem; border-top: 1px solid var(--vs-separator); }
.cm-actions .grow { flex: 1; }
.cm-snippets { display: flex; gap: 0.35rem; flex-wrap: wrap; align-items: center; font-size: 0.78rem; color: var(--vs-text-3); }
.cm-chip { border: 0; border-radius: 999px; padding: 0.22rem 0.65rem; background: var(--vs-fill-2); color: var(--vs-text-2); font: inherit; font-size: 0.76rem; cursor: pointer; }
.cm-chip:hover { background: var(--vs-fill-3); color: var(--vs-text); }
.cm-try-msg { font-size: 0.78rem; color: var(--vs-text-3); }
.cm-try-msg.error { color: var(--vs-danger); }

/* Icon picker */
.cm-icon-field { position: relative; flex: 0 0 auto; }
.cm-icon-trigger {
  display: inline-flex; align-items: center; gap: 0.4rem; height: 2.3rem; padding: 0 0.75rem 0 0.6rem; border: 0; border-radius: var(--vs-radius-sm);
  background: var(--vs-recessed); color: var(--vs-text); font: inherit; font-size: 0.86rem; cursor: pointer; box-shadow: inset 0 1px 2px rgba(0,0,0,0.18);
}
.cm-icon-trigger .material-symbols-outlined { font-size: 1.25rem; }
.cm-icon-trigger .none { color: var(--vs-text-3); }
.cm-icon-pop {
  position: absolute; z-index: 20; top: calc(100% + 6px); left: 0; width: min(22rem, 80vw); padding: 0.7rem;
  border-radius: var(--vs-radius-md); background: var(--vs-menu-bg); box-shadow: 0 18px 50px rgba(0,0,0,0.3), inset 0 0 0 1px var(--vs-stroke);
  backdrop-filter: blur(30px) saturate(170%); -webkit-backdrop-filter: blur(30px) saturate(170%);
}
.cm-icon-pop input { width: 100%; box-sizing: border-box; margin-bottom: 0.55rem; }
.cm-icon-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(2.3rem, 1fr)); gap: 3px; max-height: 12rem; overflow-y: auto; }
.cm-icon-grid button {
  height: 2.3rem; border: 0; border-radius: 10px; background: transparent; color: var(--vs-text); cursor: pointer; display: flex; align-items: center; justify-content: center;
}
.cm-icon-grid button:hover { background: var(--vs-fill-2); }
.cm-icon-grid button.active { background: var(--vs-fill-3); box-shadow: inset 0 0 0 1.5px var(--vs-selected-rim); }
.cm-icon-grid .material-symbols-outlined { font-size: 1.3rem; }
.cm-icon-pop-foot { display: flex; align-items: center; justify-content: space-between; gap: 0.5rem; margin-top: 0.55rem; font-size: 0.76rem; color: var(--vs-text-3); }

/* Preview: the desktop menu's look (src/core/layout/styles/contextmenu.ts, /usr/lib/ui/menuItem.js) */
.cm-preview-head { display: flex; align-items: center; gap: 0.5rem; margin-bottom: 0.45rem; }
.cm-preview-head .title { font-size: 0.9rem; font-weight: 600; }
.cm-preview-head .hint { font-size: 0.76rem; color: var(--vs-text-3); margin-right: auto; }
.cm-stage {
  position: relative; overflow: auto; border-radius: var(--vs-radius-lg); max-height: 26rem;
  background:
    radial-gradient(circle at 18% 22%, rgba(255, 159, 10, 0.55), transparent 42%),
    radial-gradient(circle at 82% 30%, rgba(94, 92, 230, 0.7), transparent 46%),
    radial-gradient(circle at 55% 95%, rgba(48, 209, 88, 0.45), transparent 45%),
    linear-gradient(135deg, #1d2b4a, #3b1f4d);
  box-shadow: inset 0 0 0 1px var(--vs-stroke);
}
:root[data-appearance="light"] .cm-stage {
  background:
    radial-gradient(circle at 18% 22%, rgba(255, 179, 64, 0.55), transparent 42%),
    radial-gradient(circle at 82% 30%, rgba(125, 122, 255, 0.5), transparent 46%),
    radial-gradient(circle at 55% 95%, rgba(52, 199, 89, 0.4), transparent 45%),
    linear-gradient(135deg, #cfe0ff, #f3dcf7);
}
.cm-stage-canvas { position: relative; padding: 14px; min-height: 12rem; box-sizing: border-box; width: max-content; min-width: 100%; }
.cm-p-panel {
  display: flex; flex-direction: column; gap: 1px; box-sizing: border-box; width: calc(15rem + 12px); padding: 6px;
  border-radius: 18px; background: var(--vs-menu-bg); color: var(--vs-text);
  backdrop-filter: blur(30px) saturate(170%); -webkit-backdrop-filter: blur(30px) saturate(170%);
  box-shadow: 0 18px 50px rgba(0, 0, 0, 0.28), inset 0 0 0 1px var(--vs-stroke);
  font-family: var(--vs-font); font-size: 14px;
}
.cm-p-panel.flyout { position: absolute; width: auto; min-width: calc(12rem + 12px); max-width: calc(18rem + 12px); }
.cm-p-item {
  display: flex; align-items: center; gap: 10px; height: 2.4rem; padding: 0 14px; border-radius: 12px; cursor: pointer; flex-shrink: 0;
  white-space: nowrap;
}
.cm-p-item:hover, .cm-p-item.open { background: var(--vs-fill-2); }
.cm-p-item.child { padding-left: 26px; height: 2.5rem; opacity: 0.9; }
.cm-p-item.selected, .cm-p-group.selected, .cm-p-divider.selected { box-shadow: inset 0 0 0 2px var(--vs-accent); }
.cm-p-item.fallback { opacity: 0.45; cursor: default; }
.cm-p-label { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; }
.cm-p-label.untitled { opacity: 0.5; font-style: italic; }
.cm-p-icon { width: 18px; font-size: 18px; line-height: 1; opacity: 0.85; flex-shrink: 0; text-align: center; overflow: hidden; }
.cm-p-chevron { font-size: 18px; opacity: 0.55; margin-right: -4px; }
.cm-p-warn { font-size: 15px; color: var(--vs-warning); }
.cm-p-divider { padding: 4px 0; border-radius: 6px; cursor: pointer; flex-shrink: 0; }
.cm-p-divider > hr { margin: 0 10px; border: none; border-top: 1px solid var(--vs-separator); }
.cm-p-group { padding: 4px 14px 2px; font-size: 10px; text-transform: uppercase; letter-spacing: 0.08em; opacity: 0.45; cursor: pointer; border-radius: 6px; flex-shrink: 0; }
.cm-p-empty { padding: 8px 14px; font-size: 12px; opacity: 0.5; }
.cm-p-note { font-size: 0.76rem; color: var(--vs-text-3); margin-top: 0.45rem; }

.cm-json textarea { width: 100%; box-sizing: border-box; min-height: 22rem; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 0.8rem; line-height: 1.45; resize: vertical; white-space: pre; }
.cm-json-error { color: var(--vs-danger); font-size: 0.82rem; margin-top: 0.4rem; }
.cm-foot { display: flex; gap: 0.5rem; flex-wrap: wrap; align-items: center; margin-top: 1.2rem; }
`

// ── Small components ─────────────────────────────────────────────────────────

const Icon = ({ name, className = '', title }) =>
  <span className={`material-symbols-outlined ${className}`} aria-hidden={title ? undefined : 'true'} title={title}>{name}</span>

const IconButton = ({ icon, title, onClick, disabled, testId }) =>
  <button type="button" className="cm-icon-btn" title={title} aria-label={title} onClick={onClick} disabled={disabled} data-testid={testId}>
    <Icon name={icon} />
  </button>

const Segmented = ({ options, value, onChange, label }) => {
  const index = Math.max(0, options.findIndex(o => o.value === value))
  return (
    <div className="vs-segmented" role="radiogroup" aria-label={label} style={{ '--count': options.length, '--index': index }}>
      <span className="vs-segmented-thumb" />
      {options.map(o => (
        <button key={o.value} type="button" role="radio" aria-checked={o.value === value}
          className={`vs-segment ${o.value === value ? 'active' : ''}`} onClick={() => onChange(o.value)}>
          {o.icon ? <Icon name={o.icon} /> : null}{o.label}
        </button>
      ))}
    </div>
  )
}

const IconPicker = ({ value, onChange }) => {
  const [open, setOpen] = React.useState(false)
  const [query, setQuery] = React.useState('')
  const ref = React.useRef(null)
  React.useEffect(() => {
    if (!open) return
    const onDown = (ev) => { if (ref.current && !ref.current.contains(ev.target)) setOpen(false) }
    const onKey = (ev) => { if (ev.key === 'Escape') { ev.stopPropagation(); setOpen(false) } }
    document.addEventListener('mousedown', onDown)
    document.addEventListener('keydown', onKey, true)
    return () => { document.removeEventListener('mousedown', onDown); document.removeEventListener('keydown', onKey, true) }
  }, [open])
  const q = query.trim().toLowerCase().replace(/[\s-]+/g, '_')
  const shown = q ? ICONS.filter(n => n.includes(q)) : ICONS
  const typed = q && ICON_NAME.test(q) && !ICONS.includes(q) ? q : null
  const pick = (name) => { onChange(name); setOpen(false); setQuery('') }
  return (
    <div className="cm-icon-field" ref={ref}>
      <div className="cm-field">
        <span>Icon</span>
        <button type="button" className="cm-icon-trigger" onClick={() => setOpen(o => !o)} aria-haspopup="dialog" aria-expanded={open} data-testid="cm-icon-trigger">
          {validIcon(value) ? <Icon name={value} /> : <Icon name="block" className="none" />}
          <span>{validIcon(value) ? value : 'None'}</span>
        </button>
      </div>
      {open && (
        <div className="cm-icon-pop" role="dialog" aria-label="Choose an icon">
          <input type="search" autoFocus placeholder="Search icons, or type any Material Symbols name" value={query}
            onChange={e => setQuery(e.target.value)}
            onKeyDown={e => { if (e.key === 'Enter' && (typed || shown[0])) pick(typed || shown[0]) }} />
          <div className="cm-icon-grid">
            {typed && <button type="button" title={typed} onClick={() => pick(typed)}><Icon name={typed} /></button>}
            {shown.map(name => (
              <button key={name} type="button" title={name} data-icon-name={name} className={name === value ? 'active' : ''} onClick={() => pick(name)}>
                <Icon name={name} />
              </button>
            ))}
          </div>
          <div className="cm-icon-pop-foot">
            <span>{typed ? `Press Enter to use "${typed}"` : `${shown.length} icons`}</span>
            <button type="button" className="settings-btn cm-small" onClick={() => pick('')}>No Icon</button>
          </div>
        </div>
      )}
    </div>
  )
}

// One value per line ↔ args array.
const ArgsField = ({ node, update, label, placeholder }) => {
  const text = Array.isArray(node.args) ? node.args.map(String).join('\n') : ''
  return (
    <label className="cm-field">
      <span>{label}</span>
      <textarea rows={2} value={text} placeholder={placeholder} spellCheck={false}
        onChange={e => {
          const lines = e.target.value.split('\n')
          update(n => ({ ...n, args: lines.length === 1 && lines[0] === '' ? undefined : lines }), 'args')
        }} />
    </label>
  )
}

const AppFields = ({ node, update, apps, sections }) => {
  const known = [...apps, ...BUILT_IN_APPS].some(a => a.commandName === node.command)
  const [other, setOther] = React.useState(!!node.command && !known)
  const selectValue = other ? '__other' : (known ? node.command : '')
  const arg = Array.isArray(node.args) && node.args.length ? String(node.args[0]) : ''
  const choose = (value) => {
    if (value === '__other') { setOther(true); return }
    setOther(false)
    const app = [...apps, ...BUILT_IN_APPS].find(a => a.commandName === value)
    update(n => {
      const prevApp = [...apps, ...BUILT_IN_APPS].find(a => a.commandName === n.command)
      const next = { ...n, command: value }
      if (app && (!String(n.title || '').trim() || (prevApp && n.title === prevApp.name))) next.title = app.name
      if (app && (!n.icon || (prevApp && n.icon === prevApp.icon))) next.icon = app.icon
      return next
    })
  }
  const setArg = (value) => update(n => ({ ...n, args: value === '' ? undefined : [value] }), 'arg')
  return (
    <>
      <label className="cm-field">
        <span>App</span>
        <select value={selectValue} onChange={e => choose(e.target.value)} data-testid="cm-app-select">
          <option value="">Choose an app…</option>
          {apps.length ? <optgroup label="Installed apps">
            {apps.map(a => <option key={a.commandName} value={a.commandName}>{a.name}</option>)}
          </optgroup> : null}
          <optgroup label="Built in">
            {BUILT_IN_APPS.map(a => <option key={a.commandName} value={a.commandName}>{a.name}</option>)}
          </optgroup>
          <option value="__other">Other command…</option>
        </select>
      </label>
      {other && (
        <label className="cm-field">
          <span>Command name</span>
          <input type="text" value={node.command || ''} placeholder="ui.my-app" spellCheck={false}
            onChange={e => update(n => ({ ...n, command: e.target.value.trim() }), 'command')} />
        </label>
      )}
      {node.command === 'ui.settings' ? (
        <label className="cm-field">
          <span>Open at</span>
          <select value={arg} onChange={e => setArg(e.target.value)}>
            <option value="">The first page</option>
            {sections.map(s => <option key={s.name} value={s.name}>{s.title}</option>)}
            {arg && !sections.some(s => s.name === arg) ? <option value={arg}>{arg}</option> : null}
          </select>
        </label>
      ) : (
        <label className="cm-field">
          <span>Open with (optional)</span>
          <input type="text" value={arg} spellCheck={false}
            placeholder={node.command === 'ui.iframe' ? 'https://example.com or /home/user1/page.html' : 'A file path or value for the app'}
            onChange={e => setArg(e.target.value)} />
        </label>
      )}
    </>
  )
}

const FileFields = ({ node, update, onBrowse }) => {
  const path = filePathOf(node)
  const run = runsScript(node)
  const setPath = (p, opts = {}) => update(n => {
    const next = runsScript(n) && SCRIPT_FILE.test(p) ? { ...n, args: [p] } : (() => { const { cmd, args, ...rest } = n; return { ...rest, open: p } })()
    if (opts.fromPicker) {
      if (!String(n.title || '').trim()) next.title = baseName(p)
      if (!n.icon) next.icon = iconForPath(p)
    }
    return next
  }, opts.fromPicker ? null : 'path')
  React.useEffect(() => { onBrowse.current = (p) => setPath(p, { fromPicker: true }) })
  const setRun = (on) => update(n => {
    const p = filePathOf(n)
    const { open, cmd, args, ...rest } = n
    return on ? { ...rest, cmd: RUN_SCRIPT, args: [p] } : { ...rest, open: p }
  })
  return (
    <>
      <label className="cm-field">
        <span>File or folder</span>
        <input type="text" value={path} placeholder="/home/user1/notes.txt" spellCheck={false} data-testid="cm-path"
          onChange={e => setPath(e.target.value)} />
      </label>
      <div className="cm-inline">
        <button type="button" className="settings-btn cm-small" onClick={() => onBrowse.pick('file', path)}>Choose File…</button>
        <button type="button" className="settings-btn cm-small" onClick={() => onBrowse.pick('folder', path)}>Choose Folder…</button>
      </div>
      {SCRIPT_FILE.test(path) && !isSystemScriptPath(path) && (
        <label className="cm-switch">
          <input type="checkbox" checked={run} onChange={e => setRun(e.target.checked)} data-testid="cm-run-script" />
          <span>Run the script instead of opening it</span>
        </label>
      )}
      <p className="cm-note">{describeFile(node)}</p>
    </>
  )
}

const SNIPPETS = [
  { label: 'Open an app', cmd: "service('001-core.layout', 'open-window') (command('ui.terminal'))" },
  { label: 'Run a script', cmd: "service('root', 'exec') ('/usr/bin/fullscreen.js')" },
  { label: 'Use $args', cmd: "service('001-core.layout', 'open-window') (command('ui.iframe'), $args[0])" },
]

const CommandFields = ({ node, update }) => {
  const mode = commandMode(node)
  const setMode = (m) => update(n => {
    const { command, window: _w, cmd, ...rest } = n
    return m === 'call' ? { ...rest, command: command || '' } : { ...rest, cmd: cmd || '' }
  })
  return (
    <>
      <Segmented label="Command type" value={mode} onChange={setMode}
        options={[{ value: 'script', label: 'Script' }, { value: 'call', label: 'Call a Command' }]} />
      {mode === 'script' ? (
        <>
          <label className="cm-field">
            <span>Script</span>
            <textarea rows={3} value={node.cmd || ''} spellCheck={false} data-testid="cm-cmd"
              placeholder="service('001-core.layout', 'open-window') (command('ui.terminal'))"
              onChange={e => update(n => ({ ...n, cmd: e.target.value }), 'cmd')} />
          </label>
          <div className="cm-snippets">
            <span>Examples:</span>
            {SNIPPETS.map(s => <button key={s.label} type="button" className="cm-chip" onClick={() => update(n => ({ ...n, cmd: s.cmd }))}>{s.label}</button>)}
          </div>
          <p className="cm-note">
            The script can use <code>service(module, name)</code>, <code>command(name)</code> and <code>$args</code>.
            Put values in Arguments and read them as <code>$args[0]</code>, <code>$args[1]</code>…
          </p>
        </>
      ) : (
        <label className="cm-field">
          <span>Command name</span>
          <input type="text" value={node.command || ''} placeholder="set-appearance-mode" spellCheck={false}
            onChange={e => update(n => ({ ...n, command: e.target.value.trim() }), 'command')} />
        </label>
      )}
      <ArgsField node={node} update={update} label="Arguments (optional, one per line)" placeholder={mode === 'call' ? 'dark' : '/home/user1/index.html'} />
    </>
  )
}

// ── The tree ────────────────────────────────────────────────────────────────

const TreeNode = ({ node, ctx, level }) => {
  const selected = ctx.selectedKey === node._k
  const kind = kindOf(node)
  const container = isContainer(node)
  const collapsed = container && ctx.collapsed.has(node._k)
  const problems = ctx.problems.get(node._k)
  const drop = ctx.drop && ctx.drop.key === node._k ? ctx.drop.pos : null
  const childLevel = level + (node.type === 'submenu' ? 1 : 0)
  return (
    <div className={`cm-node ${selected ? 'selected' : ''} ${ctx.dragKey === node._k ? 'dragging' : ''}`} data-key={node._k} role="treeitem"
      aria-selected={selected} aria-expanded={container ? !collapsed : undefined}>
      <div className={`cm-row ${drop ? 'drop-' + drop : ''}`} tabIndex={0} draggable
        onClick={() => ctx.select(selected ? null : node._k)}
        onKeyDown={e => ctx.onRowKey(e, node)}
        onDragStart={e => ctx.onDragStart(e, node)}
        onDragEnd={ctx.onDragEnd}
        onDragOver={e => ctx.onDragOver(e, node)}
        onDrop={e => ctx.onDrop(e)}
        data-testid="cm-row">
        <Icon name="drag_indicator" className="cm-grip" />
        {container
          ? <button type="button" className="cm-caret" aria-label={collapsed ? 'Expand' : 'Collapse'}
              onClick={e => { e.stopPropagation(); ctx.toggleCollapse(node._k) }}>
              <Icon name={collapsed ? 'chevron_right' : 'expand_more'} />
            </button>
          : <span className="cm-caret-space" />}
        {kind === 'divider' ? (
          <>
            <span className="cm-divider-line" />
            <span className="cm-row-meta" style={{ marginLeft: 0 }}>Divider</span>
          </>
        ) : (
          <>
            <Icon name={validIcon(node.icon) ? node.icon : KIND_ICONS[kind]} className={`cm-row-icon ${validIcon(node.icon) ? '' : 'faint'}`} />
            <span className={`cm-row-title ${String(node.title || '').trim() ? '' : 'untitled'}`}>{String(node.title || '').trim() || 'Untitled'}</span>
            <span className="cm-row-meta">{summaryOf(node)}</span>
          </>
        )}
        {problems ? <Icon name="warning" className="cm-row-warn" title={problems.join(' ')} /> : null}
      </div>
      {selected && <Inspector node={node} ctx={ctx} level={level} problems={problems || []} />}
      {container && !collapsed && (
        <div className="cm-children" role="group">
          {(node.children || []).map(child => <TreeNode key={child._k} node={child} ctx={ctx} level={childLevel} />)}
          {!(node.children || []).length && (
            <div className={`cm-empty-drop ${ctx.drop && ctx.drop.key === node._k && ctx.drop.pos === 'inside' ? 'drop-inside' : ''}`}
              onDragOver={e => ctx.onDragOver(e, node, 'inside')} onDrop={e => ctx.onDrop(e)}>
              Empty {node.type === 'group' ? 'section' : 'submenu'}: drag items here, or select it and use Add.
            </div>
          )}
        </div>
      )}
    </div>
  )
}

const Inspector = ({ node, ctx, level, problems }) => {
  const kind = kindOf(node)
  const path = findPath(ctx.items, node._k) || []
  const parentPath = path.slice(0, -1)
  const siblings = parentPath.length ? (getAt(ctx.items, parentPath).children || []) : ctx.items
  const index = path[path.length - 1]
  const prev = siblings[index - 1]
  const parent = parentPath.length ? getAt(ctx.items, parentPath) : null
  const grandParentPath = parentPath.slice(0, -1)
  const canIndent = prev && isContainer(prev) && !placementProblem(ctx.items, node, [...parentPath, index - 1])
  const canOutdent = parent && !placementProblem(removeAt(ctx.items, path)[0], node, grandParentPath)
  const update = (fn, field) => ctx.updateNode(node._k, fn, field)
  const [tryMsg, setTryMsg] = React.useState(null)
  React.useEffect(() => setTryMsg(null), [node._k])

  const tryIt = () => {
    try {
      const result = ctx.runItem(node)
      if (result && typeof result.catch === 'function') result.catch(err => setTryMsg({ error: true, text: String(err && err.message || err) }))
      setTryMsg({ error: false, text: 'Done. Look for the window it opened.' })
    } catch (err) {
      setTryMsg({ error: true, text: String(err && err.message || err) })
    }
  }

  return (
    <div className="cm-inspector" data-testid="cm-inspector">
      {kind !== 'divider' && (
        <div className="cm-field-row">
          <label className="cm-field" style={{ minWidth: '10rem' }}>
            <span>Title</span>
            <input type="text" value={node.title || ''} placeholder="Shown in the menu" data-testid="cm-title"
              autoFocus={ctx.focusTitleKey === node._k}
              onChange={e => update(n => ({ ...n, title: e.target.value }), 'title')} />
          </label>
          {kind !== 'group' && <IconPicker value={node.icon || ''} onChange={icon => update(n => ({ ...n, icon: icon || undefined }))} />}
        </div>
      )}

      {isAction(node) && (
        <Segmented label="What it does" value={kind} onChange={k => k !== kind && update(n => withKind(n, k))}
          options={[{ value: 'app', label: 'App', icon: 'apps' }, { value: 'file', label: 'File', icon: 'description' }, { value: 'command', label: 'Command', icon: 'code' }]} />
      )}
      {kind === 'app' && <AppFields key={node._k} node={node} update={update} apps={ctx.apps} sections={ctx.sections} />}
      {kind === 'file' && <FileFields node={node} update={update} onBrowse={ctx.browse} />}
      {kind === 'command' && <CommandFields node={node} update={update} />}
      {(kind === 'submenu' || kind === 'group') && (
        <>
          <Segmented label="Show its items" value={kind}
            onChange={k => {
              if (k === kind) return
              if (k === 'group' && (node.children || []).some(c => !isAction(c))) { ctx.flash('A section can hold only apps, files and commands. Move the other items out first.'); return }
              if (k === 'group' && parent && parent.type === 'group') return
              update(n => ({ ...n, type: k }))
            }}
            options={[{ value: 'submenu', label: 'As a Submenu', icon: 'chevron_right' }, { value: 'group', label: 'As a Section', icon: 'segment' }]} />
          <p className="cm-note">{kind === 'submenu'
            ? 'Its items open in a second menu when you point at it.'
            : 'Its items show in this menu, under the title as a small heading. A section holds only apps, files and commands.'}</p>
        </>
      )}
      {kind === 'divider' && <p className="cm-note">A line that separates the items above it from the ones below.</p>}

      {problems.length ? (
        <div className="cm-problems">
          {problems.map(p => <div key={p} className="cm-problem"><Icon name="warning" /><span>{p}</span></div>)}
        </div>
      ) : null}

      <div className="cm-actions">
        <IconButton icon="arrow_upward" title="Move up" disabled={index === 0} onClick={() => ctx.moveBy(node, -1)} />
        <IconButton icon="arrow_downward" title="Move down" disabled={index === siblings.length - 1} onClick={() => ctx.moveBy(node, 1)} />
        <IconButton icon="subdirectory_arrow_right" title={canIndent ? `Move into "${prev.title || 'Untitled'}"` : 'Move into the submenu above (there is none)'}
          disabled={!canIndent} onClick={() => ctx.move(node, { parentKey: prev._k })} testId="cm-indent" />
        <IconButton icon="subdirectory_arrow_left" title={parent ? `Move out of "${parent.title || 'Untitled'}"` : 'Move out (already at the top)'}
          disabled={!canOutdent} onClick={() => ctx.move(node, { parentKey: grandParentPath.length ? getAt(ctx.items, grandParentPath)._k : null, afterKey: parent._k })} testId="cm-outdent" />
        <span className="grow" />
        {isAction(node) && <button type="button" className="settings-btn cm-small" onClick={tryIt} disabled={problems.length > 0}>Try It</button>}
        <button type="button" className="settings-btn cm-small" onClick={() => ctx.duplicate(node)}>Duplicate</button>
        <button type="button" className="settings-btn cm-small cm-danger" onClick={() => ctx.remove(node)} data-testid="cm-delete">Delete</button>
      </div>
      {tryMsg && <div className={`cm-try-msg ${tryMsg.error ? 'error' : ''}`}>{tryMsg.text}</div>}
    </div>
  )
}

// ── The preview ─────────────────────────────────────────────────────────────

const PreviewItems = ({ list, level, pv }) => {
  const iconSpace = list.some(n => n.type !== 'divider' && n.type !== 'group' && validIcon(n.icon))
  const sel = (n) => pv.selectedKey === n._k ? ' selected' : ''
  return list.map(n => {
    const click = (e) => { e.stopPropagation(); pv.select(n._k) }
    if (n.type === 'divider') {
      return <div key={n._k} className={`cm-p-divider${sel(n)}`} data-row-key={n._k} onClick={click} onMouseEnter={() => pv.hover(level, null)}><hr /></div>
    }
    if (n.type === 'group') {
      const children = (n.children || []).filter(isAction)
      const childIcons = children.some(c => validIcon(c.icon))
      return (
        <React.Fragment key={n._k}>
          <div className={`cm-p-group${sel(n)}`} data-row-key={n._k} onClick={click} onMouseEnter={() => pv.hover(level, null)}>{n.title}</div>
          {children.map(c => (
            <div key={c._k} className={`cm-p-item child${sel(c)}`} data-row-key={c._k} onClick={e => { e.stopPropagation(); pv.select(c._k) }} onMouseEnter={() => pv.hover(level, null)}>
              {childIcons ? <span className="cm-p-icon material-symbols-outlined">{validIcon(c.icon) ? c.icon : ''}</span> : null}
              <span className={`cm-p-label ${String(c.title || '').trim() ? '' : 'untitled'}`}>{String(c.title || '').trim() || 'Untitled'}</span>
              {pv.problems.has(c._k) ? <span className="cm-p-warn material-symbols-outlined">warning</span> : null}
            </div>
          ))}
        </React.Fragment>
      )
    }
    const submenu = n.type === 'submenu'
    const open = submenu && pv.openKeys[level] === n._k
    return (
      <div key={n._k} className={`cm-p-item${open ? ' open' : ''}${sel(n)}`} data-row-key={n._k} onClick={click}
        onMouseEnter={() => pv.hover(level, submenu ? n._k : null)} data-testid="cm-preview-item">
        {iconSpace ? <span className="cm-p-icon material-symbols-outlined">{validIcon(n.icon) ? n.icon : ''}</span> : null}
        <span className={`cm-p-label ${String(n.title || '').trim() ? '' : 'untitled'}`}>{String(n.title || '').trim() || 'Untitled'}</span>
        {pv.problems.has(n._k) ? <span className="cm-p-warn material-symbols-outlined">warning</span> : null}
        {submenu ? <span className="cm-p-chevron material-symbols-outlined">chevron_right</span> : null}
      </div>
    )
  })
}

const Preview = ({ items, selectedKey, select, problems }) => {
  const [hoverKeys, setHoverKeys] = React.useState(null)
  const [hidden, setHidden] = React.useState(false)
  const canvasRef = React.useRef(null)
  const hoverTimer = React.useRef(null)
  React.useEffect(() => () => clearTimeout(hoverTimer.current), [])

  // Submenus open in the preview: the ones the pointer opened, else the ones
  // holding the selected item (and the selected submenu itself).
  const selectionKeys = React.useMemo(() => {
    const path = selectedKey ? findPath(items, selectedKey) : null
    if (!path) return []
    const chain = [...ancestorsOf(items, path), getAt(items, path)]
    const keys = []
    for (const n of chain) {
      if (n.type === 'submenu') keys.push(n._k)
      else if (n.type === 'group') continue
      else break
    }
    return keys
  }, [items, selectedKey])
  const openKeys = (hoverKeys || selectionKeys).filter(k => findPath(items, k))

  // Levels follow the desktop: a submenu nested deeper than MAX_SUBMENU_DEPTH shows empty.
  const flyouts = []
  let list = items
  for (let i = 0; i < openKeys.length; i++) {
    const node = list.flatMap(n => n.type === 'group' ? [] : [n]).find(n => n._k === openKeys[i])
    if (!node) break
    flyouts.push({ key: node._k, children: i < MAX_SUBMENU_DEPTH ? (node.children || []) : [] })
    list = node.children || []
  }

  const hover = (level, key) => {
    clearTimeout(hoverTimer.current)
    hoverTimer.current = setTimeout(() => {
      const base = openKeys.slice(0, level)
      setHoverKeys(key ? [...base, key] : base)
    }, key ? 60 : 200)
  }

  // Place each submenu beside its row, like the desktop does, and grow the
  // canvas so the whole cascade can be scrolled to.
  React.useLayoutEffect(() => {
    const canvas = canvasRef.current
    if (!canvas) return
    const c = canvas.getBoundingClientRect()
    let maxRight = 0, maxBottom = 0
    canvas.querySelectorAll('.cm-p-panel').forEach(el => {
      const key = el.getAttribute('data-flyout-for')
      if (key) {
        const row = canvas.querySelector(`[data-row-key="${key}"]`)
        const panel = row && row.closest('.cm-p-panel')
        if (row && panel) {
          const r = row.getBoundingClientRect(), p = panel.getBoundingClientRect()
          el.style.left = `${p.right - c.left + 4}px`
          el.style.top = `${Math.max(0, r.top - c.top - 6)}px`
          el.style.visibility = ''
        }
      }
      maxRight = Math.max(maxRight, el.offsetLeft + el.offsetWidth)
      maxBottom = Math.max(maxBottom, el.offsetTop + el.offsetHeight)
    })
    canvas.style.width = `${maxRight + 14}px`
    canvas.style.height = `${maxBottom + 14}px`
  })

  const pv = { selectedKey, select, hover, openKeys, problems }
  return (
    <div className="cm-preview" data-testid="cm-preview">
      <div className="cm-preview-head">
        <span className="title">Preview</span>
        <span className="hint">Point at a submenu to open it. Click an item to edit it.</span>
        <button type="button" className="settings-btn cm-small cm-preview-toggle" onClick={() => setHidden(h => !h)}>{hidden ? 'Show' : 'Hide'}</button>
      </div>
      {!hidden && (
        <div className="cm-stage" onMouseLeave={() => { clearTimeout(hoverTimer.current); setHoverKeys(null) }}>
          <div className="cm-stage-canvas" ref={canvasRef}>
            <div className="cm-p-panel" data-testid="cm-preview-menu">
              {items.length
                ? <PreviewItems list={items} level={0} pv={pv} />
                : FALLBACK_TITLES.map(t => <div key={t} className="cm-p-item fallback"><span className="cm-p-label">{t}</span></div>)}
            </div>
            {flyouts.map((f, i) => (
              <div key={f.key} className="cm-p-panel flyout" data-flyout-for={f.key} style={{ visibility: 'hidden' }} data-testid="cm-preview-flyout">
                {f.children.length ? <PreviewItems list={f.children} level={i + 1} pv={pv} /> : <div className="cm-p-empty">Empty</div>}
              </div>
            ))}
          </div>
        </div>
      )}
      {!items.length && <div className="cm-p-note">With no items, the desktop shows its built-in menu: Explorer, Settings and Terminal.</div>}
    </div>
  )
}

// ── The page ────────────────────────────────────────────────────────────────

const ContextMenuEditor = () => {
  const initial = React.useMemo(() => {
    const file = readMenuFile()
    if (draft && draft.fileText === (file.text ?? null)) return { ...draft, file }
    return { items: file.items, baseline: file.error ? null : serialize(file.items), fileText: file.text ?? null, file }
  }, [])
  const [items, setItems] = React.useState(initial.items)
  const [baseline, setBaseline] = React.useState(initial.baseline)
  const [fileText, setFileText] = React.useState(initial.fileText)
  const [selectedKey, setSelectedKey] = React.useState(initial.selectedKey || null)
  const [collapsed, setCollapsed] = React.useState(() => new Set(initial.collapsed || []))
  const [history, setHistory] = React.useState(initial.history || { past: [], future: [] })
  const [banner, setBanner] = React.useState(() => {
    const f = initial.file
    if (f.error) return { error: true, text: `${MENU_FILE} isn't valid (${f.error}), so the desktop shows its built-in menu.` }
    if (f.missing) return { error: false, text: `There's no ${MENU_FILE} yet, so the desktop shows its built-in menu.` }
    if (f.dropped) return { error: false, text: `${f.dropped} entr${f.dropped === 1 ? 'y' : 'ies'} in the file weren't menu items and will be left out when you save.` }
    return null
  })
  const [status, setStatus] = React.useState(null)
  const [jsonMode, setJsonMode] = React.useState(false)
  const [jsonText, setJsonText] = React.useState('')
  const [jsonError, setJsonError] = React.useState(null)
  const [picker, setPicker] = React.useState(null)
  const [drop, setDrop] = React.useState(null)
  const [dragKey, setDragKey] = React.useState(null)
  const [focusTitleKey, setFocusTitleKey] = React.useState(null)
  const lastEdit = React.useRef({ tag: null, at: 0 })
  const browse = React.useRef(null)
  const statusTimer = React.useRef(null)

  const apps = React.useMemo(listInstalledApps, [])
  const sections = React.useMemo(readSettingsSections, [])
  const text = React.useMemo(() => serialize(items), [items])
  const dirty = baseline === null ? items.length > 0 || fileText !== null : text !== baseline
  const problems = React.useMemo(() => collectProblems(items), [items])

  // Keep unsaved work for when this page is opened again.
  React.useEffect(() => {
    draft = dirty ? { items, baseline, fileText, selectedKey, collapsed: [...collapsed], history } : null
  })
  React.useEffect(() => () => clearTimeout(statusTimer.current), [])

  const flash = (msg, kind = 'info') => {
    setStatus({ text: msg, kind })
    clearTimeout(statusTimer.current)
    statusTimer.current = setTimeout(() => setStatus(null), 4000)
  }

  // Every change goes through here, for undo. Typing into one field counts as one step.
  const commit = (next, tag = null) => {
    if (next === items) return
    const now = Date.now()
    const merge = tag && lastEdit.current.tag === tag && now - lastEdit.current.at < 1200
    lastEdit.current = { tag, at: now }
    if (!merge) setHistory(h => ({ past: [...h.past.slice(-99), items], future: [] }))
    setItems(next)
  }
  const undo = () => {
    if (!history.past.length) return
    const prev = history.past[history.past.length - 1]
    setHistory(h => ({ past: h.past.slice(0, -1), future: [items, ...h.future] }))
    lastEdit.current = { tag: null, at: 0 }
    setItems(prev)
  }
  const redo = () => {
    if (!history.future.length) return
    const next = history.future[0]
    setHistory(h => ({ past: [...h.past, items], future: h.future.slice(1) }))
    lastEdit.current = { tag: null, at: 0 }
    setItems(next)
  }

  const select = (key) => {
    setSelectedKey(key)
    setFocusTitleKey(null)
    if (!key) return
    // Make sure it's visible: expand the containers it's in, then scroll to it.
    const path = findPath(items, key)
    if (path) {
      const parents = ancestorsOf(items, path).map(n => n._k)
      if (parents.some(k => collapsed.has(k))) setCollapsed(s => { const n = new Set(s); parents.forEach(k => n.delete(k)); return n })
    }
    setTimeout(() => {
      const el = document.querySelector(`.cm-node[data-key="${key}"] > .cm-row`)
      if (el && el.scrollIntoView) el.scrollIntoView({ block: 'nearest', behavior: 'smooth' })
    }, 30)
  }

  // Where Add puts a new item: into the selected submenu/section, else after the selected item.
  const addTarget = () => {
    const path = selectedKey ? findPath(items, selectedKey) : null
    if (!path) return { parentPath: [], index: items.length, label: 'the end of the menu' }
    const node = getAt(items, path)
    if (isContainer(node) && !collapsed.has(node._k)) return { parentPath: path, index: (node.children || []).length, label: `"${node.title || 'Untitled'}"` }
    const parentPath = path.slice(0, -1)
    const parent = parentPath.length ? getAt(items, parentPath) : null
    return { parentPath, index: path[path.length - 1] + 1, label: parent ? `"${parent.title || 'Untitled'}", after "${node.title || KIND_LABELS[kindOf(node)]}"` : `after "${node.title || KIND_LABELS[kindOf(node)]}"` }
  }
  const add = (kind) => {
    const node = makeItem(kind)
    let { parentPath, index } = addTarget()
    let problem = placementProblem(items, node, parentPath)
    if (problem) {
      // Doesn't fit there (e.g. a divider into a section): put it after that container instead.
      while (problem && parentPath.length) {
        index = parentPath[parentPath.length - 1] + 1
        parentPath = parentPath.slice(0, -1)
        problem = placementProblem(items, node, parentPath)
      }
      if (problem) { flash(problem, 'error'); return }
    }
    commit(insertAt(items, parentPath, index, node))
    setSelectedKey(node._k)
    setFocusTitleKey(kind === 'divider' ? null : node._k)
    setTimeout(() => {
      const el = document.querySelector(`.cm-node[data-key="${node._k}"] > .cm-row`)
      if (el && el.scrollIntoView) el.scrollIntoView({ block: 'nearest', behavior: 'smooth' })
    }, 30)
  }

  const updateNodeByKey = (key, fn, field) => {
    const path = findPath(items, key)
    if (!path) return
    commit(updateNode(items, path, fn), field ? `${field}:${key}` : null)
  }
  const move = (node, dest) => {
    const next = moveNode(items, node._k, dest)
    if (next === items) { flash("It can't go there.", 'error'); return }
    commit(next)
    if (dest.parentKey) setCollapsed(s => { if (!s.has(dest.parentKey)) return s; const n = new Set(s); n.delete(dest.parentKey); return n })
  }
  const moveBy = (node, delta) => {
    const path = findPath(items, node._k)
    if (!path) return
    const parentPath = path.slice(0, -1)
    const siblings = parentPath.length ? getAt(items, parentPath).children : items
    const i = path[path.length - 1] + delta
    if (i < 0 || i >= siblings.length) return
    const [without, removed] = removeAt(items, path)
    commit(insertAt(without, parentPath, i, removed))
  }
  const duplicate = (node) => {
    const path = findPath(items, node._k)
    if (!path) return
    const copy = cloneFresh(node)
    if (copy.title) copy.title = `${copy.title} copy`
    commit(insertAt(items, path.slice(0, -1), path[path.length - 1] + 1, copy))
    setSelectedKey(copy._k)
  }
  const remove = (node) => {
    const path = findPath(items, node._k)
    if (!path) return
    const [without] = removeAt(items, path)
    commit(without)
    const parentPath = path.slice(0, -1)
    const siblings = parentPath.length ? (getAt(without, parentPath).children || []) : without
    const next = siblings[Math.min(path[path.length - 1], siblings.length - 1)] || (parentPath.length ? getAt(without, parentPath) : null)
    setSelectedKey(next ? next._k : null)
    const count = isContainer(node) ? (node.children || []).length : 0
    flash(`Deleted "${node.title || KIND_LABELS[kindOf(node)]}"${count ? ` and the ${count} item${count === 1 ? '' : 's'} in it` : ''}. Undo brings it back.`)
  }
  const toggleCollapse = (key) => setCollapsed(s => { const n = new Set(s); n.has(key) ? n.delete(key) : n.add(key); return n })

  // Runs an item the way the desktop would (contextmenu.tsx runContextMenuItem).
  const runItem = (n) => {
    const args = Array.isArray(n.args) ? n.args : []
    if (typeof n.command === 'string' && n.command) {
      return n.window ? platform.host.openWindow(n.command, ...args) : platform.host.callCommand(n.command, ...args)
    }
    if (typeof n.open === 'string' && n.open) return platform.host.exec(platform, n.open)
    if (typeof n.cmd === 'string' && n.cmd) return platform.host.execCommand(n.cmd, platform, ...args)
  }

  // Drag and drop: before / after a row, or into a submenu or section.
  // The drag and its target live in refs too: drop can fire before React has
  // re-rendered after the last dragover, so state would be one step behind.
  const dragRef = React.useRef(null)
  const dropRef = React.useRef(null)
  const showDrop = (value) => {
    const prev = dropRef.current
    dropRef.current = value
    if ((prev && prev.key) !== (value && value.key) || (prev && prev.pos) !== (value && value.pos)) setDrop(value)
  }
  const onDragStart = (e, node) => {
    dragRef.current = node._k
    setDragKey(node._k)
    e.dataTransfer.effectAllowed = 'move'
    try { e.dataTransfer.setData('text/x-wos-menu-item', node._k); e.dataTransfer.setData('text/plain', node.title || '') } catch (_) {}
  }
  const onDragEnd = () => { dragRef.current = null; setDragKey(null); showDrop(null) }
  const destFor = (target, pos) => {
    if (pos === 'inside') return { parentKey: target._k }
    const path = findPath(items, target._k)
    const parentPath = path.slice(0, -1)
    const parentKey = parentPath.length ? getAt(items, parentPath)._k : null
    return pos === 'before' ? { parentKey, beforeKey: target._k } : { parentKey, afterKey: target._k }
  }
  const onDragOver = (e, target, forced) => {
    const key = dragRef.current
    if (!key) return
    e.stopPropagation()
    let pos = forced
    if (!pos) {
      const r = e.currentTarget.getBoundingClientRect()
      const y = (e.clientY - r.top) / r.height
      if (!isContainer(target)) pos = y < 0.5 ? 'before' : 'after'
      else if (y < 0.3) pos = 'before'
      else if (y > 0.7 && (collapsed.has(target._k) || !(target.children || []).length)) pos = 'after'
      else pos = 'inside'
    }
    // moveNode hands back the same list when the move isn't allowed.
    if (key === target._k || moveNode(items, key, destFor(target, pos)) === items) { showDrop(null); return }
    e.preventDefault()
    e.dataTransfer.dropEffect = 'move'
    showDrop({ key: target._k, pos })
  }
  const onDrop = (e) => {
    e.preventDefault()
    e.stopPropagation()
    const key = dragRef.current
    const d = dropRef.current
    onDragEnd()
    if (!key || !d) return
    const target = getAt(items, findPath(items, d.key) || [])
    if (!target) return
    const node = getAt(items, findPath(items, key) || [])
    if (!node) return
    move(node, destFor(target, d.pos))
    setSelectedKey(key)
  }

  const onRowKey = (e, node) => {
    if (e.target !== e.currentTarget) return
    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); select(selectedKey === node._k ? null : node._k) }
    else if ((e.key === 'Delete' || e.key === 'Backspace') && selectedKey === node._k) { e.preventDefault(); remove(node) }
    else if (e.altKey && e.key === 'ArrowUp') { e.preventDefault(); moveBy(node, -1) }
    else if (e.altKey && e.key === 'ArrowDown') { e.preventDefault(); moveBy(node, 1) }
    else if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
      e.preventDefault()
      const rows = [...document.querySelectorAll('.cm-tree .cm-row')]
      const i = rows.indexOf(e.currentTarget)
      const next = rows[i + (e.key === 'ArrowUp' ? -1 : 1)]
      if (next) next.focus()
    }
  }

  const save = () => {
    let toWrite = text
    if (jsonMode) {
      const next = applyJson()
      if (!next) return
      toWrite = serialize(next)
    }
    try {
      fs.writeFileSync(MENU_FILE, toWrite)
      setBaseline(toWrite)
      setFileText(toWrite)
      setBanner(null)
      draft = null
      flash('Saved. Right-click the desktop to use it.', 'saved')
    } catch (err) {
      flash(`Couldn't save: ${err && err.message ? err.message : err}`, 'error')
    }
  }
  const revert = () => {
    const file = readMenuFile()
    commit(file.items)
    setBaseline(file.error ? null : serialize(file.items))
    setFileText(file.text ?? null)
    setSelectedKey(null)
    setJsonMode(false)
    flash('Back to the saved menu.')
  }
  const loadDefaults = async () => {
    try {
      const res = await fetch(DEFAULT_MENU_URL, { cache: 'no-cache', credentials: 'omit' })
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      const { items: next } = normalize(await res.json())
      commit(next)
      setSelectedKey(null)
      setJsonMode(false)
      setBanner(null)
      flash('The default menu is loaded. Save to use it.')
    } catch (err) {
      flash(`Couldn't load the default menu: ${err && err.message ? err.message : err}`, 'error')
    }
  }

  const openJson = () => {
    setJsonText(initial.file.error && !history.past.length && !items.length && fileText ? fileText : text)
    setJsonError(null)
    setJsonMode(true)
  }
  const applyJson = () => {
    try {
      const { items: next, dropped } = normalize(JSON.parse(jsonText))
      if (serialize(next) !== text) commit(next)
      setJsonError(null)
      setJsonMode(false)
      setSelectedKey(null)
      if (dropped) flash(`${dropped} entr${dropped === 1 ? 'y was' : 'ies were'} not menu items and were left out.`)
      return next
    } catch (err) {
      setJsonError(err && err.message ? err.message : String(err))
      return null
    }
  }

  const onPageKey = (e) => {
    const mod = e.metaKey || e.ctrlKey
    if (!mod) return
    const k = e.key.toLowerCase()
    if (k === 's') { e.preventDefault(); if (dirty || jsonMode) save() }
    const typing = /^(INPUT|TEXTAREA|SELECT)$/.test(e.target.tagName)
    if (k === 'z' && !typing) { e.preventDefault(); e.shiftKey ? redo() : undo() }
    if (k === 'y' && !typing) { e.preventDefault(); redo() }
  }

  browse.pick = (mode, current) => setPicker({ mode, dir: current && current.startsWith('/') ? (isDirectory(current) ? current : current.split('/').slice(0, -1).join('/') || '/') : '/home/user1' })

  const target = addTarget()
  const problemCount = problems.size
  const ctx = {
    items, selectedKey, select, collapsed, toggleCollapse, problems, drop, dragKey,
    onDragStart, onDragEnd, onDragOver, onDrop, onRowKey,
    updateNode: updateNodeByKey, move, moveBy, duplicate, remove, runItem, flash,
    apps, sections, browse, focusTitleKey,
  }

  const statusClass = status ? status.kind : (dirty ? 'dirty' : 'clean')
  const statusText = status ? status.text
    : dirty ? `Unsaved changes${problemCount ? ` · ${problemCount} item${problemCount === 1 ? ' needs' : 's need'} attention` : ''}`
    : problemCount ? `${problemCount} item${problemCount === 1 ? ' needs' : 's need'} attention` : 'Saved'

  return (
    <div className="settings-page cm-page" onKeyDown={onPageKey}>
      <style>{CSS}</style>
      <h1 className="settings-page-title">Context Menu</h1>
      <p className="settings-page-subtitle">
        Build the menu you get when you right-click the desktop: apps, files and commands, dividers, and submenus.
        The preview shows each change as you make it.
      </p>

      <div className="cm-bar">
        <div className={`cm-status ${statusClass}`} data-testid="cm-status"><span className="dot" /><span className="cm-status-text">{statusText}</span></div>
        <IconButton icon="undo" title="Undo" onClick={undo} disabled={!history.past.length} testId="cm-undo" />
        <IconButton icon="redo" title="Redo" onClick={redo} disabled={!history.future.length} testId="cm-redo" />
        <button type="button" className="settings-btn cm-small" onClick={revert} disabled={!dirty && !jsonMode} data-testid="cm-revert">Revert</button>
        <button type="button" className="settings-btn cm-small primary" onClick={save} disabled={!dirty && !jsonMode} data-testid="cm-save">Save</button>
      </div>

      {banner && (
        <div className={`cm-banner ${banner.error ? 'error' : ''}`}>
          <Icon name={banner.error ? 'error' : 'info'} />
          <span>{banner.text}</span>
          <button type="button" className="settings-btn cm-small" onClick={loadDefaults}>Start From the Default Menu</button>
          {banner.error && <button type="button" className="settings-btn cm-small" onClick={openJson}>Fix the JSON</button>}
        </div>
      )}

      {!jsonMode && (
        <>
          <div className="cm-add" data-testid="cm-add">
            <span className="cm-add-label">Add</span>
            <button type="button" className="settings-btn" onClick={() => add('app')}><Icon name="apps" />App</button>
            <button type="button" className="settings-btn" onClick={() => add('file')}><Icon name="description" />File</button>
            <button type="button" className="settings-btn" onClick={() => add('command')}><Icon name="code" />Command</button>
            <button type="button" className="settings-btn" onClick={() => add('submenu')}><Icon name="chevron_right" />Submenu</button>
            <button type="button" className="settings-btn" onClick={() => add('divider')}><Icon name="horizontal_rule" />Divider</button>
          </div>
          <div className="cm-add-target">Adds to {target.label}.</div>
        </>
      )}

      <div className="cm-layout">
        <div className="cm-tree-col">
          {jsonMode ? (
            <div className="cm-json">
              <textarea value={jsonText} spellCheck={false} onChange={e => setJsonText(e.target.value)} data-testid="cm-json" />
              {jsonError && <div className="cm-json-error">{jsonError}</div>}
              <div className="cm-foot">
                <button type="button" className="settings-btn cm-small primary" onClick={applyJson}>Apply</button>
                <button type="button" className="settings-btn cm-small" onClick={() => { setJsonMode(false); setJsonError(null) }}>Cancel</button>
              </div>
            </div>
          ) : (
            <div className="cm-tree" role="tree" aria-label="Menu items"
              onDragOver={e => { if (dragRef.current && !items.length) e.preventDefault() }}
              onDrop={e => e.preventDefault()}>
              {items.length
                ? items.map(n => <TreeNode key={n._k} node={n} ctx={ctx} level={0} />)
                : <div className="cm-tree-empty">The menu is empty. Use Add above, or start from the default menu.</div>}
            </div>
          )}
        </div>
        <div className="cm-preview-col">
          <Preview items={items} selectedKey={selectedKey} select={select} problems={problems} />
        </div>
      </div>

      <div className="cm-foot">
        {!jsonMode && <button type="button" className="settings-btn cm-small" onClick={openJson} data-testid="cm-edit-json">Edit as JSON</button>}
        <button type="button" className="settings-btn cm-small" onClick={loadDefaults} data-testid="cm-defaults">Restore the Default Menu</button>
      </div>
      <p className="settings-hint">
        Saved to <code>{MENU_FILE}</code>. The desktop reads it each time you right-click, so a saved change shows on the next right-click.
        Keys: <code>⌘/Ctrl S</code> saves, <code>⌘/Ctrl Z</code> undoes, <code>Alt ↑/↓</code> moves the focused item.
      </p>

      {picker && (
        <FilePicker
          title={picker.mode === 'folder' ? 'Choose a folder for the menu item' : 'Choose a file for the menu item'}
          initialDir={picker.dir}
          mode={picker.mode === 'folder' ? 'folder' : undefined}
          onSelect={p => browse.current && browse.current(p)}
          onClose={() => setPicker(null)}
        />
      )}
    </div>
  )
}

platform.getService('settings').registerSection('12-context-menu', (container) => {
  const root = ReactDOM.createRoot(container)
  root.render(React.createElement(ContextMenuEditor))
  return () => setTimeout(() => root.unmount(), 0)
}, {
  title: 'Context Menu',
  icon: 'right_click',
  color: '#5e5ce6',
})
