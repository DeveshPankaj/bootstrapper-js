export const WIDGETS_CSS = `
    .widgets-panel {
        position: absolute;
        top: 1rem;
        right: 1rem;
        bottom: 1rem;
        left: 1rem;
        z-index: 5;
        pointer-events: none;
    }

    .widgets-panel .widget {
        position: absolute;
        min-width: 9rem;
        pointer-events: auto;
        padding: 0.8rem 1.1rem;
        /* Spatial glass card (--vs-* tokens, light or dark with the desktop). */
        background: var(--vs-surface, rgba(64, 64, 72, 0.58));
        backdrop-filter: blur(30px) saturate(170%);
        -webkit-backdrop-filter: blur(30px) saturate(170%);
        border-radius: 22px;
        box-shadow: var(--vs-surface-shadow, 0 18px 50px rgba(0, 0, 0, 0.28)), inset 0 0 0 1px var(--vs-surface-rim, rgba(255, 255, 255, 0.18));
        color: var(--vs-text, #fff);
        font-family: var(--vs-font, -apple-system, BlinkMacSystemFont, sans-serif);
        cursor: grab;
        user-select: none;
    }

    .widgets-panel .widget.dragging {
        cursor: grabbing;
        opacity: 0.85;
        z-index: 10;
    }

    .widget-close {
        position: absolute;
        top: 4px;
        right: 4px;
        width: 18px;
        height: 18px;
        border-radius: 50%;
        background: var(--vs-fill-3, rgba(255, 255, 255, 0.21));
        color: var(--vs-text, #fff);
        box-shadow: inset 0 0 0 1px var(--vs-stroke, rgba(255, 255, 255, 0.13));
        font-size: 12px;
        line-height: 18px;
        text-align: center;
        cursor: pointer;
        opacity: 0;
        transition: opacity 0.15s;
        pointer-events: auto;
        z-index: 1;
    }

    .widgets-panel .widget:hover .widget-close {
        opacity: 1;
    }

    .widget-close:hover {
        background: var(--vs-strong, #fff);
        color: var(--vs-on-strong, #1c1c1e);
    }

    .widget-clock-time {
        font-size: 1.75rem;
        font-weight: 600;
        text-align: right;
    }

    .widget-clock-date {
        font-size: 0.8rem;
        opacity: 0.8;
        text-align: right;
    }

    .widget-public-ip-label {
        font-size: 0.7rem;
        opacity: 0.8;
        text-transform: uppercase;
        letter-spacing: 0.05em;
    }

    .widget-public-ip-value {
        font-size: 1rem;
        font-weight: 600;
        text-align: right;
    }

    .widget-memory-label {
        font-size: 0.7rem;
        opacity: 0.8;
        text-transform: uppercase;
        letter-spacing: 0.05em;
    }

    .widget-memory-value {
        font-size: 1rem;
        font-weight: 600;
        text-align: right;
    }

    .widget-memory-bar {
        margin-top: 0.4rem;
        width: 100%;
        height: 0.35rem;
        border-radius: 0.2rem;
        background: var(--vs-track, rgba(127, 127, 127, 0.3));
        overflow: hidden;
    }

    .widget-memory-bar-fill {
        height: 100%;
        width: 0%;
        background: var(--vs-strong, #fff);
        border-radius: 0.2rem;
        transition: width 0.3s ease;
    }

    .widget-memory-sub {
        margin-top: 0.2rem;
        font-size: 0.7rem;
        opacity: 0.7;
        text-align: right;
    }

    /* Object Storage, under the site's total (/etc/widgets/memory.js) */
    .widget-memory-section {
        margin-top: 0.55rem;
        padding-top: 0.45rem;
        border-top: 1px solid var(--vs-separator, rgba(127, 127, 127, 0.25));
    }

    .widget-memory-section[hidden] {
        display: none;
    }

    .widget-memory-section .widget-memory-value {
        font-size: 0.9rem;
    }

    .widget-memory-sub span {
        white-space: nowrap;
    }
`
