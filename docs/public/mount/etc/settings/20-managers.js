// Settings > Managers — window title bar style, desktop icons and the file manager.
// (Themes, colors and window behavior: 06-window-manager.js; the dock: 14-dock.js.)
const React = platform.getService('React')
const ReactDOM = platform.getService('ReactDOM')
const { utils } = platform.getService('settings')
const { fs } = utils

// ─── Managers config (WM style + desktop icons) ───────────────────────────────

const MANAGERS_PATH = '/etc/managers.json'

const WM_OPTIONS = [
    { id: 'default',  label: 'Default',        icon: 'tune',                desc: 'Built-in header with snap zones and full customisation.' },
    { id: 'classic',  label: 'Classic (macOS)', icon: 'radio_button_checked',desc: 'Traffic-light circles left, centred title — macOS look.' },
    { id: 'minimal',  label: 'Minimal (Win)',   icon: 'crop_square',         desc: 'Title left, square ─ □ ✕ controls right — Windows look.' },
    { id: 'ubuntu',   label: 'Ubuntu (GNOME)',  icon: 'fiber_manual_record', desc: 'App icon + title left, coloured circles right — GNOME look.' },
    { id: 'glass',    label: 'Glass',           icon: 'blur_on',             desc: 'Frosted-glass translucent header with dot controls.' },
    { id: 'tiling',   label: 'Tiling',          icon: 'view_quilt',          desc: 'Auto-tiles windows in a grid — no manual sizing needed.' },
    { id: 'canvas',   label: 'Canvas',          icon: 'gesture',             desc: 'Infinite scrollable canvas — click a partial window to bring it into view.' },
]

// Desktop-icon variants — /opt/desktop/<id>.js for every id but 'default',
// which uses /opt/desktop/manager.js. Like the window-chrome styles
// (/opt/wm/<id>.js) and /opt/window-manager.js, they run from the copy that
// ships with the build (/public/mount/...), never from the vfs copy, which is
// view-only (decisions.md D1; src/system/static-code.ts). See
// src/core/layout/index.tsx's DesktopMount/openVfsDesktop for the hot-swap.
const DESKTOP_OPTIONS = [
    { id: 'none',          label: 'None',           icon: 'indeterminate_check_box', desc: 'No desktop icons — a completely empty desktop.' },
    { id: 'default',       label: 'Default',       icon: 'grid_view',       desc: 'Classic desktop icon grid — drag to reorder, double-click to open.' },
    { id: 'windows-tiles', label: 'Windows Tiles',  icon: 'apps',            desc: 'Colourful Live-Tile-style squares with big icons.' },
    { id: 'scifi',         label: 'Sci-Fi HUD',     icon: 'hexagon',         desc: 'Glowing hexagon frames, scanlines, targeting-reticle corners.' },
    { id: 'interactive',   label: 'Interactive',    icon: 'touch_app',       desc: 'Icons magnify and tilt toward the cursor, with a click ripple.' },
]

const readManagers = () => {
    try { return JSON.parse(fs.readFileSync(MANAGERS_PATH, 'utf-8')) }
    catch (_) { return { windowManager: 'default', dockManager: 'default', desktopManager: 'default' } }
}

const writeManagers = (cfg) => {
    if (!fs.existsSync('/etc')) fs.mkdirSync('/etc', { recursive: true })
    fs.writeFileSync(MANAGERS_PATH, JSON.stringify(cfg, null, 2))
}

const openDesktop = (id) => {
    platform.host.callCommand('open-vfs-desktop', id)
}

const OptionList = ({ options, activeId, onSelect }) =>
    React.createElement('div', { style: { display: 'flex', flexDirection: 'column', gap: 6 } },
        options.map(opt =>
            React.createElement('button', {
                key: opt.id,
                style: {
                    display: 'flex', alignItems: 'center', gap: 10,
                    padding: '10px 14px', textAlign: 'left', borderRadius: 16, border: 'none',
                    boxShadow: activeId === opt.id
                        ? 'inset 0 0 0 1.5px var(--vs-selected-rim)'
                        : 'inset 0 0 0 1px var(--vs-stroke)',
                    background: activeId === opt.id ? 'var(--vs-fill-3)' : 'var(--vs-fill)',
                    color: 'inherit', font: 'inherit',
                    cursor: 'pointer', width: '100%',
                },
                onClick: () => onSelect(opt.id),
            },
                React.createElement('span', {
                    className: 'material-symbols-outlined',
                    style: { fontSize: 20, opacity: 0.7, flexShrink: 0 },
                }, opt.icon),
                React.createElement('div', { style: { display: 'flex', flexDirection: 'column', gap: 1 } },
                    React.createElement('span', { style: { fontWeight: 500, fontSize: 13 } }, opt.label),
                    React.createElement('span', { style: { fontSize: 11, opacity: 0.6 } }, opt.desc),
                ),
                activeId === opt.id && React.createElement('span', {
                    className: 'material-symbols-outlined',
                    style: { marginLeft: 'auto', fontSize: 18, color: 'var(--vs-text)', flexShrink: 0 },
                }, 'check_circle'),
            )
        )
    )

// ─── File manager ───────────────────────────────────────────────────────────────
// Apps that declare `fileManager: true` in their command meta (platform.host.getFileManagers);
// Files ('explorer') is the built-in one. The choice is `fileManager` in /etc/managers.json,
// and folders open with it while it is installed (platform.host.getFileManager).

const FileManagerList = ({ activeId, onSelect }) => {
    const [managers, setManagers] = React.useState(() => platform.host.getFileManagers())
    React.useEffect(() => {
        // An app installed or removed while Settings is open shows up at once.
        const sub = platform.host.commands$.subscribe(() => setManagers(platform.host.getFileManagers()))
        return () => sub.unsubscribe()
    }, [])
    // A chosen app that is no longer installed: folders open in Files meanwhile.
    const effective = managers.some(m => m.name === activeId) ? activeId : 'explorer'
    return React.createElement(OptionList, {
        options: managers.map(m => ({
            id: m.name, label: m.title, icon: m.icon,
            desc: m.name === 'explorer' ? 'Built in.' : `Installed app (${m.name}).`,
        })),
        activeId: effective,
        onSelect,
    })
}

// ─── Per-variant settings panel ─────────────────────────────────────────────────
// Polls `getCmd` for the active desktop-icon variant's live schema (an array of
// { key, label, type, value, ... }, as registered by the variant module itself —
// see get-desktop-schema in src/core/layout/index.tsx) and pushes edits through
// `setCmd`, which persists them and re-applies live without a remount.

const SchemaSettingsPanel = ({ getCmd, setCmd, emptyMessage }) => {
    const [schema, setSchema] = React.useState([])

    const refreshSchema = () => {
        try {
            const result = platform.host.callCommand(getCmd)
            setSchema(result && result.schema ? result.schema : [])
        } catch (_) {}
    }

    React.useEffect(() => {
        refreshSchema()
        // Re-read when the active variant changes its schema registration.
        const tid = setInterval(refreshSchema, 2000)
        return () => clearInterval(tid)
    }, [getCmd])

    if (!schema.length) {
        return React.createElement('p', { className: 'hint', style: { margin: '6px 0' } }, emptyMessage)
    }

    const setSetting = (key, value) => {
        setSchema(prev => prev.map(e => e.key === key ? { ...e, value } : e))
        platform.host.callCommand(setCmd, { key, value })
    }

    return React.createElement('div', { style: { display: 'flex', flexDirection: 'column', gap: 4 } },
        schema.map(entry =>
            React.createElement('div', {
                key: entry.key,
                style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '10px 14px', borderRadius: 14, background: 'var(--vs-fill)', boxShadow: 'inset 0 0 0 1px var(--vs-stroke)' },
            },
                React.createElement('span', { style: { fontSize: 12, opacity: 0.8 } }, entry.label),
                entry.type === 'color'
                    ? React.createElement('input', {
                        type: 'color',
                        value: entry.value,
                        onChange: e => setSetting(entry.key, e.target.value),
                    })
                    : entry.type === 'toggle'
                    ? React.createElement('input', {
                        type: 'checkbox',
                        checked: !!entry.value,
                        onChange: e => setSetting(entry.key, e.target.checked),
                    })
                    : entry.type === 'range'
                    ? React.createElement('div', { style: { display: 'flex', alignItems: 'center', gap: 6 } },
                        React.createElement('input', {
                            type: 'range',
                            min: entry.min ?? 0, max: entry.max ?? 1, step: entry.step ?? 0.1,
                            value: entry.value,
                            onChange: e => setSetting(entry.key, Number(e.target.value)),
                            style: { width: 100 },
                        }),
                        React.createElement('span', { style: { fontSize: 11, minWidth: 28, textAlign: 'right', opacity: 0.6 } }, entry.value),
                    )
                    : entry.type === 'select'
                    ? React.createElement('select', {
                        value: entry.value,
                        onChange: e => setSetting(entry.key, e.target.value),
                        style: { fontSize: 12 },
                    }, (entry.options || []).map(o => React.createElement('option', { key: o, value: o }, o)))
                    : null
            )
        )
    )
}

// ─── Main component ────────────────────────────────────────────────────────────

const ManagersSettings = () => {
    const [cfg, setCfg] = React.useState(readManagers)

    const update = (patch) => {
        const next = { ...cfg, ...patch }
        setCfg(next)
        writeManagers(next)
    }

    // Colors, themes and window behavior live in Settings › Window Manager; this
    // page picks the components themselves.
    return React.createElement('div', { className: 'settings-page', style: { display: 'flex', flexDirection: 'column', gap: 8 } },
        React.createElement('h1', { className: 'settings-page-title' }, 'Managers'),
        React.createElement('p', { className: 'settings-page-subtitle' },
            'Pick the window title bar style, the desktop icons and the file manager. Colors and themes are under Window Manager, and the dock has its own page, Dock.'
        ),

        // ── Window Manager style ──
        React.createElement('p', { className: 'muted-small', style: { margin: '12px 0 4px' } }, 'WINDOW CHROME'),
        React.createElement('p', { className: 'hint', style: { margin: '0 0 6px' } },
            'Applies to windows opened after switching.'
        ),
        React.createElement(OptionList, {
            options: WM_OPTIONS,
            activeId: cfg.windowManager,
            onSelect: (id) => update({ windowManager: id }),
        }),

        // ── Desktop icons ──
        React.createElement('p', { className: 'muted-small', style: { margin: '16px 0 4px' } }, 'DESKTOP ICONS'),
        React.createElement('p', { className: 'hint', style: { margin: '0 0 6px' } },
            'How files in your home directory render on the desktop. Switching applies immediately.'
        ),
        React.createElement(OptionList, {
            options: DESKTOP_OPTIONS,
            activeId: cfg.desktopManager || 'default',
            onSelect: (id) => { update({ desktopManager: id }); openDesktop(id) },
        }),

        // ── File manager ──
        React.createElement('p', { className: 'muted-small', style: { margin: '16px 0 4px' } }, 'FILE MANAGER'),
        React.createElement('p', { className: 'hint', style: { margin: '0 0 6px' } },
            'Opens folders everywhere: the desktop, Spotlight, links and "Open in Files". Installed apps that are file managers appear here.'
        ),
        React.createElement(FileManagerList, {
            activeId: cfg.fileManager || 'explorer',
            onSelect: (id) => update({ fileManager: id }),
        }),

        // ── Active desktop-icon variant settings ──
        React.createElement('p', { className: 'muted-small', style: { margin: '16px 0 4px' } }, 'DESKTOP ICON SETTINGS'),
        React.createElement(SchemaSettingsPanel, {
            getCmd: 'get-desktop-schema', setCmd: 'set-desktop-setting',
            emptyMessage: 'This desktop icon variant has no configurable settings.',
        }),

        // ── VFS config files ──
        React.createElement('p', { className: 'muted-small', style: { margin: '20px 0 6px' } }, 'VFS CONFIGURATION FILES'),
        React.createElement('div', { style: { display: 'flex', flexDirection: 'column', gap: 4 } },
            [
                { path: '/opt/desktop/manager.js', label: 'Desktop icons ("Default" variant)', desc: 'Reference copy, view-only: desktop variants run from the copy that ships with the build, so editing this file changes nothing. Pick a different variant above.' },
                { path: '/etc/contextmenu.json',   label: 'Desktop context menu',   desc: 'JSON array of { id, type, title, cmd } items.' },
                { path: '/opt/window-manager.js',  label: 'WM behavior script',     desc: 'Reference copy, view-only: per-window event wiring runs from the copy that ships with the build, loaded once at startup — editing this file changes nothing.' },
            ].map(({ path, label, desc }) =>
                React.createElement('div', {
                    key: path,
                    style: { background: 'var(--vs-fill)', boxShadow: 'inset 0 0 0 1px var(--vs-stroke)', borderRadius: 14, padding: '10px 14px', cursor: 'pointer' },
                    // the path travels as a value, never as DSL source (audit KRN-3)
                    onClick: () => platform.host.openWindow('ui.notepad', path),
                    title: 'Open in editor',
                },
                    React.createElement('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center' } },
                        React.createElement('span', { style: { fontWeight: 500, fontSize: 12 } }, label),
                        React.createElement('span', { className: 'material-symbols-outlined', style: { fontSize: 14, opacity: 0.5 } }, 'edit'),
                    ),
                    React.createElement('span', { style: { fontSize: 11, opacity: 0.55 } }, path),
                    React.createElement('span', { style: { fontSize: 11, opacity: 0.45, marginTop: 2, display: 'block' } }, desc),
                )
            )
        ),
    )
}

platform.getService('settings').registerSection('20-managers', (container, api) => {
    const root = ReactDOM.createRoot(container)
    root.render(React.createElement(ManagersSettings))
    return () => setTimeout(() => root.unmount(), 0)
}, {
    title: 'Managers',
    icon: 'window',
    color: '#636366',
})
