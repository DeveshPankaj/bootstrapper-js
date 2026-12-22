const React    = platform.getService('React')
const ReactDOM = platform.getService('ReactDOM')
const { useState, useEffect, useRef } = React

// ── Persistence ─────────────────────────────────────────────────────────────
const PINNED_KEY  = 'app_drawer_pinned'
const RECENT_KEY  = 'app_drawer_recent'
const DEFAULT_PIN = ['explorer','ui.notepad','ui.terminal','ui.audioplayer','ui.settings','ui.pkg-manager']

const getPinned = () => { try { return JSON.parse(localStorage.getItem(PINNED_KEY) || JSON.stringify(DEFAULT_PIN)) } catch { return DEFAULT_PIN } }
const savePinned = v => localStorage.setItem(PINNED_KEY, JSON.stringify(v))
const getRecent  = () => { try { return JSON.parse(localStorage.getItem(RECENT_KEY) || '[]') } catch { return [] } }
const addRecent  = name => {
  const r = getRecent().filter(n => n !== name); r.unshift(name)
  localStorage.setItem(RECENT_KEY, JSON.stringify(r.slice(0, 10)))
}

// ── Build app list purely from registered commands ───────────────────────────
function mergeCommands(dynamicCmds) {
  const seen = new Set()
  return (dynamicCmds || [])
    .filter(cmd => {
      if (!cmd.meta?.title || !cmd.meta?.icon) return false
      if (cmd.meta?.callable === false) return false  // internal/fallback registrations
      if (seen.has(cmd.name)) return false             // deduplicate by name (latest wins)
      seen.add(cmd.name)
      return true
    })
    .map(cmd => ({ name: cmd.name, title: cmd.meta.title, icon: cmd.meta.icon, cat: cmd.meta.category || 'Other' }))
    .sort((a, b) => a.title.localeCompare(b.title))
}

// ── One-time CSS injection ───────────────────────────────────────────────────
function injectCSS() {
  if (document.getElementById('__ad-css__')) return
  const s = document.createElement('style'); s.id = '__ad-css__'
  // Spatial glass look: the --vs-* tokens live on the desktop document (src/shared/glass.ts)
  // and follow the light/dark mode (data-appearance on its root).
  s.textContent = `
    @keyframes __ad-in__ { from{opacity:0;transform:scale(.98)} to{opacity:1;transform:scale(1)} }
    #__app-drawer-root__{ animation:__ad-in__ .16s ease; background:rgba(18,18,22,.42); color:var(--vs-text,#fff); }
    :root[data-appearance="light"] #__app-drawer-root__{ background:rgba(246,246,250,.46); }
    .ad-card{ color:var(--vs-text,#fff); }
    .ad-ico{ background:var(--vs-surface,rgba(255,255,255,.08)); box-shadow:var(--vs-surface-shadow,none), inset 0 0 0 1px var(--vs-surface-rim,rgba(255,255,255,.18)); transition:background .15s,transform .15s; }
    .ad-ico .material-symbols-outlined{ color:var(--vs-text,#fff); font-variation-settings:'FILL' 0,'wght' 300; }
    .ad-card:hover .ad-ico{ background:var(--vs-fill-3,rgba(255,255,255,.16)); transform:scale(1.07); }
    .ad-card:active .ad-ico{ transform:scale(.94); }
    .ad-label{ color:var(--vs-text,#fff); }
    .ad-search{ outline:none; background:var(--vs-surface,rgba(255,255,255,.12)); border:0; box-shadow:inset 0 0 0 1px var(--vs-surface-rim,rgba(255,255,255,.2)), var(--vs-surface-shadow,none); color:var(--vs-text,#fff); font-family:inherit; }
    .ad-search::placeholder{ color:var(--vs-text-3,rgba(255,255,255,.4)); }
    .ad-search:focus{ box-shadow:inset 0 0 0 1px var(--vs-surface-rim,rgba(255,255,255,.2)), 0 0 0 2px var(--vs-selected-rim,rgba(255,255,255,.55)); }
    .ad-muted{ color:var(--vs-text-3,rgba(255,255,255,.4)); }
    .ad-cat{ border:0; background:var(--vs-surface,rgba(255,255,255,.07)); box-shadow:inset 0 0 0 1px var(--vs-surface-rim,rgba(255,255,255,.15)); color:var(--vs-text-2,rgba(255,255,255,.75)); font-family:inherit; transition:background .15s; }
    .ad-cat:hover{ background:var(--vs-fill-3,rgba(255,255,255,.1)); }
    .ad-cat.active{ background:var(--vs-strong,#fff); color:var(--vs-on-strong,#000); box-shadow:none; font-weight:700; }
    .ad-sec{ color:var(--vs-text-3,rgba(255,255,255,.38)); }
    .ad-divider{ background:var(--vs-separator,rgba(255,255,255,.09)); }
    .ad-menu{ background:var(--vs-menu-bg,#1e1f2e); backdrop-filter:blur(30px) saturate(170%); -webkit-backdrop-filter:blur(30px) saturate(170%); box-shadow:var(--vs-surface-shadow,0 12px 36px rgba(0,0,0,.6)), inset 0 0 0 1px var(--vs-stroke,rgba(255,255,255,.12)); color:var(--vs-text,#fff); padding:5px; }
    .ad-menu-item{ color:var(--vs-text,#fff); border-radius:10px; }
    .ad-menu-item:hover{ background:var(--vs-fill-2,rgba(255,255,255,.08)); }
    .ad-dialog{ background:var(--vs-dialog-bg,#1e1f2e); backdrop-filter:blur(36px) saturate(170%); -webkit-backdrop-filter:blur(36px) saturate(170%); box-shadow:var(--vs-surface-shadow,none), inset 0 0 0 1px var(--vs-stroke,rgba(255,255,255,.12)); color:var(--vs-text,#fff); }
    .ad-input{ background:var(--vs-recessed,rgba(255,255,255,.08)); border:0; color:var(--vs-text,#fff); font-family:inherit; }
    .ad-input::placeholder{ color:var(--vs-text-3,rgba(255,255,255,.4)); }
    .ad-btn{ border:0; border-radius:999px; background:var(--vs-fill-2,transparent); box-shadow:inset 0 0 0 1px var(--vs-stroke,rgba(255,255,255,.15)); color:var(--vs-text,#fff); font-family:inherit; cursor:pointer; }
    .ad-btn.primary{ background:var(--vs-strong,#fff); color:var(--vs-on-strong,#000); box-shadow:none; font-weight:600; }
    .ad-btn:disabled{ opacity:.45; cursor:not-allowed; }
  `
  document.head.appendChild(s)
}

// ── "Open with file" modal ───────────────────────────────────────────────────
function OpenWithModal({ cmd, onClose }) {
  const [path, setPath] = useState('')
  const inputRef = useRef(null)
  useEffect(() => { setTimeout(() => inputRef.current?.focus(), 50) }, [])

  const confirm = () => {
    const p = path.trim()
    if (!p) return
    onClose()
    try {
      // open-window so the window manager passes body+props correctly; the path
      // travels as a value, never as DSL source (audit APP-1/KRN-3)
      platform.host.openWindow(cmd.name, p)
    } catch(e) {
      try { platform.host.callCommand('notify', { title:'Open error', body:String(e.message||e), duration:3000 }) } catch(_){}
    }
  }

  return React.createElement('div', {
    style:{ position:'fixed', inset:0, zIndex:100001, display:'flex', alignItems:'center', justifyContent:'center', background:'rgba(0,0,0,.25)' },
    onMouseDown: e => { if (e.target === e.currentTarget) onClose() }
  },
    React.createElement('div', { className:'ad-dialog', style:{ borderRadius:22, padding:24, width:440, display:'flex', flexDirection:'column', gap:14 } },
      React.createElement('div', { style:{ fontSize:14, fontWeight:700, display:'flex', alignItems:'center', gap:8 } },
        React.createElement('span', { className:'material-symbols-outlined', style:{ fontSize:18, opacity:.7 } }, cmd.icon),
        `Open with ${cmd.title}`
      ),
      React.createElement('div', { className:'ad-muted', style:{ fontSize:12 } }, 'Enter a VFS file path to open with this app:'),
      React.createElement('input', {
        ref: inputRef,
        value: path,
        onChange: e => setPath(e.target.value),
        onKeyDown: e => { if (e.key==='Enter') confirm(); if (e.key==='Escape') onClose() },
        placeholder: '/home/user1/data.csv',
        className:'ad-input',
        style:{ padding:'10px 14px', borderRadius:12, fontSize:13, outline:'none', width:'100%', boxSizing:'border-box' }
      }),
      React.createElement('div', { style:{ display:'flex', gap:8, justifyContent:'flex-end' } },
        React.createElement('button', { onClick:onClose, className:'ad-btn', style:{ padding:'7px 18px', fontSize:12.5 } }, 'Cancel'),
        React.createElement('button', { onClick:confirm, disabled:!path.trim(), className:'ad-btn primary', style:{ padding:'7px 18px', fontSize:12.5 } }, 'Open')
      )
    )
  )
}

// ── Overlay singleton ────────────────────────────────────────────────────────
let _el = null, _root = null

function closeDrawer() {
  if (!_el) return
  try { _root?.unmount() } catch(_) {}
  _el.remove(); _el = null; _root = null
}

function openDrawer() {
  if (_el) { closeDrawer(); return }   // toggle
  injectCSS()

  const el = document.createElement('div')
  el.id = '__app-drawer-root__'
  el.style.cssText = [
    'position:fixed','inset:0','z-index:99999',
    'backdrop-filter:blur(40px) saturate(170%)',
    '-webkit-backdrop-filter:blur(40px) saturate(170%)',
    'display:flex','flex-direction:column','align-items:center',
    'justify-content:flex-start','padding-top:64px',
    'overflow-y:auto','box-sizing:border-box',
    'font-family:var(--vs-font,system-ui,-apple-system,\'Segoe UI\',sans-serif)',
  ].join(';')

  // Close on backdrop click (not on content)
  el.addEventListener('mousedown', e => { if (e.target === el) closeDrawer() })
  document.body.appendChild(el)
  _el = el
  _root = ReactDOM.createRoot(el)
  _root.render(React.createElement(AppDrawer, { onClose: closeDrawer }))
}

// ── App icon card ────────────────────────────────────────────────────────────
function AppCard({ cmd, size, onLaunch, onContext }) {
  const big = size !== 'sm'
  const [hov, setHov] = useState(false)
  return React.createElement('div', {
    className: 'ad-card',
    style: { display:'flex', flexDirection:'column', alignItems:'center', gap: big?8:6, padding: big?'14px 8px 10px':'9px 6px 7px', borderRadius:16, cursor:'pointer', minWidth:big?86:70, textAlign:'center', userSelect:'none' },
    onClick: () => onLaunch(cmd.name),
    onContextMenu: e => { e.preventDefault(); onContext && onContext(e, cmd) },
    title: cmd.title,
    onMouseEnter: () => setHov(true),
    onMouseLeave: () => setHov(false),
  },
    React.createElement('div', {
      className: 'ad-ico',
      style: { width:big?60:46, height:big?60:46, borderRadius:'50%', display:'flex', alignItems:'center', justifyContent:'center' }
    },
      React.createElement('span', { className:'material-symbols-outlined', style:{ fontSize:big?28:21 } }, cmd.icon)
    ),
    React.createElement('span', {
      className: 'ad-label',
      style: { fontSize:big?12:10.5, fontWeight:500, lineHeight:1.3, maxWidth:big?78:64, overflow:'hidden', textOverflow:'ellipsis', whiteSpace:'nowrap', width:'100%' }
    }, cmd.title)
  )
}

// ── Main component ───────────────────────────────────────────────────────────
function AppDrawer({ onClose }) {
  const [cmds,     setCmds]     = useState(() => { try { return mergeCommands(platform.host.commands$.getValue()) } catch(_) { return [] } })
  const [filter,   setFilter]   = useState('')
  const [pinned,   setPinned]   = useState(getPinned)
  const [activeCat,setCat]      = useState('all')
  const [ctx,      setCtx]      = useState(null)   // {cmd, x, y}
  const [openWith, setOpenWith] = useState(null)   // cmd for "open with" modal
  const inputRef = useRef(null)

  useEffect(() => {
    setTimeout(() => inputRef.current?.focus(), 60)
    const onKey = e => {
      if (e.key === 'Escape') {
        if (openWith) { setOpenWith(null); return }
        if (ctx)      { setCtx(null); return }
        filter ? setFilter('') : onClose()
      }
    }
    document.addEventListener('keydown', onKey)
    const onClickOutside = () => setCtx(null)
    document.addEventListener('click', onClickOutside)
    let sub
    try {
      sub = platform.host.commands$.subscribe(dynamic => setCmds(mergeCommands(dynamic)))
    } catch(_) {}
    return () => {
      document.removeEventListener('keydown', onKey)
      document.removeEventListener('click', onClickOutside)
      try { sub?.unsubscribe() } catch(_) {}
    }
  }, [])

  // As the dock starts an app (runDockItem, src/core/layout/index.tsx): a `callable` command
  // starts itself (an overlay, or an app that opens its own window); any other app opens in a
  // window. Calling a window app without one does nothing (YouTube Player, Notepad, …).
  const launch = name => {
    addRecent(name); onClose()
    setTimeout(async () => {
      try {
        const cmd = platform.host.getCommand(name)
        if (!cmd) throw new Error(`${name} is not available`)
        if (cmd.meta?.callable === true) await platform.host.callCommand(cmd.name)
        else await platform.host.openWindow(cmd.name)
      }
      catch(e) { try { platform.host.callCommand('notify',{title:'Error',body:String(e.message||e),duration:3000}) } catch(_){} }
    }, 120)
  }

  const togglePin = name => {
    const next = pinned.includes(name) ? pinned.filter(n=>n!==name) : [...pinned, name]
    setPinned(next); savePinned(next)
  }

  const categories = ['all', ...new Set(cmds.map(c=>c.cat))]
  const filtered = filter
    ? cmds.filter(c => c.title.toLowerCase().includes(filter.toLowerCase()))
    : activeCat === 'all' ? cmds : cmds.filter(c => c.cat === activeCat)

  const pinnedCmds = pinned.map(n=>cmds.find(c=>c.name===n)).filter(Boolean)
  const recentCmds = getRecent().map(n=>cmds.find(c=>c.name===n)).filter(Boolean).slice(0,8)
  const showSections = !filter && activeCat === 'all'

  // ── Render ─────────────────────────────────────────────────────────────────
  const wrap = { width:'100%', maxWidth:780, display:'flex', flexDirection:'column', alignItems:'center', gap:22, paddingBottom:40 }

  const secHdr = txt => React.createElement('div', {
    className:'ad-sec',
    style:{ fontSize:11, fontWeight:700, letterSpacing:1.2, textTransform:'uppercase', marginBottom:10, width:'100%' }
  }, txt)

  return React.createElement('div', { style:wrap },

    // Search bar
    React.createElement('div', { style:{ width:'100%', maxWidth:460, position:'relative' } },
      React.createElement('span', { className:'material-symbols-outlined ad-muted', style:{ position:'absolute', left:16, top:'50%', transform:'translateY(-50%)', fontSize:19, pointerEvents:'none', zIndex:1 } }, 'search'),
      React.createElement('input', {
        ref: inputRef,
        className: 'ad-search',
        style:{ width:'100%', padding:'12px 42px 12px 46px', borderRadius:999, fontSize:15, boxSizing:'border-box' },
        placeholder: 'Search applications…',
        value: filter,
        onChange: e => { setFilter(e.target.value); setCat('all') },
        onKeyDown: e => { if (e.key==='Enter' && filtered.length===1) launch(filtered[0].name) }
      }),
      filter && React.createElement('span', {
        className:'material-symbols-outlined ad-muted',
        style:{ position:'absolute', right:14, top:'50%', transform:'translateY(-50%)', fontSize:17, cursor:'pointer' },
        onClick: () => setFilter('')
      }, 'close')
    ),

    // Category pills
    !filter && React.createElement('div', { style:{ display:'flex', gap:6, flexWrap:'wrap', justifyContent:'center' } },
      categories.map(cat =>
        React.createElement('button', {
          key:cat, className:`ad-cat ${activeCat===cat ? 'active' : ''}`,
          onClick:()=>setCat(cat),
          style:{ padding:'5px 15px', borderRadius:999, cursor:'pointer', fontSize:12 }
        }, cat === 'all' ? 'All Apps' : cat)
      )
    ),

    // Pinned
    showSections && pinnedCmds.length > 0 && React.createElement('div', { style:{ width:'100%' } },
      secHdr('Pinned'),
      React.createElement('div', { style:{ display:'flex', gap:6, flexWrap:'wrap' } },
        pinnedCmds.map(cmd => React.createElement(AppCard, { key:cmd.name, cmd, size:'sm', onLaunch:launch, onContext:(e,c)=>setCtx({cmd:c,x:e.clientX,y:e.clientY}) }))
      )
    ),

    // Divider
    showSections && React.createElement('div', { className:'ad-divider', style:{ width:'100%', height:1 } }),

    // Frequent
    showSections && recentCmds.length > 0 && React.createElement('div', { style:{ width:'100%' } },
      secHdr('Frequent'),
      React.createElement('div', { style:{ display:'flex', gap:6, flexWrap:'wrap' } },
        recentCmds.map(cmd => React.createElement(AppCard, { key:cmd.name, cmd, size:'sm', onLaunch:launch, onContext:(e,c)=>setCtx({cmd:c,x:e.clientX,y:e.clientY}) }))
      )
    ),

    // All / Filtered grid
    React.createElement('div', { style:{ width:'100%' } },
      showSections && secHdr('All Apps'),
      filter && React.createElement('div', { className:'ad-sec', style:{ fontSize:11, fontWeight:700, letterSpacing:1.2, textTransform:'uppercase', marginBottom:10 } }, `${filtered.length} result${filtered.length!==1?'s':''}`),
      filtered.length > 0
        ? React.createElement('div', { style:{ display:'grid', gridTemplateColumns:'repeat(auto-fill,minmax(90px,1fr))', gap:4 } },
            filtered.map(cmd => React.createElement(AppCard, { key:cmd.name, cmd, size:'lg', onLaunch:launch, onContext:(e,c)=>setCtx({cmd:c,x:e.clientX,y:e.clientY}) }))
          )
        : React.createElement('div', { className:'ad-muted', style:{ textAlign:'center', padding:'32px 0' } },
            React.createElement('span', { className:'material-symbols-outlined', style:{ fontSize:42 } }, 'search_off'),
            React.createElement('p', { style:{ marginTop:8, fontSize:13 } }, `No results for "${filter}"`)
          )
    ),

    // Context menu
    ctx && React.createElement('div', {
      className:'ad-menu',
      style:{ position:'fixed', top:Math.min(ctx.y, window.innerHeight-180), left:Math.min(ctx.x, window.innerWidth-200), borderRadius:16, zIndex:100001, minWidth:200, overflow:'hidden' },
      onClick: e => e.stopPropagation(),
      onMouseDown: e => e.stopPropagation(),
    },
      React.createElement('div', { className:'ad-sec', style:{ padding:'7px 10px 5px', fontSize:10.5, fontWeight:700, textTransform:'uppercase', letterSpacing:.8 } }, ctx.cmd.title),
      React.createElement('div', { className:'ad-divider', style:{ height:1, margin:'3px 4px' } }),
      ctxItem('open_in_new', 'Launch', () => { launch(ctx.cmd.name); setCtx(null) }),
      ctxItem('folder_open', 'Open with file…', () => { setOpenWith(ctx.cmd); setCtx(null) }),
      React.createElement('div', { className:'ad-divider', style:{ height:1, margin:'3px 4px' } }),
      ctxItem(pinned.includes(ctx.cmd.name) ? 'push_pin':'keep', pinned.includes(ctx.cmd.name) ? 'Unpin':'Pin', () => { togglePin(ctx.cmd.name); setCtx(null) })
    ),

    // Open with modal
    openWith && React.createElement(OpenWithModal, { cmd:openWith, onClose:()=>setOpenWith(null) })
  )
}

function ctxItem(icon, label, onClick) {
  return React.createElement('div', {
    onClick,
    className:'ad-menu-item',
    style:{ padding:'8px 11px', cursor:'pointer', fontSize:13, display:'flex', alignItems:'center', gap:9 }
  },
    React.createElement('span', { className:'material-symbols-outlined', style:{ fontSize:15, opacity:.7 } }, icon),
    label
  )
}

// ── Register command (headless — no window, directly opens overlay) ──────────
platform.host.registerCommand('ui.app-drawer', openDrawer, {
  title: 'App Drawer',
  icon:  'grid_view',
  description: 'Browse and launch all apps',
  callable: true,
})
