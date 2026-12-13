const React = platform.getService('React')
const ReactDOM = platform.getService('ReactDOM')
const { utils } = platform.getService('settings')
const { fs, FilePicker, origin } = utils

// Settings › Dock: which dock, how it looks, and what it holds.
//
// Style    /etc/managers.json `dockManager` (open-vfs-dock switches it live).
// Look     the open dock's own settings (/etc/dock/<id>.json, through
//          get-dock-schema / set-dock-setting). Every dock has Colors: "Follow
//          theme" (light or dark with the desktop) or "Custom".
// Items    /etc/taskbar.json { "pinned": [...] }, in the desktop context menu's
//          item format (src/core/layout/dock-items.ts reads it):
//   app      "ui.terminal"  or  { command, window: true, args?, title?, icon? }
//   file     { open: "/path", title?, icon? }    opens it like a double-click in Files
//   command  { cmd, args? }                      DSL, values only through $args
//            { command, args? }                  or calls a registered command
//   divider  { type: "divider" }
// Fields this editor doesn't know are kept as they are.

const DOCK_FILE = '/etc/taskbar.json'
const MANAGERS_PATH = '/etc/managers.json'
const DEFAULT_DOCK_URL = `${origin || ''}/public/mount/etc/taskbar.json`
const ICON_NAME = /^[a-z0-9_]{1,40}$/

const DOCK_OPTIONS = [
  { id: 'none',    label: 'None',       icon: 'indeterminate_check_box', desc: 'No dock: just the desktop.' },
  { id: 'default', label: 'Default',    icon: 'dock_to_bottom',          desc: 'Floating glass pill.' },
  { id: 'macos',   label: 'macOS',      icon: 'dock',                    desc: 'Full-width bar with labels.' },
  { id: 'windows', label: 'Windows 11', icon: 'desktop_windows',         desc: 'Centered icon bar.' },
  { id: 'gnome',   label: 'GNOME',      icon: 'apps',                    desc: 'Full-width bar, left-aligned.' },
  { id: 'sidebar', label: 'Sidebar',    icon: 'dock_to_left',            desc: 'Vertical pill on the left edge.' },
  { id: 'minimal', label: 'Minimal',    icon: 'minimize',                desc: 'Tiny pill that fades until you come near.' },
]

const BUILT_IN_APPS = [
  { name: 'Notepad', commandName: 'ui.notepad', icon: 'edit_note' },
  { name: 'Browser', commandName: 'ui.iframe', icon: 'public' },
]
// What the dock shows for these apps when they don't name an icon (src/core/layout/index.tsx).
const APP_ICONS = {
  'explorer': 'folder', 'ui.file-explorer': 'folder', 'ui.notepad': 'edit_note', 'ui.task-manager': 'monitoring',
  'ui.terminal': 'terminal', 'ui.settings': 'settings', 'ui.pkg-manager': 'package_2', 'ui.app-drawer': 'apps',
}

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

const KIND_LABELS = { app: 'App', file: 'File', command: 'Command', divider: 'Divider' }
const KIND_ICONS = { app: 'apps', file: 'description', command: 'bolt', divider: 'horizontal_rule' }

// ── Items ────────────────────────────────────────────────────────────────────

let keySeq = 0
const newKey = () => `k${++keySeq}`
const newId = () => `item-${Date.now().toString(36)}${(++keySeq).toString(36)}`
const validIcon = (v) => typeof v === 'string' && ICON_NAME.test(v)

const kindOf = (n) => {
  if (n.type === 'divider') return 'divider'
  if (typeof n.command === 'string' && n.window) return 'app'
  if (typeof n.open === 'string') return 'file'
  return 'command'
}
const commandMode = (n) => (typeof n.command === 'string' && !n.window && typeof n.cmd !== 'string') ? 'call' : 'script'
const isKnownItem = (item) => item.type === 'divider'
  || (typeof item.command === 'string') || typeof item.open === 'string' || typeof item.cmd === 'string'

// The file → editor nodes (each with a private `_k` key for React and selection).
// A bare command name becomes an app node marked `_plain`: saved back as a bare
// name while it stays a plain app.
const normalize = (raw) => {
  const file = Array.isArray(raw) ? { pinned: raw } : raw
  if (!file || typeof file !== 'object' || !Array.isArray(file.pinned)) throw new Error('The dock file must be { "pinned": [ ...items ] }.')
  let dropped = 0
  const items = file.pinned.flatMap(item => {
    if (typeof item === 'string' && item) return [{ _k: newKey(), _plain: true, id: newId(), command: item, window: true }]
    if (!item || typeof item !== 'object' || Array.isArray(item) || !isKnownItem(item)) { dropped++; return [] }
    const node = { ...item, _k: newKey() }
    node.id = typeof item.id === 'string' && item.id ? item.id : newId()
    return [node]
  })
  const { pinned, ...rest } = file
  return { items, rest, dropped }
}

const FIELD_ORDER = ['id', 'type', 'title', 'icon', 'command', 'window', 'args', 'open', 'cmd']
const isPlainApp = (n) => kindOf(n) === 'app' && !String(n.title || '').trim() && !n.icon && !(Array.isArray(n.args) && n.args.length)
  && Object.keys(n).every(k => ['_k', '_plain', 'id', 'command', 'window', 'title', 'icon', 'args'].includes(k))
const clean = (list) => list.map(n => {
  if (isPlainApp(n) && (n._plain || /^item-/.test(String(n.id)))) return n.command
  const out = {}
  for (const k of FIELD_ORDER) if (n[k] !== undefined) out[k] = n[k]
  for (const [k, v] of Object.entries(n)) if (!(k in out) && !k.startsWith('_') && v !== undefined) out[k] = v
  if (!out.icon) delete out.icon
  if (typeof out.title === 'string' && !out.title.trim()) delete out.title
  if (Array.isArray(out.args) && !out.args.length) delete out.args
  return out
})
// One item per line: easy to read and to edit by hand.
const serialize = (items, rest = {}) => {
  const pinned = clean(items)
  const lines = pinned.map(v => typeof v === 'string' ? JSON.stringify(v)
    : `{ ${Object.entries(v).map(([k, x]) => `${JSON.stringify(k)}: ${JSON.stringify(x)}`).join(', ')} }`)
  const head = Object.entries(rest).map(([k, v]) => `    ${JSON.stringify(k)}: ${JSON.stringify(v)},\n`).join('')
  return `{\n${head}    "pinned": [${lines.length ? '\n' + lines.map(l => '        ' + l).join(',\n') + '\n    ' : ''}]\n}\n`
}

const pathExists = (p) => { try { return fs.existsSync(p) } catch (_) { return false } }
const isDirectory = (p) => { try { return fs.statSync(p).isDirectory() } catch (_) { return false } }
const baseName = (p) => String(p || '').split('/').filter(Boolean).pop() || p
let installedApps = []
const appOf = (name) => [...installedApps, ...BUILT_IN_APPS].find(a => a.commandName === name)
const commandTitle = (name) => {
  const app = appOf(name)
  if (app) return app.name
  const c = name && platform.host.getCommand(name)
  return (c && c.meta && typeof c.meta.title === 'string' && c.meta.title) || name
}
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
// The icon and label the dock shows for an item.
const shownIcon = (n) => {
  if (validIcon(n.icon)) return n.icon
  const kind = kindOf(n)
  if (kind === 'app') {
    const c = n.command && platform.host.getCommand(n.command)
    const metaIcon = c && c.meta && validIcon(c.meta.icon) ? c.meta.icon : null
    return metaIcon || (appOf(n.command) || {}).icon || APP_ICONS[n.command] || 'apps'
  }
  if (kind === 'file') return n.open ? iconForPath(n.open) : 'description'
  return 'bolt'
}
const shownLabel = (n) => {
  const t = String(n.title || '').trim()
  if (t) return t
  const kind = kindOf(n)
  if (kind === 'app') return n.command ? commandTitle(n.command) : ''
  if (kind === 'file') return n.open ? baseName(n.open) : ''
  if (kind === 'divider') return ''
  return n.command || 'Command'
}

const scriptError = (source) => {
  try { new Function('service', 'command', '$args', 'platform', `return (async () => {\n${source}\n})();`); return null }
  catch (err) {
    if (err && err.name === 'EvalError') return null // no eval here (CSP): can't check, the dock will tell
    return err && err.message ? err.message : String(err)
  }
}

const problemsOf = (n) => {
  const out = []
  const kind = kindOf(n)
  if (n.icon && !validIcon(n.icon)) out.push('The icon must be a Material Symbols name, like "folder".')
  if (kind === 'app') {
    if (!n.command) out.push('Choose an app.')
    else if (!platform.host.getCommand(n.command)) out.push(`"${n.command}" isn't installed, so this item does nothing.`)
  } else if (kind === 'file') {
    if (!n.open) out.push('Choose a file or folder.')
    else if (!n.open.startsWith('/')) out.push('Use a full path, starting with /.')
    else if (!pathExists(n.open)) out.push(`${n.open} doesn't exist.`)
  } else if (kind === 'command') {
    if (commandMode(n) === 'call') {
      if (!n.command) out.push('Enter a command name.')
      else if (!platform.host.getCommand(n.command)) out.push(`No command is called "${n.command}".`)
    } else if (!String(n.cmd || '').trim()) {
      out.push('Write the command to run.')
    } else {
      const err = scriptError(n.cmd)
      if (err) out.push(`The command has a syntax error: ${err}`)
    }
  }
  return out
}
const collectProblems = (list) => {
  const map = new Map()
  list.forEach(n => { const p = problemsOf(n); if (p.length) map.set(n._k, p) })
  return map
}

const summaryOf = (n) => {
  const kind = kindOf(n)
  if (kind === 'app') return `App · ${n.command ? commandTitle(n.command) : 'none chosen'}`
  if (kind === 'file') return `${n.open && isDirectory(n.open) ? 'Folder' : 'File'} · ${baseName(n.open) || 'none chosen'}`
  if (kind === 'command') return commandMode(n) === 'call' ? `Command · ${n.command || ''}` : 'Command'
  return ''
}

const makeItem = (kind) => {
  const base = { _k: newKey(), id: newId() }
  if (kind === 'divider') return { ...base, type: 'divider' }
  if (kind === 'app') return { ...base, command: '', window: true }
  if (kind === 'file') return { ...base, open: '' }
  return { ...base, title: 'New Command', icon: 'bolt', cmd: '' }
}
// Switches an item between app / file / command, dropping the other kinds' fields.
const withKind = (n, kind) => {
  const { command, window: _w, args, open, cmd, _plain, ...rest } = n
  if (kind === 'app') return { ...rest, command: '', window: true }
  if (kind === 'file') return { ...rest, open: '' }
  return { ...rest, cmd: '' }
}

const readDockFile = () => {
  let text = null
  try {
    if (!fs.existsSync(DOCK_FILE)) return { items: [], rest: {}, missing: true }
    text = fs.readFileSync(DOCK_FILE, 'utf8')
    return { ...normalize(JSON.parse(text)), text }
  } catch (err) {
    return { items: [], rest: {}, text, error: err && err.message ? err.message : String(err) }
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

const readManagers = () => {
  try { return JSON.parse(fs.readFileSync(MANAGERS_PATH, 'utf-8')) }
  catch (_) { return { windowManager: 'default', dockManager: 'default', desktopManager: 'default' } }
}
const writeManagers = (cfg) => fs.writeFileSync(MANAGERS_PATH, JSON.stringify(cfg, null, 2))

// Unsaved item edits survive switching to another Settings page, as long as the file hasn't changed since.
let draft = null

// ── Styles ───────────────────────────────────────────────────────────────────

const CSS = `
.dk-page { max-width: 68rem; container: dk / inline-size; }
.dk-page .material-symbols-outlined { font-variation-settings: 'FILL' 0, 'wght' 400; }
.dk-section { font-size: 0.74rem; font-weight: 600; letter-spacing: 0.06em; text-transform: uppercase; color: var(--vs-text-3); margin: 1.6rem 0 0.55rem; }
.dk-section:first-of-type { margin-top: 0.6rem; }

/* Style */
.dk-styles { display: grid; grid-template-columns: repeat(auto-fill, minmax(10.5rem, 1fr)); gap: 0.5rem; }
.dk-style {
  display: flex; align-items: center; gap: 0.6rem; padding: 0.7rem 0.8rem; border: 0; border-radius: var(--vs-radius-md);
  background: var(--vs-fill); box-shadow: inset 0 0 0 1px var(--vs-stroke); color: var(--vs-text); font: inherit; text-align: left; cursor: pointer;
}
.dk-style:hover { background: var(--vs-fill-2); }
.dk-style.active { background: var(--vs-fill-3); box-shadow: inset 0 0 0 1.5px var(--vs-selected-rim); }
.dk-style .material-symbols-outlined { font-size: 1.3rem; opacity: 0.75; }
.dk-style-text { display: flex; flex-direction: column; gap: 1px; min-width: 0; }
.dk-style-name { font-size: 0.86rem; font-weight: 500; }
.dk-style-desc { font-size: 0.72rem; color: var(--vs-text-3); }
.dk-row {
  display: flex; align-items: center; justify-content: space-between; gap: 1rem; padding: 0.7rem 0.95rem; border-radius: var(--vs-radius-md);
  background: var(--vs-fill); box-shadow: inset 0 0 0 1px var(--vs-stroke); margin-top: 0.4rem;
}
.dk-row-text { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
.dk-row-title { font-size: 0.86rem; font-weight: 500; }
.dk-row-desc { font-size: 0.74rem; color: var(--vs-text-3); }
.dk-row input[type="range"] { width: 9rem; }
.dk-row-value { font-size: 0.74rem; color: var(--vs-text-3); min-width: 2.4rem; text-align: right; }
.dk-row-control { display: flex; align-items: center; gap: 0.5rem; flex-shrink: 0; }
.dk-swatch { width: 2.4rem; height: 1.7rem; border: 0; padding: 0; border-radius: 8px; background: none; cursor: pointer; }
.dk-empty { font-size: 0.84rem; color: var(--vs-text-3); padding: 0.6rem 0.2rem; }

/* Items bar */
.dk-bar {
  position: sticky; top: -2.1rem; z-index: 5;
  display: flex; align-items: center; gap: 0.5rem; flex-wrap: wrap;
  margin: 0 -0.6rem 0.8rem; padding: 0.55rem 0.6rem;
  border-radius: var(--vs-radius-md);
  background: var(--vs-dialog-bg); box-shadow: inset 0 0 0 1px var(--vs-stroke), 0 8px 24px rgba(0,0,0,0.16);
  backdrop-filter: blur(24px) saturate(160%); -webkit-backdrop-filter: blur(24px) saturate(160%);
}
.dk-status { display: flex; align-items: center; gap: 0.4rem; font-size: 0.84rem; color: var(--vs-text-2); margin-right: auto; min-width: 0; }
.dk-status .dot { width: 8px; height: 8px; border-radius: 50%; background: var(--vs-text-3); flex-shrink: 0; }
.dk-status.dirty .dot { background: var(--vs-warning); }
.dk-status.saved .dot { background: var(--vs-on); }
.dk-status-text { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.dk-icon-btn {
  width: 2rem; height: 2rem; border-radius: 50%; border: 0; display: inline-flex; align-items: center; justify-content: center;
  background: transparent; color: var(--vs-text); cursor: pointer; flex-shrink: 0;
}
.dk-icon-btn:hover:not(:disabled) { background: var(--vs-fill-2); }
.dk-icon-btn:disabled { opacity: 0.35; cursor: default; }
.dk-icon-btn .material-symbols-outlined { font-size: 1.2rem; }
.settings-btn.dk-small { padding: 0.38rem 0.85rem; font-size: 0.82rem; }
.settings-btn.dk-danger:hover { background: rgba(255, 69, 58, 0.24); }
.dk-add { display: flex; align-items: center; gap: 0.4rem; flex-wrap: wrap; margin-bottom: 0.35rem; }
.dk-add-label { font-size: 0.84rem; color: var(--vs-text-2); margin-right: 0.15rem; }
.dk-add .settings-btn { display: inline-flex; align-items: center; gap: 0.3rem; padding: 0.38rem 0.8rem 0.38rem 0.6rem; font-size: 0.82rem; }
.dk-add .settings-btn .material-symbols-outlined { font-size: 1.05rem; }
.dk-add-target { font-size: 0.78rem; color: var(--vs-text-3); margin: 0 0 0.9rem; min-height: 1em; }
.dk-banner {
  display: flex; align-items: center; gap: 0.7rem; flex-wrap: wrap; margin-bottom: 0.9rem; padding: 0.75rem 1rem;
  border-radius: var(--vs-radius-md); background: var(--vs-fill); box-shadow: inset 0 0 0 1px var(--vs-stroke); font-size: 0.86rem;
}
.dk-banner.error { box-shadow: inset 0 0 0 1px var(--vs-danger); }
.dk-banner > span { flex: 1; min-width: 12rem; }

/* List */
.dk-list { display: flex; flex-direction: column; gap: 4px; }
.dk-item-row {
  position: relative; display: flex; align-items: center; gap: 0.45rem; min-height: 2.55rem; padding: 0 0.55rem 0 0.25rem;
  border-radius: var(--vs-radius-sm); background: var(--vs-fill); box-shadow: inset 0 0 0 1px var(--vs-stroke);
  cursor: pointer; user-select: none; outline: none;
}
.dk-item-row:hover { background: var(--vs-fill-2); }
.dk-node.selected > .dk-item-row { background: var(--vs-fill-3); box-shadow: inset 0 0 0 1.5px var(--vs-selected-rim); }
.dk-item-row:focus-visible { box-shadow: inset 0 0 0 2px var(--vs-accent); }
.dk-node.dragging > .dk-item-row { opacity: 0.45; }
.dk-item-row.drop-before::before, .dk-item-row.drop-after::after {
  content: ''; position: absolute; left: 6px; right: 6px; height: 2px; border-radius: 2px; background: var(--vs-accent); pointer-events: none;
}
.dk-item-row.drop-before::before { top: -4px; }
.dk-item-row.drop-after::after { bottom: -4px; }
.dk-grip { font-size: 1.1rem; color: var(--vs-text-3); cursor: grab; }
.dk-row-icon { font-size: 1.15rem; width: 1.3rem; text-align: center; flex-shrink: 0; }
.dk-row-icon.faint { color: var(--vs-text-3); }
.dk-row-label { font-size: 0.9rem; font-weight: 500; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0; }
.dk-row-label.untitled { color: var(--vs-text-3); font-style: italic; font-weight: 400; }
.dk-row-meta { margin-left: auto; padding-left: 0.5rem; font-size: 0.76rem; color: var(--vs-text-3); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; min-width: 0; flex-shrink: 1; }
.dk-row-warn { font-size: 1.05rem; color: var(--vs-warning); flex-shrink: 0; }
.dk-divider-line { flex: 1; height: 1px; background: var(--vs-text-3); opacity: 0.6; margin: 0 0.3rem; }
.dk-list-empty { padding: 1.6rem 1rem; text-align: center; color: var(--vs-text-3); font-size: 0.88rem; border-radius: var(--vs-radius-md); border: 1px dashed var(--vs-separator); }

/* Inspector (opens under the selected row) */
.dk-inspector {
  margin: 4px 0 2px; padding: 0.85rem 0.95rem 0.8rem; border-radius: var(--vs-radius-md);
  background: var(--vs-fill); box-shadow: inset 0 0 0 1px var(--vs-stroke); display: flex; flex-direction: column; gap: 0.75rem;
  cursor: default;
}
.dk-field { display: flex; flex-direction: column; gap: 0.3rem; min-width: 0; flex: 1; }
.dk-field > span { font-size: 0.78rem; font-weight: 600; color: var(--vs-text-2); }
.dk-field input, .dk-field select, .dk-field textarea { width: 100%; box-sizing: border-box; }
.dk-field textarea { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 0.82rem; resize: vertical; min-height: 4.2rem; }
.dk-field-row { display: flex; gap: 0.6rem; align-items: flex-end; flex-wrap: wrap; }
.dk-inline { display: flex; gap: 0.45rem; flex-wrap: wrap; align-items: center; }
.dk-note { font-size: 0.8rem; color: var(--vs-text-3); line-height: 1.45; margin: 0; }
.dk-note code { color: var(--vs-text-2); }
.dk-problems { display: flex; flex-direction: column; gap: 0.25rem; }
.dk-problem { display: flex; gap: 0.4rem; align-items: flex-start; font-size: 0.8rem; color: var(--vs-warning); line-height: 1.35; }
.dk-problem .material-symbols-outlined { font-size: 1rem; }
.dk-actions { display: flex; align-items: center; gap: 0.25rem; flex-wrap: wrap; padding-top: 0.6rem; border-top: 1px solid var(--vs-separator); }
.dk-actions .grow { flex: 1; }
.dk-try-msg { font-size: 0.78rem; color: var(--vs-text-3); }
.dk-try-msg.error { color: var(--vs-danger); }

/* Icon picker */
.dk-icon-field { position: relative; flex: 0 0 auto; }
.dk-icon-trigger {
  display: inline-flex; align-items: center; gap: 0.4rem; height: 2.3rem; padding: 0 0.75rem 0 0.6rem; border: 0; border-radius: var(--vs-radius-sm);
  background: var(--vs-recessed); color: var(--vs-text); font: inherit; font-size: 0.86rem; cursor: pointer; box-shadow: inset 0 1px 2px rgba(0,0,0,0.18);
}
.dk-icon-trigger .material-symbols-outlined { font-size: 1.25rem; }
.dk-icon-trigger .none { color: var(--vs-text-3); }
.dk-icon-pop {
  position: absolute; z-index: 20; top: calc(100% + 6px); left: 0; width: min(22rem, 80vw); padding: 0.7rem;
  border-radius: var(--vs-radius-md); background: var(--vs-menu-bg); box-shadow: 0 18px 50px rgba(0,0,0,0.3), inset 0 0 0 1px var(--vs-stroke);
  backdrop-filter: blur(30px) saturate(170%); -webkit-backdrop-filter: blur(30px) saturate(170%);
}
.dk-icon-pop input { width: 100%; box-sizing: border-box; margin-bottom: 0.55rem; }
.dk-icon-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(2.3rem, 1fr)); gap: 3px; max-height: 12rem; overflow-y: auto; }
.dk-icon-grid button {
  height: 2.3rem; border: 0; border-radius: 10px; background: transparent; color: var(--vs-text); cursor: pointer; display: flex; align-items: center; justify-content: center;
}
.dk-icon-grid button:hover { background: var(--vs-fill-2); }
.dk-icon-grid button.active { background: var(--vs-fill-3); box-shadow: inset 0 0 0 1.5px var(--vs-selected-rim); }
.dk-icon-grid .material-symbols-outlined { font-size: 1.3rem; }
.dk-icon-pop-foot { display: flex; align-items: center; justify-content: space-between; gap: 0.5rem; margin-top: 0.55rem; font-size: 0.76rem; color: var(--vs-text-3); }

/* Preview: the default dock's look */
.dk-layout { display: grid; grid-template-columns: minmax(0, 1fr); gap: 1rem; align-items: start; }
.dk-preview-col { order: -1; }
@container dk (min-width: 740px) {
  .dk-layout { grid-template-columns: minmax(0, 1.1fr) minmax(0, 0.9fr); }
  .dk-preview-col { order: 0; position: sticky; top: 2.4rem; }
}
.dk-preview-head { display: flex; align-items: center; gap: 0.5rem; margin-bottom: 0.45rem; }
.dk-preview-head .title { font-size: 0.9rem; font-weight: 600; }
.dk-preview-head .hint { font-size: 0.76rem; color: var(--vs-text-3); }
.dk-stage {
  position: relative; border-radius: var(--vs-radius-lg); min-height: 9rem; padding: 1rem 0.8rem 0.9rem; box-sizing: border-box;
  display: flex; align-items: flex-end; justify-content: center; overflow-x: auto;
  background:
    radial-gradient(circle at 18% 22%, rgba(255, 159, 10, 0.55), transparent 42%),
    radial-gradient(circle at 82% 30%, rgba(94, 92, 230, 0.7), transparent 46%),
    radial-gradient(circle at 55% 95%, rgba(48, 209, 88, 0.45), transparent 45%),
    linear-gradient(135deg, #1d2b4a, #3b1f4d);
  box-shadow: inset 0 0 0 1px var(--vs-stroke);
}
:root[data-appearance="light"] .dk-stage {
  background:
    radial-gradient(circle at 18% 22%, rgba(255, 179, 64, 0.55), transparent 42%),
    radial-gradient(circle at 82% 30%, rgba(125, 122, 255, 0.5), transparent 46%),
    radial-gradient(circle at 55% 95%, rgba(52, 199, 89, 0.4), transparent 45%),
    linear-gradient(135deg, #cfe0ff, #f3dcf7);
}
.dk-p-dock {
  display: flex; align-items: center; gap: 4px; padding: 6px 10px; border-radius: 18px;
  background: var(--dk-p-bg); box-shadow: var(--dk-p-rim);
  backdrop-filter: blur(28px) saturate(160%); -webkit-backdrop-filter: blur(28px) saturate(160%);
  --dk-p-bg: rgba(40, 40, 46, 0.80); --dk-p-rim: inset 0 0 0 1px rgba(255,255,255,0.14), inset 0 1px 0 rgba(255,255,255,0.22);
  --dk-p-fg: rgba(255,255,255,0.92); --dk-p-sep: rgba(255,255,255,0.14); --dk-p-hover: rgba(255,255,255,0.10);
}
.dk-p-dock.light {
  --dk-p-bg: rgba(250, 250, 252, 0.86); --dk-p-rim: inset 0 0 0 1px rgba(0,0,0,0.08), inset 0 1px 0 rgba(255,255,255,0.9);
  --dk-p-fg: rgba(0,0,0,0.78); --dk-p-sep: rgba(0,0,0,0.12); --dk-p-hover: rgba(0,0,0,0.06);
}
.dk-p-item {
  position: relative; display: flex; align-items: center; justify-content: center; width: 40px; height: 40px; border-radius: 12px;
  cursor: pointer; color: var(--dk-p-fg);
}
.dk-p-item:hover { background: var(--dk-p-hover); }
.dk-p-item .material-symbols-outlined { font-size: 28px; font-variation-settings: 'FILL' 0, 'wght' 300; }
.dk-p-item.selected, .dk-p-sep.selected { box-shadow: 0 0 0 2px var(--vs-accent); }
.dk-p-warn { position: absolute; top: -3px; right: -3px; width: 9px; height: 9px; border-radius: 50%; background: var(--vs-warning); }
.dk-p-sep { width: 1px; height: 30px; margin: 0 4px; background: var(--dk-p-sep); cursor: pointer; border-radius: 1px; }
.dk-p-empty { font-size: 0.8rem; color: var(--dk-p-fg); opacity: 0.7; padding: 0.6rem 0.4rem; }
.dk-p-note { font-size: 0.76rem; color: var(--vs-text-3); margin-top: 0.45rem; line-height: 1.4; }

.dk-json textarea { width: 100%; box-sizing: border-box; min-height: 18rem; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 0.8rem; line-height: 1.45; resize: vertical; white-space: pre; }
.dk-json-error { color: var(--vs-danger); font-size: 0.82rem; margin-top: 0.4rem; }
.dk-foot { display: flex; gap: 0.5rem; flex-wrap: wrap; align-items: center; margin-top: 1.1rem; }
`

// ── Small components ─────────────────────────────────────────────────────────

const Icon = ({ name, className = '', title }) =>
  <span className={`material-symbols-outlined ${className}`} aria-hidden={title ? undefined : 'true'} title={title}>{name}</span>

const IconButton = ({ icon, title, onClick, disabled, testId }) =>
  <button type="button" className="dk-icon-btn" title={title} aria-label={title} onClick={onClick} disabled={disabled} data-testid={testId}>
    <Icon name={icon} />
  </button>

const Segmented = ({ options, value, onChange, label, testId }) => {
  const index = Math.max(0, options.findIndex(o => o.value === value))
  return (
    <div className="vs-segmented" role="radiogroup" aria-label={label} data-testid={testId} style={{ '--count': options.length, '--index': index }}>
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

const IconPicker = ({ value, onChange, placeholder }) => {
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
    <div className="dk-icon-field" ref={ref}>
      <div className="dk-field">
        <span>Icon</span>
        <button type="button" className="dk-icon-trigger" onClick={() => setOpen(o => !o)} aria-haspopup="dialog" aria-expanded={open} data-testid="dk-icon-trigger">
          <Icon name={validIcon(value) ? value : placeholder} className={validIcon(value) ? '' : 'none'} />
          <span>{validIcon(value) ? value : 'Automatic'}</span>
        </button>
      </div>
      {open && (
        <div className="dk-icon-pop" role="dialog" aria-label="Choose an icon">
          <input type="search" autoFocus placeholder="Search icons, or type any Material Symbols name" value={query}
            onChange={e => setQuery(e.target.value)}
            onKeyDown={e => { if (e.key === 'Enter' && (typed || shown[0])) pick(typed || shown[0]) }} />
          <div className="dk-icon-grid">
            {typed && <button type="button" title={typed} onClick={() => pick(typed)}><Icon name={typed} /></button>}
            {shown.map(name => (
              <button key={name} type="button" title={name} data-icon-name={name} className={name === value ? 'active' : ''} onClick={() => pick(name)}>
                <Icon name={name} />
              </button>
            ))}
          </div>
          <div className="dk-icon-pop-foot">
            <span>{typed ? `Press Enter to use "${typed}"` : `${shown.length} icons`}</span>
            <button type="button" className="settings-btn dk-small" onClick={() => pick('')}>Automatic</button>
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
    <label className="dk-field">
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
    update(n => ({ ...n, command: value }))
  }
  const setArg = (value) => update(n => ({ ...n, args: value === '' ? undefined : [value] }), 'arg')
  return (
    <>
      <label className="dk-field">
        <span>App</span>
        <select value={selectValue} onChange={e => choose(e.target.value)} data-testid="dk-app-select">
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
        <label className="dk-field">
          <span>Command name</span>
          <input type="text" value={node.command || ''} placeholder="ui.my-app" spellCheck={false}
            onChange={e => update(n => ({ ...n, command: e.target.value.trim() }), 'command')} />
        </label>
      )}
      {node.command === 'ui.settings' ? (
        <label className="dk-field">
          <span>Open at</span>
          <select value={arg} onChange={e => setArg(e.target.value)}>
            <option value="">The first page</option>
            {sections.map(s => <option key={s.name} value={s.name}>{s.title}</option>)}
            {arg && !sections.some(s => s.name === arg) ? <option value={arg}>{arg}</option> : null}
          </select>
        </label>
      ) : (
        <label className="dk-field">
          <span>Open with (optional)</span>
          <input type="text" value={arg} spellCheck={false}
            placeholder={node.command === 'ui.iframe' ? 'https://example.com or /home/user1/page.html' : 'A file path or value for the app'}
            onChange={e => setArg(e.target.value)} />
        </label>
      )}
      <p className="dk-note">Its dot shows while the app has a window open, and clicking it then switches to that window.</p>
    </>
  )
}

const describeFile = (path) => {
  if (!path || !pathExists(path)) return 'Opens it the way a double-click in Files does.'
  if (isDirectory(path)) return 'Opens the folder in Files.'
  let viewer = ''
  try { viewer = platform.host.getViewerCommand(path) } catch (_) {}
  return viewer ? `Opens in ${commandTitle(viewer)}.` : 'Opens it the way a double-click in Files does.'
}

const FileFields = ({ node, update, onBrowse }) => {
  const path = typeof node.open === 'string' ? node.open : ''
  const setPath = (p, fromPicker) => update(n => ({ ...n, open: p }), fromPicker ? null : 'path')
  React.useEffect(() => { onBrowse.current = (p) => setPath(p, true) })
  return (
    <>
      <label className="dk-field">
        <span>File or folder</span>
        <input type="text" value={path} placeholder="/home/user1/notes.txt" spellCheck={false} data-testid="dk-path"
          onChange={e => setPath(e.target.value)} />
      </label>
      <div className="dk-inline">
        <button type="button" className="settings-btn dk-small" onClick={() => onBrowse.pick('file', path)}>Choose File…</button>
        <button type="button" className="settings-btn dk-small" onClick={() => onBrowse.pick('folder', path)}>Choose Folder…</button>
      </div>
      <p className="dk-note">{describeFile(path)}</p>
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
          <label className="dk-field">
            <span>Script</span>
            <textarea rows={3} value={node.cmd || ''} spellCheck={false} data-testid="dk-cmd"
              placeholder="service('001-core.layout', 'open-window') (command('ui.terminal'))"
              onChange={e => update(n => ({ ...n, cmd: e.target.value }), 'cmd')} />
          </label>
          <div className="dk-inline">
            <span className="dk-note">Examples:</span>
            {SNIPPETS.map(s => <button key={s.label} type="button" className="settings-btn dk-small" onClick={() => update(n => ({ ...n, cmd: s.cmd }))}>{s.label}</button>)}
          </div>
          <p className="dk-note">
            The script can use <code>service(module, name)</code>, <code>command(name)</code> and <code>$args</code>.
            Put values in Arguments and read them as <code>$args[0]</code>, <code>$args[1]</code>…
          </p>
        </>
      ) : (
        <label className="dk-field">
          <span>Command name</span>
          <input type="text" value={node.command || ''} placeholder="set-appearance-mode" spellCheck={false}
            onChange={e => update(n => ({ ...n, command: e.target.value.trim() }), 'command')} />
        </label>
      )}
      <ArgsField node={node} update={update} label="Arguments (optional, one per line)" placeholder={mode === 'call' ? 'dark' : '/home/user1/index.html'} />
    </>
  )
}

// ── Style and look ───────────────────────────────────────────────────────────

const StylePicker = ({ active, onSelect }) => (
  <div className="dk-styles" role="radiogroup" aria-label="Dock style" data-testid="dk-styles">
    {DOCK_OPTIONS.map(opt => (
      <button key={opt.id} type="button" role="radio" aria-checked={active === opt.id} data-dock-id={opt.id}
        className={`dk-style ${active === opt.id ? 'active' : ''}`} onClick={() => onSelect(opt.id)}>
        <Icon name={opt.icon} />
        <span className="dk-style-text">
          <span className="dk-style-name">{opt.label}</span>
          <span className="dk-style-desc">{opt.desc}</span>
        </span>
      </button>
    ))}
  </div>
)

const optionList = (entry) => (entry.options || []).map(o => (o && typeof o === 'object') ? { value: String(o.value), label: String(o.label ?? o.value) } : { value: String(o), label: String(o) })
const hexValue = (v) => /^#[0-9a-f]{6}$/i.test(String(v)) ? v : '#000000'

// The open dock's own settings (it declares them; the layout keeps them in
// /etc/dock/<id>.json). An entry with `when` shows only while that setting
// has that value — Background color only for custom colors.
const LookSettings = ({ dockId }) => {
  const [schema, setSchema] = React.useState([])
  const refresh = () => {
    try {
      const result = platform.host.callCommand('get-dock-schema')
      setSchema(result && Array.isArray(result.schema) && result.dockId === dockId ? result.schema.map(e => ({ ...e })) : [])
    } catch (_) {}
  }
  React.useEffect(() => {
    refresh()
    // A newly opened dock registers its settings once it has loaded.
    const tid = setInterval(refresh, 1500)
    return () => clearInterval(tid)
  }, [dockId])

  if (dockId === 'none') return <div className="dk-empty">There's no dock.</div>
  if (!schema.length) return <div className="dk-empty">Loading the dock's settings…</div>

  const set = (key, value) => {
    setSchema(prev => prev.map(e => e.key === key ? { ...e, value } : e))
    platform.host.callCommand('set-dock-setting', { key, value })
  }
  const valueOf = (key) => (schema.find(e => e.key === key) || {}).value
  const visible = schema.filter(e => !e.when || valueOf(e.when.key) === e.when.value)

  return (
    <div data-testid="dk-look">
      {visible.map(entry => {
        if (entry.key === 'colors' && entry.type === 'select') {
          return (
            <div key={entry.key} className="dk-row" data-setting={entry.key}>
              <div className="dk-row-text">
                <span className="dk-row-title">{entry.label}</span>
                <span className="dk-row-desc">{entry.value === 'custom'
                  ? 'Your own background. Icons turn light or dark to stand out on it.'
                  : 'Light or dark with the rest of the desktop (Window Manager › Themes › Appearance).'}</span>
              </div>
              <Segmented label={entry.label} value={entry.value} onChange={v => set(entry.key, v)} testId="dk-colors" options={optionList(entry)} />
            </div>
          )
        }
        let control = null
        if (entry.type === 'color') {
          control = <input type="color" className="dk-swatch" value={hexValue(entry.value)} onChange={e => set(entry.key, e.target.value)} aria-label={entry.label} />
        } else if (entry.type === 'toggle') {
          control = <input type="checkbox" checked={!!entry.value} onChange={e => set(entry.key, e.target.checked)} aria-label={entry.label} />
        } else if (entry.type === 'range') {
          control = (
            <>
              <input type="range" min={entry.min ?? 0} max={entry.max ?? 1} step={entry.step ?? 0.1} value={Number(entry.value)}
                onChange={e => set(entry.key, Number(e.target.value))} aria-label={entry.label} />
              <span className="dk-row-value">{entry.value}</span>
            </>
          )
        } else if (entry.type === 'select') {
          control = (
            <select value={String(entry.value)} onChange={e => set(entry.key, e.target.value)} aria-label={entry.label}>
              {optionList(entry).map(o => <option key={o.value} value={o.value}>{o.label}</option>)}
            </select>
          )
        }
        if (!control) return null
        return (
          <div key={entry.key} className="dk-row" data-setting={entry.key}>
            <div className="dk-row-text"><span className="dk-row-title">{entry.label}</span></div>
            <div className="dk-row-control">{control}</div>
          </div>
        )
      })}
    </div>
  )
}

// ── Items: list, inspector, preview ─────────────────────────────────────────

const ItemRow = ({ node, ctx }) => {
  const selected = ctx.selectedKey === node._k
  const kind = kindOf(node)
  const problems = ctx.problems.get(node._k)
  const drop = ctx.drop && ctx.drop.key === node._k ? ctx.drop.pos : null
  const label = shownLabel(node)
  return (
    <div className={`dk-node ${selected ? 'selected' : ''} ${ctx.dragKey === node._k ? 'dragging' : ''}`} data-key={node._k} role="listitem">
      <div className={`dk-item-row ${drop ? 'drop-' + drop : ''}`} tabIndex={0} draggable
        onClick={() => ctx.select(selected ? null : node._k)}
        onKeyDown={e => ctx.onRowKey(e, node)}
        onDragStart={e => ctx.onDragStart(e, node)}
        onDragEnd={ctx.onDragEnd}
        onDragOver={e => ctx.onDragOver(e, node)}
        onDrop={e => ctx.onDrop(e)}
        data-testid="dk-row">
        <Icon name="drag_indicator" className="dk-grip" />
        {kind === 'divider' ? (
          <>
            <span className="dk-divider-line" />
            <span className="dk-row-meta" style={{ marginLeft: 0 }}>Divider</span>
          </>
        ) : (
          <>
            <Icon name={shownIcon(node)} className={`dk-row-icon ${validIcon(node.icon) ? '' : 'faint'}`} />
            <span className={`dk-row-label ${label ? '' : 'untitled'}`}>{label || 'Untitled'}</span>
            <span className="dk-row-meta">{summaryOf(node)}</span>
          </>
        )}
        {problems ? <Icon name="warning" className="dk-row-warn" title={problems.join(' ')} /> : null}
      </div>
      {selected && <Inspector node={node} ctx={ctx} problems={problems || []} />}
    </div>
  )
}

const Inspector = ({ node, ctx, problems }) => {
  const kind = kindOf(node)
  const index = ctx.items.findIndex(n => n._k === node._k)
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
    <div className="dk-inspector" data-testid="dk-inspector">
      {kind !== 'divider' && (
        <div className="dk-field-row">
          <label className="dk-field" style={{ minWidth: '10rem' }}>
            <span>Name</span>
            <input type="text" value={node.title || ''} placeholder={shownLabel({ ...node, title: '' }) || 'Shown when you point at it'} data-testid="dk-title"
              onChange={e => update(n => ({ ...n, title: e.target.value || undefined }), 'title')} />
          </label>
          <IconPicker value={node.icon || ''} placeholder={shownIcon({ ...node, icon: undefined })} onChange={icon => update(n => ({ ...n, icon: icon || undefined }))} />
        </div>
      )}

      {kind !== 'divider' && (
        <Segmented label="What it does" value={kind} onChange={k => k !== kind && update(n => withKind(n, k))} testId="dk-kind"
          options={[{ value: 'app', label: 'App', icon: 'apps' }, { value: 'file', label: 'File', icon: 'description' }, { value: 'command', label: 'Command', icon: 'bolt' }]} />
      )}
      {kind === 'app' && <AppFields key={node._k} node={node} update={update} apps={ctx.apps} sections={ctx.sections} />}
      {kind === 'file' && <FileFields node={node} update={update} onBrowse={ctx.browse} />}
      {kind === 'command' && <CommandFields node={node} update={update} />}
      {kind === 'divider' && <p className="dk-note">A line between the items before it and the ones after it.</p>}

      {problems.length ? (
        <div className="dk-problems">
          {problems.map(p => <div key={p} className="dk-problem"><Icon name="warning" /><span>{p}</span></div>)}
        </div>
      ) : null}

      <div className="dk-actions">
        <IconButton icon="arrow_upward" title="Move left" disabled={index === 0} onClick={() => ctx.moveBy(node, -1)} />
        <IconButton icon="arrow_downward" title="Move right" disabled={index === ctx.items.length - 1} onClick={() => ctx.moveBy(node, 1)} />
        <span className="grow" />
        {kind !== 'divider' && <button type="button" className="settings-btn dk-small" onClick={tryIt} disabled={problems.length > 0}>Try It</button>}
        <button type="button" className="settings-btn dk-small" onClick={() => ctx.duplicate(node)}>Duplicate</button>
        <button type="button" className="settings-btn dk-small dk-danger" onClick={() => ctx.remove(node)} data-testid="dk-delete">Remove</button>
      </div>
      {tryMsg && <div className={`dk-try-msg ${tryMsg.error ? 'error' : ''}`}>{tryMsg.text}</div>}
    </div>
  )
}

const Preview = ({ items, selectedKey, select, problems, light }) => (
  <div data-testid="dk-preview">
    <div className="dk-preview-head">
      <span className="title">Preview</span>
      <span className="hint">Click an item to edit it.</span>
    </div>
    <div className="dk-stage">
      <div className={`dk-p-dock ${light ? 'light' : ''}`} data-testid="dk-preview-dock">
        {items.length ? items.map(n => kindOf(n) === 'divider'
          ? <div key={n._k} className={`dk-p-sep ${selectedKey === n._k ? 'selected' : ''}`} onClick={() => select(n._k)} title="Divider" />
          : (
            <div key={n._k} className={`dk-p-item ${selectedKey === n._k ? 'selected' : ''}`} title={shownLabel(n)} onClick={() => select(n._k)} data-testid="dk-preview-item">
              <Icon name={shownIcon(n)} />
              {problems.has(n._k) ? <span className="dk-p-warn" /> : null}
            </div>
          ))
          : <div className="dk-p-empty">Empty dock</div>}
      </div>
    </div>
    <div className="dk-p-note">Apps that have a window open but aren't in the dock show after these, past a divider.</div>
  </div>
)

// ── The page ────────────────────────────────────────────────────────────────

const DockSettings = () => {
  const [managers, setManagers] = React.useState(readManagers)
  const dockId = managers.dockManager || 'default'
  const [appearance, setAppearance] = React.useState(() => {
    try { return platform.host.getAppearance() } catch (_) { return 'dark' }
  })
  React.useEffect(() => {
    let sub
    try { sub = platform.host.appearance$.subscribe(a => setAppearance(a)) } catch (_) {}
    return () => sub && sub.unsubscribe()
  }, [])

  const updateManagers = (patch) => {
    const next = { ...managers, ...patch }
    setManagers(next)
    try { writeManagers(next) } catch (err) { console.warn('[settings/dock] could not save', MANAGERS_PATH, err) }
  }
  const chooseStyle = (id) => {
    updateManagers({ dockManager: id })
    platform.host.callCommand('open-vfs-dock', id)
  }

  // ── Items editor (the same model as Settings › Context Menu) ──
  const initial = React.useMemo(() => {
    const file = readDockFile()
    if (draft && draft.fileText === (file.text ?? null)) return { ...draft, file }
    return { items: file.items, rest: file.rest || {}, baseline: file.error ? null : serialize(file.items, file.rest), fileText: file.text ?? null, file }
  }, [])
  const [items, setItems] = React.useState(initial.items)
  const [rest, setRest] = React.useState(initial.rest || {})
  const [baseline, setBaseline] = React.useState(initial.baseline)
  const [fileText, setFileText] = React.useState(initial.fileText)
  const [selectedKey, setSelectedKey] = React.useState(initial.selectedKey || null)
  const [history, setHistory] = React.useState(initial.history || { past: [], future: [] })
  const [banner, setBanner] = React.useState(() => {
    const f = initial.file
    if (f.error) return { error: true, text: `${DOCK_FILE} isn't valid (${f.error}), so the dock is empty.` }
    if (f.missing) return { error: false, text: `There's no ${DOCK_FILE} yet, so the dock shows its built-in apps.` }
    if (f.dropped) return { error: false, text: `${f.dropped} entr${f.dropped === 1 ? 'y' : 'ies'} in the file weren't dock items and will be left out when you save.` }
    return null
  })
  const [status, setStatus] = React.useState(null)
  const [jsonMode, setJsonMode] = React.useState(false)
  const [jsonText, setJsonText] = React.useState('')
  const [jsonError, setJsonError] = React.useState(null)
  const [picker, setPicker] = React.useState(null)
  const [drop, setDrop] = React.useState(null)
  const [dragKey, setDragKey] = React.useState(null)
  const lastEdit = React.useRef({ tag: null, at: 0 })
  const browse = React.useRef(null)
  const statusTimer = React.useRef(null)

  const apps = React.useMemo(listInstalledApps, [])
  const sections = React.useMemo(readSettingsSections, [])
  const text = React.useMemo(() => serialize(items, rest), [items, rest])
  const dirty = baseline === null ? items.length > 0 || fileText !== null : text !== baseline
  const problems = React.useMemo(() => collectProblems(items), [items])

  React.useEffect(() => {
    draft = dirty ? { items, rest, baseline, fileText, selectedKey, history } : null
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

  const scrollTo = (key) => setTimeout(() => {
    const el = document.querySelector(`.dk-node[data-key="${key}"] > .dk-item-row`)
    if (el && el.scrollIntoView) el.scrollIntoView({ block: 'nearest', behavior: 'smooth' })
  }, 30)
  const select = (key) => { setSelectedKey(key); if (key) scrollTo(key) }

  const selectedIndex = selectedKey ? items.findIndex(n => n._k === selectedKey) : -1
  const add = (kind) => {
    const node = makeItem(kind)
    const index = selectedIndex >= 0 ? selectedIndex + 1 : items.length
    commit([...items.slice(0, index), node, ...items.slice(index)])
    setSelectedKey(node._k)
    scrollTo(node._k)
  }
  const updateNodeByKey = (key, fn, field) => {
    if (!items.some(n => n._k === key)) return
    commit(items.map(n => n._k === key ? fn(n) : n), field ? `${field}:${key}` : null)
  }
  const moveTo = (key, index) => {
    const from = items.findIndex(n => n._k === key)
    if (from < 0) return
    const node = items[from]
    const without = items.filter(n => n._k !== key)
    const at = Math.max(0, Math.min(without.length, index))
    if (at === from) return
    commit([...without.slice(0, at), node, ...without.slice(at)])
  }
  const moveBy = (node, delta) => {
    const i = items.findIndex(n => n._k === node._k)
    if (i < 0 || i + delta < 0 || i + delta >= items.length) return
    moveTo(node._k, i + delta)
  }
  const duplicate = (node) => {
    const i = items.findIndex(n => n._k === node._k)
    const copy = { ...node, _k: newKey(), id: newId() }
    delete copy._plain
    commit([...items.slice(0, i + 1), copy, ...items.slice(i + 1)])
    setSelectedKey(copy._k)
  }
  const remove = (node) => {
    const i = items.findIndex(n => n._k === node._k)
    const without = items.filter(n => n._k !== node._k)
    commit(without)
    const next = without[Math.min(i, without.length - 1)]
    setSelectedKey(next ? next._k : null)
    flash(`Removed "${shownLabel(node) || KIND_LABELS[kindOf(node)]}". Undo brings it back.`)
  }

  // Runs an item the way the dock does (src/core/layout/index.tsx runDockItem).
  const runItem = (n) => {
    const args = Array.isArray(n.args) ? n.args : []
    const kind = kindOf(n)
    if (kind === 'app') {
      const c = platform.host.getCommand(n.command)
      return c && c.meta && c.meta.callable ? platform.host.callCommand(n.command, ...args) : platform.host.openWindow(n.command, ...args)
    }
    if (kind === 'file') return platform.host.exec(platform, n.open)
    if (typeof n.cmd === 'string') return platform.host.execCommand(n.cmd, platform, ...args)
    return platform.host.callCommand(n.command, ...args)
  }

  // Drag and drop: before or after a row. The drag and its target live in refs
  // too: drop can fire before React has re-rendered after the last dragover.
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
    try { e.dataTransfer.setData('text/x-wos-dock-item', node._k); e.dataTransfer.setData('text/plain', shownLabel(node)) } catch (_) {}
  }
  const onDragEnd = () => { dragRef.current = null; setDragKey(null); showDrop(null) }
  const onDragOver = (e, target) => {
    const key = dragRef.current
    if (!key) return
    e.stopPropagation()
    if (key === target._k) { showDrop(null); return }
    const r = e.currentTarget.getBoundingClientRect()
    const pos = (e.clientY - r.top) / r.height < 0.5 ? 'before' : 'after'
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
    const without = items.filter(n => n._k !== key)
    const t = without.findIndex(n => n._k === d.key)
    if (t < 0) return
    moveTo(key, d.pos === 'before' ? t : t + 1)
    setSelectedKey(key)
  }

  const onRowKey = (e, node) => {
    if (e.target !== e.currentTarget) return
    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); select(selectedKey === node._k ? null : node._k) }
    else if ((e.key === 'Delete' || e.key === 'Backspace') && selectedKey === node._k) { e.preventDefault(); remove(node) }
    else if (e.altKey && (e.key === 'ArrowUp' || e.key === 'ArrowLeft')) { e.preventDefault(); moveBy(node, -1) }
    else if (e.altKey && (e.key === 'ArrowDown' || e.key === 'ArrowRight')) { e.preventDefault(); moveBy(node, 1) }
    else if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
      e.preventDefault()
      const rows = [...document.querySelectorAll('.dk-list .dk-item-row')]
      const i = rows.indexOf(e.currentTarget)
      const next = rows[i + (e.key === 'ArrowUp' ? -1 : 1)]
      if (next) next.focus()
    }
  }

  const applyJson = () => {
    try {
      const { items: next, rest: nextRest, dropped } = normalize(JSON.parse(jsonText))
      if (serialize(next, nextRest) !== text) { commit(next); setRest(nextRest) }
      setJsonError(null)
      setJsonMode(false)
      setSelectedKey(null)
      if (dropped) flash(`${dropped} entr${dropped === 1 ? 'y was' : 'ies were'} not dock items and were left out.`)
      return { items: next, rest: nextRest }
    } catch (err) {
      setJsonError(err && err.message ? err.message : String(err))
      return null
    }
  }
  const save = () => {
    let toWrite = text
    if (jsonMode) {
      const next = applyJson()
      if (!next) return
      toWrite = serialize(next.items, next.rest)
    }
    try {
      fs.writeFileSync(DOCK_FILE, toWrite)
      setBaseline(toWrite)
      setFileText(toWrite)
      setBanner(null)
      draft = null
      try { platform.host.callCommand('reload-dock-items') } catch (_) {}
      flash('Saved. The dock shows it now.', 'saved')
    } catch (err) {
      flash(`Couldn't save: ${err && err.message ? err.message : err}`, 'error')
    }
  }
  const revert = () => {
    const file = readDockFile()
    commit(file.items)
    setRest(file.rest || {})
    setBaseline(file.error ? null : serialize(file.items, file.rest))
    setFileText(file.text ?? null)
    setSelectedKey(null)
    setJsonMode(false)
    flash('Back to the saved dock.')
  }
  const loadDefaults = async () => {
    try {
      const res = await fetch(DEFAULT_DOCK_URL, { cache: 'no-cache', credentials: 'omit' })
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      const { items: next } = normalize(await res.json())
      commit(next)
      setSelectedKey(null)
      setJsonMode(false)
      setBanner(null)
      flash('The default dock is loaded. Save to use it.')
    } catch (err) {
      flash(`Couldn't load the default dock: ${err && err.message ? err.message : err}`, 'error')
    }
  }
  const openJson = () => {
    setJsonText(initial.file.error && !history.past.length && !items.length && fileText ? fileText : text)
    setJsonError(null)
    setJsonMode(true)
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

  const problemCount = problems.size
  const ctx = {
    items, selectedKey, select, problems, drop, dragKey,
    onDragStart, onDragEnd, onDragOver, onDrop, onRowKey,
    updateNode: updateNodeByKey, moveBy, duplicate, remove, runItem,
    apps, sections, browse,
  }
  const statusClass = status ? status.kind : (dirty ? 'dirty' : 'clean')
  const statusText = status ? status.text
    : dirty ? `Unsaved changes${problemCount ? ` · ${problemCount} item${problemCount === 1 ? ' needs' : 's need'} attention` : ''}`
    : problemCount ? `${problemCount} item${problemCount === 1 ? ' needs' : 's need'} attention` : 'Saved'
  const addLabel = selectedIndex >= 0 ? `after "${shownLabel(items[selectedIndex]) || KIND_LABELS[kindOf(items[selectedIndex])]}"` : 'the end of the dock'

  return (
    <div className="settings-page dk-page" onKeyDown={onPageKey}>
      <style>{CSS}</style>
      <h1 className="settings-page-title">Dock</h1>
      <p className="settings-page-subtitle">Choose a dock, its colors, and what it holds.</p>

      <div className="dk-section">Style</div>
      <StylePicker active={dockId} onSelect={chooseStyle} />
      {dockId !== 'none' && (
        <div className="dk-row">
          <div className="dk-row-text">
            <span className="dk-row-title">Keep windows above the dock</span>
            <span className="dk-row-desc">Reserves the dock's height at the bottom, so windows never go behind it.</span>
          </div>
          <input type="checkbox" checked={managers.occupyBottom === true} data-testid="dk-occupy"
            onChange={e => { updateManagers({ occupyBottom: e.target.checked }); platform.host.callCommand('set-dock-occupy', e.target.checked) }} />
        </div>
      )}

      <div className="dk-section">Look</div>
      <LookSettings dockId={dockId} />

      <div className="dk-section">Items</div>
      <div className="dk-bar">
        <div className={`dk-status ${statusClass}`} data-testid="dk-status"><span className="dot" /><span className="dk-status-text">{statusText}</span></div>
        <IconButton icon="undo" title="Undo" onClick={undo} disabled={!history.past.length} testId="dk-undo" />
        <IconButton icon="redo" title="Redo" onClick={redo} disabled={!history.future.length} testId="dk-redo" />
        <button type="button" className="settings-btn dk-small" onClick={revert} disabled={!dirty && !jsonMode} data-testid="dk-revert">Revert</button>
        <button type="button" className="settings-btn dk-small primary" onClick={save} disabled={!dirty && !jsonMode} data-testid="dk-save">Save</button>
      </div>

      {banner && (
        <div className={`dk-banner ${banner.error ? 'error' : ''}`}>
          <Icon name={banner.error ? 'error' : 'info'} />
          <span>{banner.text}</span>
          <button type="button" className="settings-btn dk-small" onClick={loadDefaults}>Start From the Default Dock</button>
          {banner.error && <button type="button" className="settings-btn dk-small" onClick={openJson}>Fix the JSON</button>}
        </div>
      )}

      {!jsonMode && (
        <>
          <div className="dk-add" data-testid="dk-add">
            <span className="dk-add-label">Add</span>
            <button type="button" className="settings-btn" onClick={() => add('app')}><Icon name="apps" />App</button>
            <button type="button" className="settings-btn" onClick={() => add('file')}><Icon name="description" />File</button>
            <button type="button" className="settings-btn" onClick={() => add('command')}><Icon name="bolt" />Command</button>
            <button type="button" className="settings-btn" onClick={() => add('divider')}><Icon name="horizontal_rule" />Divider</button>
          </div>
          <div className="dk-add-target">Adds {selectedIndex >= 0 ? '' : 'to '}{addLabel}.</div>
        </>
      )}

      <div className="dk-layout">
        <div>
          {jsonMode ? (
            <div className="dk-json">
              <textarea value={jsonText} spellCheck={false} onChange={e => setJsonText(e.target.value)} data-testid="dk-json" />
              {jsonError && <div className="dk-json-error">{jsonError}</div>}
              <div className="dk-foot">
                <button type="button" className="settings-btn dk-small primary" onClick={applyJson}>Apply</button>
                <button type="button" className="settings-btn dk-small" onClick={() => { setJsonMode(false); setJsonError(null) }}>Cancel</button>
              </div>
            </div>
          ) : (
            <div className="dk-list" role="list" aria-label="Dock items" onDrop={e => e.preventDefault()}>
              {items.length
                ? items.map(n => <ItemRow key={n._k} node={n} ctx={ctx} />)
                : <div className="dk-list-empty">The dock is empty. Use Add above, or start from the default dock.</div>}
            </div>
          )}
        </div>
        <div className="dk-preview-col">
          <Preview items={items} selectedKey={selectedKey} select={select} problems={problems} light={appearance === 'light'} />
        </div>
      </div>

      <div className="dk-foot">
        {!jsonMode && <button type="button" className="settings-btn dk-small" onClick={openJson} data-testid="dk-edit-json">Edit as JSON</button>}
        <button type="button" className="settings-btn dk-small" onClick={loadDefaults} data-testid="dk-defaults">Restore the Default Dock</button>
      </div>
      <p className="settings-hint">
        Items are saved to <code>{DOCK_FILE}</code>, in the same format as the desktop menu's items.
        Keys: <code>⌘/Ctrl S</code> saves, <code>⌘/Ctrl Z</code> undoes, <code>Alt ↑/↓</code> moves the focused item.
      </p>

      {picker && (
        <FilePicker
          title={picker.mode === 'folder' ? 'Choose a folder for the dock' : 'Choose a file for the dock'}
          initialDir={picker.dir}
          mode={picker.mode === 'folder' ? 'folder' : undefined}
          onSelect={p => browse.current && browse.current(p)}
          onClose={() => setPicker(null)}
        />
      )}
    </div>
  )
}

platform.getService('settings').registerSection('14-dock', (container) => {
  const root = ReactDOM.createRoot(container)
  root.render(React.createElement(DockSettings))
  return () => setTimeout(() => root.unmount(), 0)
}, {
  title: 'Dock',
  icon: 'dock_to_bottom',
  color: '#30b0c7',
})
