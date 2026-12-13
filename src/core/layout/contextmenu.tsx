import { Platform } from '@shared/index'
import React from 'react'
import { loadSystemModule } from '../../system/static-code'

const platform = Platform.getInstance()

const MENU_ITEM_TEMPLATE_PATH = '/usr/lib/ui/menuItem.js'

// A menu entry (audit KRN-3/WIN-2, decisions.md D9). What a selection does is
// data, never generated code:
// - `onSelect`: a function — for callers in this origin that build menus in code;
// - `command` + `args`: run that command with `args` as values; `window: true`
//   opens it in a new window (open-window) instead of calling it;
// - `open`: a vfs path, opened like a double-click in Files (host.exec, the
//   open policy of decisions.md D10);
// - `cmd`: a DSL string for user-authored entries (/etc/contextmenu.json) and
//   fixed strings from other callers. Values reach it only as `$args` (from
//   `args`), never spliced into its source.
// `type: 'submenu'` shows `children` in a flyout panel, `type: 'group'` shows
// them inline under a heading. `icon` is a Material Symbols name.
export type ContextMenuItem = {
    type: 'action' | 'group' | 'divider' | 'submenu'
    id: string
    title: string
    icon?: string
    children?: Array<ContextMenuItem>
    onSelect?: () => unknown
    command?: string
    args?: unknown[]
    window?: boolean
    open?: string
    cmd?: string
}

// Material Symbols ligature names ("folder", "terminal", …).
export const isMenuIconName = (value: unknown): value is string =>
    typeof value === 'string' && /^[a-z0-9_]{1,40}$/.test(value)

// How deep submenus nest (a submenu in a submenu in …); deeper ones are shown empty.
export const MAX_SUBMENU_DEPTH = 4

export const runContextMenuItem = (item: ContextMenuItem): unknown => {
    if (!item || typeof item !== 'object') return
    if (typeof item.onSelect === 'function') return item.onSelect()
    const args = Array.isArray(item.args) ? item.args : []
    if (typeof item.command === 'string' && item.command) {
        return item.window
            ? platform.host.openWindow(item.command, ...args)
            : platform.host.callCommand(item.command, ...args)
    }
    if (typeof item.open === 'string' && item.open) {
        return platform.host.exec(platform, item.open)
    }
    if (typeof item.cmd === 'string' && item.cmd) {
        return platform.host.execCommand(item.cmd, platform, ...(args as string[]))
    }
}

// The glyph comes from `data-icon` through CSS (`.ctx-icon::before`, styles/contextmenu.ts),
// so a button's text is still just its title. Without a name it's a blank spacer
// that lines titles up with the items that have one.
const MenuIcon = ({ name }: { name?: string }) =>
    <span className='ctx-icon material-symbols-outlined' data-icon={isMenuIconName(name) ? name : undefined} aria-hidden='true' />

const hasIcons = (items: Array<ContextMenuItem>) =>
    items.some(item => item && item.type !== 'divider' && item.type !== 'group' && isMenuIconName(item.icon))

// Group entries ("Open with …") are rendered here rather than by the item
// template, so a child's selection goes through runContextMenuItem like any
// other entry. Same look as /usr/lib/ui/menuItem.js (its `.ctx-child-btn`
// styles apply).
const ContextMenuGroup = ({ item, onSelect }: { item: ContextMenuItem, onSelect: (item: ContextMenuItem) => void }) => {
    const children = (item.children ?? []).filter(child => child && child.type !== 'divider' && child.type !== 'group' && child.type !== 'submenu')
    const iconSpace = hasIcons(children)
    return (
        <>
            <div className='ctx-group-title' style={{ padding: '4px 14px 2px', fontSize: 10, textTransform: 'uppercase', letterSpacing: '0.08em', opacity: 0.45, userSelect: 'none', pointerEvents: 'none', flexShrink: 0 }}>
                {item.title}
            </div>
            {children.map((child, i) =>
                <button key={`${child.id}:${i}`} className='ctx-child-btn' onClick={() => onSelect(child)}>
                    {iconSpace ? <MenuIcon name={child.icon} /> : null}
                    <span className='ctx-label'>{child.title}</span>
                </button>
            )}
        </>
    )
}

// An open submenu: the entry, and where its row is, relative to the
// .contextmenu shell the flyout panels are positioned in.
type Flyout = {
    item: ContextMenuItem
    anchor: { panelLeft: number, panelRight: number, top: number }
}

// A submenu's panel, beside the row that opened it: to the right, or to the
// left when that would leave the window, and moved up to stay inside it.
const FlyoutPanel = ({ flyout, depth, onHover, onScroll, children }: {
    flyout: Flyout, depth: number,
    onHover: React.MouseEventHandler<HTMLDivElement>, onScroll: () => void,
    children: React.ReactNode,
}) => {
    const ref = React.useRef<HTMLDivElement>(null)
    const [pos, setPos] = React.useState<{ left: number, top: number } | null>(null)
    const gap = 4
    const { anchor } = flyout

    React.useLayoutEffect(() => {
        const el = ref.current
        const shell = el?.offsetParent as HTMLElement | null
        const view = el?.ownerDocument.defaultView
        if (!el || !shell || !view) return
        const s = shell.getBoundingClientRect()
        const width = el.offsetWidth
        const height = el.offsetHeight
        const margin = 8
        let left = anchor.panelRight + gap
        if (s.left + left + width > view.innerWidth - margin) {
            const leftSide = anchor.panelLeft - gap - width
            left = s.left + leftSide >= margin ? leftSide : Math.max(margin - s.left, view.innerWidth - margin - width - s.left)
        }
        let top = anchor.top - 6
        if (s.top + top + height > view.innerHeight - margin) top = view.innerHeight - margin - height - s.top
        if (s.top + top < margin) top = margin - s.top
        setPos({ left, top })
    }, [flyout])

    return (
        <div ref={ref} className='ctx-panel ctx-flyout' role='menu' data-depth={depth}
            style={{ left: pos?.left ?? anchor.panelRight + gap, top: pos?.top ?? anchor.top - 6, visibility: pos ? undefined : 'hidden' }}
            onMouseOver={onHover} onScroll={onScroll}>
            {children}
        </div>
    )
}


export const ContextMenu: React.FC<{componentRef: (obj:{setItems:(arr: Array<ContextMenuItem>)=>void, setOnClick: (callback: (item: ContextMenuItem)=>void) => void}) => void}> = ({componentRef}) => {
    const id = React.useMemo(() => 'context-menu-' + Math.random().toString(36).substring(2, 9), [])

    const [items, setItems] = React.useState<Array<ContextMenuItem>>([])
    // flyouts[d] is the submenu open from the panel at depth d (0 = the menu itself).
    const [flyouts, setFlyouts] = React.useState<Array<Flyout>>([])
    const hoverTimer = React.useRef<ReturnType<typeof setTimeout> | null>(null)

    const onClickRef = React.useRef<any>(null)
    const [customModule, setCustomModule] = React.useState<any>(null)
    const ComponentTemplateRef = React.useRef(({item, onClick, iconSpace}: {item: ContextMenuItem, onClick: Function, iconSpace?: boolean}) => {
        if (item.type === 'divider') return <hr style={{ margin: '4px 10px', border: 'none', borderTop: '1px solid rgba(127,127,127,0.2)', flexShrink: 0 }} />
        return (
            <button className='action-default-btn' key={item.id} onClick={ev => onClick(ev)}>
                {iconSpace || isMenuIconName(item.icon) ? <MenuIcon name={item.icon} /> : null}
                <span className='ctx-label'>{item.title}</span>
            </button>
        )
    })
    const select = (item: ContextMenuItem) => { if (onClickRef.current) onClickRef.current(item) }


    React.useEffect(()=> {
        componentRef({setItems, setOnClick: callback => onClickRef.current=callback})
    }, [items])

    // A new menu starts with every submenu closed.
    React.useEffect(() => {
        setFlyouts([])
        if (hoverTimer.current) clearTimeout(hoverTimer.current)
    }, [items])
    React.useEffect(() => () => { if (hoverTimer.current) clearTimeout(hoverTimer.current) }, [])

    // The item template (/usr/lib/ui/menuItem.js) runs from the immutable static
    // copy, loaded once — not from the writable vfs (decisions.md D1, audit
    // BOOT-11). Until it's there, or if it can't be loaded, the compiled
    // default template above renders the menu.
    React.useEffect(() => {
        let cancelled = false
        loadSystemModule(MENU_ITEM_TEMPLATE_PATH).then(mod => {
            if (cancelled || !mod || typeof mod.default !== 'function') return
            ComponentTemplateRef.current = mod.default
            setCustomModule(mod)
        })
        return () => { cancelled = true }
    }, [])

    const closeFrom = (depth: number) => setFlyouts(list => list.length > depth ? list.slice(0, depth) : list)

    const openSubmenu = (depth: number, item: ContextMenuItem, button: HTMLElement) => {
        const shell = button.closest('.contextmenu')
        const panel = button.closest('.ctx-panel')
        if (!shell || !panel) return
        const s = shell.getBoundingClientRect()
        const p = panel.getBoundingClientRect()
        const b = button.getBoundingClientRect()
        setFlyouts(list => list[depth]?.item === item
            ? list.slice(0, depth + 1)
            : [...list.slice(0, depth), { item, anchor: { panelLeft: p.left - s.left, panelRight: p.right - s.left, top: b.top - s.top } }])
    }

    // Hovering a submenu row opens it; hovering any other row closes the
    // submenus deeper than its panel. The short delays let the pointer cross
    // a neighbouring row on its way into an open submenu.
    const onPanelHover = (depth: number, list: Array<ContextMenuItem>) => (ev: React.MouseEvent<HTMLDivElement>) => {
        const button = (ev.target as HTMLElement).closest('button')
        if (!button || !ev.currentTarget.contains(button)) return
        if (hoverTimer.current) clearTimeout(hoverTimer.current)
        const index = button.getAttribute('data-submenu-index')
        const item = index != null ? list[Number(index)] : undefined
        hoverTimer.current = item
            ? setTimeout(() => openSubmenu(depth, item, button), 90)
            : setTimeout(() => closeFrom(depth), 250)
    }

    const Template = ComponentTemplateRef.current
    const renderItems = (list: Array<ContextMenuItem>, depth: number) => {
        const iconSpace = hasIcons(list)
        return list.map((item, i) => {
            const key = `${item.id}:${i}`
            if (item.type === 'group') return <ContextMenuGroup key={key} item={item} onSelect={select} />
            if (item.type === 'submenu') {
                const open = flyouts[depth]?.item === item
                return (
                    <button key={key} className={`ctx-submenu-btn${open ? ' open' : ''}`} data-submenu-index={i}
                        aria-haspopup='menu' aria-expanded={open}
                        onClick={ev => {
                            if (hoverTimer.current) clearTimeout(hoverTimer.current)
                            openSubmenu(depth, item, ev.currentTarget)
                        }}>
                        {iconSpace ? <MenuIcon name={item.icon} /> : null}
                        <span className='ctx-label'>{item.title}</span>
                        <span className='ctx-chevron material-symbols-outlined' data-icon='chevron_right' aria-hidden='true' />
                    </button>
                )
            }
            return <Template key={key} item={item} iconSpace={iconSpace} onClick={() => select(item)} />
        })
    }

    return (
        <div id={id}>
            <style dangerouslySetInnerHTML={{__html: customModule
                ? (typeof customModule.getStyles === 'function' ? customModule.getStyles(id, items) : '')
                : `
                /* The compiled template, until /usr/lib/ui/menuItem.js is loaded. */
                #${id} .ctx-panel > button.action-default-btn,
                #${id} .ctx-panel > button.ctx-submenu-btn,
                #${id} .ctx-panel > button.ctx-child-btn {
                    cursor: pointer;
                    text-align: start;
                    width: 15rem;
                    height: 3rem;
                    border: none;
                    background: transparent;
                    color: inherit;
                    font: inherit;
                }

                #${id} .ctx-panel > button.ctx-child-btn {
                    height: 2.5rem;
                    padding-left: 26px;
                }

                #${id} .ctx-panel > button:hover {
                    background: black;
                    color: white;
                }
            `}} />
            <div className='ctx-panel' role='menu' data-depth={0} onMouseOver={onPanelHover(0, items)} onScroll={() => closeFrom(0)}>
                {renderItems(items, 0)}
            </div>
            {flyouts.map((flyout, d) => {
                const list = flyout.item.children ?? []
                return (
                    <FlyoutPanel key={d} flyout={flyout} depth={d + 1} onHover={onPanelHover(d + 1, list)} onScroll={() => closeFrom(d + 1)}>
                        {list.length ? renderItems(list, d + 1) : <div className='ctx-empty'>Empty</div>}
                    </FlyoutPanel>
                )
            })}
        </div>
    )
}
