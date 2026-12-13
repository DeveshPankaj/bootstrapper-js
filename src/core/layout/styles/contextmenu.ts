export const CONTEXTMENU_CSS = `
    /* Spatial glass menu (--vs-* tokens from src/shared/glass.ts; light or dark with
       data-appearance on the desktop document). .contextmenu is the positioned shell
       (layout code places it); the glass is on its panels: .ctx-panel for the menu,
       .ctx-flyout for each open submenu beside it. A flyout can't be inside the
       scrolling menu panel (it would be clipped), and the shell carries no
       backdrop-filter, so every panel blurs the desktop itself. */
    .contextmenu {
        position: absolute;
        display: none;
        /* Above windows and the dock (9000); below App Drawer / Spotlight overlays. */
        z-index: 9500;
        color: var(--vs-text, #fff);
        font-family: var(--vs-font, -apple-system, BlinkMacSystemFont, sans-serif);
    }

    .contextmenu .ctx-panel {
        display: flex;
        flex-direction: column;
        gap: 1px;
        overflow-x: hidden;
        overflow-y: auto;
        max-height: calc(100vh - 16px);
        box-sizing: border-box;
        scrollbar-width: thin;
        padding: 6px;
        background: var(--vs-menu-bg, rgba(58, 58, 64, 0.82));
        backdrop-filter: blur(30px) saturate(170%);
        -webkit-backdrop-filter: blur(30px) saturate(170%);
        border-radius: 18px;
        box-shadow: var(--vs-surface-shadow, 0 18px 50px rgba(0, 0, 0, 0.28)), inset 0 0 0 1px var(--vs-stroke, rgba(255, 255, 255, 0.13));
        border: none;
    }

    .contextmenu .ctx-flyout {
        position: absolute;
        min-width: 12rem;
    }

    .contextmenu .ctx-panel > button {
        display: flex;
        align-items: center;
        gap: 10px;
        flex-shrink: 0;
    }

    .contextmenu .ctx-label {
        flex: 1;
        min-width: 0;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
        text-align: start;
    }

    /* Material Symbols glyph from data-icon (contextmenu.tsx MenuIcon): the name
       isn't text, so a button's textContent stays its title. */
    .contextmenu .ctx-icon {
        width: 18px;
        font-size: 18px;
        line-height: 1;
        flex-shrink: 0;
        text-align: center;
        opacity: 0.85;
        overflow: hidden;
    }
    .contextmenu .ctx-icon[data-icon]::before,
    .contextmenu .ctx-chevron[data-icon]::before {
        content: attr(data-icon);
    }

    .contextmenu .ctx-chevron {
        font-size: 18px;
        line-height: 1;
        flex-shrink: 0;
        opacity: 0.55;
        margin-right: -4px;
    }

    .contextmenu .ctx-panel > button.ctx-submenu-btn.open {
        background: var(--vs-fill-2, rgba(127, 127, 127, 0.25));
    }

    .contextmenu .ctx-empty {
        padding: 8px 14px;
        font-size: 12px;
        opacity: 0.5;
        user-select: none;
    }

    .overlay {
        background: rgba(255, 255, 255, 0.30);
        position: absolute;
        top: 0;
        bottom: 0;
        left: 0;
        right: 0;
        z-index: 100;
        pointer-events: none;
    }

    .overlay>div {
        width: 10rem;
        height: 10rem;
        outline: 1px solid #00BCD4;
    }
`
