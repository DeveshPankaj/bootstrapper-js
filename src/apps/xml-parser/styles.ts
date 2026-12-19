// The XML viewer's page CSS: glass, light or dark, with Xcode-like token colours.
import { GLASS_SCROLLBAR_CSS, GLASS_TOKENS_CSS, ICON_FONT_CSS } from '@shared/glass'

export const XML_VIEWER_CSS = `
${GLASS_TOKENS_CSS}
${GLASS_SCROLLBAR_CSS}
${ICON_FONT_CSS}
:root {
    --xv-tag: #ff8ac0; --xv-attr: #8fe6ff; --xv-value: #ff9a8a; --xv-text: rgba(255, 255, 255, 0.82);
    --xv-comment: #b4bec8; --xv-accent: #0a84ff; --xv-row-hover: rgba(255, 255, 255, 0.06);
    --xv-row-selected: rgba(10, 132, 255, 0.30); --xv-match: rgba(255, 196, 0, 0.32); --xv-pane: rgba(0, 0, 0, 0.10);
}
:root[data-appearance="light"] {
    --xv-tag: #ad3da4; --xv-attr: #0b4f79; --xv-value: #c41a16; --xv-text: rgba(0, 0, 0, 0.78);
    --xv-comment: #707f8c; --xv-accent: #007aff; --xv-row-hover: rgba(0, 0, 0, 0.04);
    --xv-row-selected: rgba(0, 122, 255, 0.16); --xv-match: rgba(255, 176, 0, 0.36); --xv-pane: rgba(255, 255, 255, 0.30);
}
html, body { margin: 0; padding: 0; height: 100%; background: transparent; color: var(--vs-text); font-family: var(--vs-font); font-size: 13px; -webkit-font-smoothing: antialiased; overflow: hidden; }
*, *::before, *::after { box-sizing: border-box; }
button, input, textarea { font: inherit; color: inherit; }

.xv { display: flex; flex-direction: column; height: 100%; }
.xv.drop { box-shadow: inset 0 0 0 2px var(--xv-accent); border-radius: 12px; }

/* Toolbar */
.xv-bar { display: flex; align-items: center; gap: 6px; padding: 8px 10px; border-bottom: 1px solid var(--vs-separator); flex-wrap: wrap; }
.xv-name { font-weight: 600; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; max-width: 32ch; }
.xv-name .dirty { color: var(--vs-text-2); margin-left: 4px; }
.xv-spacer { flex: 1; }
.xv-btn {
    display: inline-flex; align-items: center; gap: 5px; height: 28px; padding: 0 11px; border: none; border-radius: 999px;
    background: var(--vs-fill); box-shadow: inset 0 0 0 1px var(--vs-stroke); cursor: pointer; white-space: nowrap;
}
.xv-btn:hover:not(:disabled) { background: var(--vs-fill-2); }
.xv-btn:disabled { opacity: 0.4; cursor: default; }
.xv-btn .ms { font-size: 16px; }
.xv-seg { display: inline-flex; padding: 2px; border-radius: 999px; background: var(--vs-recessed); }
.xv-seg button { height: 24px; padding: 0 10px; border: none; border-radius: 999px; background: transparent; cursor: pointer; color: var(--vs-text-2); }
.xv-seg button[aria-pressed="true"] { background: var(--vs-fill-3); color: var(--vs-text); box-shadow: 0 1px 2px rgba(0, 0, 0, 0.12); }
.xv-search { display: flex; align-items: center; gap: 4px; height: 28px; padding: 0 10px; border-radius: 999px; background: var(--vs-recessed); }
.xv-search input { border: none; outline: none; background: transparent; width: 150px; }
.xv-search .ms { font-size: 16px; color: var(--vs-text-3); }

/* Panes */
.xv-main { flex: 1; min-height: 0; display: grid; grid-template-columns: 1fr 1fr; }
.xv-main.tree { grid-template-columns: 0 1fr; }
.xv-main.source { grid-template-columns: 1fr 0; }
.xv-main.tree .xv-source, .xv-main.source .xv-tree { display: none; }
.xv-source { display: flex; min-width: 0; min-height: 0; background: var(--xv-pane); border-right: 1px solid var(--vs-separator); }
.xv-main.source .xv-source { border-right: none; }
.xv-gutter {
    margin: 0; padding: 10px 8px 10px 12px; overflow: hidden; text-align: right; color: var(--vs-text-3);
    font: 12px/18px var(--vs-mono); user-select: none; flex-shrink: 0; min-width: 44px;
}
.xv-text {
    flex: 1; min-width: 0; margin: 0; padding: 10px 12px 10px 4px; border: none; outline: none; resize: none; background: transparent;
    font: 12px/18px var(--vs-mono); white-space: pre; overflow: auto; tab-size: 4; color: var(--vs-text);
}
.xv-text::selection { background: var(--xv-row-selected); }
.xv-tree { overflow: auto; min-width: 0; padding: 6px 0 12px; font: 12px/20px var(--vs-mono); }
.xv-empty { padding: 28px 20px; color: var(--vs-text-2); font-family: var(--vs-font); line-height: 1.5; }

/* Tree rows */
.xv-row { display: flex; align-items: baseline; padding-right: 10px; white-space: nowrap; cursor: default; border-radius: 6px; margin: 0 6px; }
.xv-row:hover { background: var(--xv-row-hover); }
.xv-row.selected { background: var(--xv-row-selected); }
.xv-row.match .xv-tag { background: var(--xv-match); border-radius: 3px; }
.xv-caret { width: 16px; flex-shrink: 0; display: inline-flex; justify-content: center; align-self: center; color: var(--vs-text-3); cursor: pointer; }
.xv-caret .ms { font-size: 16px; transition: transform 0.12s var(--vs-ease); }
.xv-caret.open .ms { transform: rotate(90deg); }
.xv-tag { color: var(--xv-tag); }
.xv-attr { color: var(--xv-attr); }
.xv-value { color: var(--xv-value); }
.xv-punct { color: var(--vs-text-3); }
.xv-label { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: pre; }
.xv-content { color: var(--xv-text); }
.xv-comment { color: var(--xv-comment); font-style: italic; overflow: hidden; text-overflow: ellipsis; }
.xv-badge { margin-left: 6px; padding: 0 6px; border-radius: 999px; background: var(--vs-fill-2); color: var(--vs-text-2); font: 11px/16px var(--vs-font); }
.xv-more { margin: 2px 6px; padding: 0 8px; border: none; background: none; color: var(--vs-link); cursor: pointer; font: 12px/20px var(--vs-font); }

/* Problems and status */
.xv-problems { max-height: 30%; overflow: auto; border-top: 1px solid var(--vs-separator); padding: 4px 0; }
.xv-problem { display: flex; gap: 10px; width: 100%; padding: 3px 14px; border: none; background: none; text-align: left; cursor: pointer; }
.xv-problem:hover { background: var(--xv-row-hover); }
.xv-problem .ms { font-size: 16px; color: var(--vs-danger); }
.xv-problem .at { color: var(--vs-text-3); font-family: var(--vs-mono); font-size: 12px; white-space: nowrap; }
.xv-status { display: flex; align-items: center; gap: 14px; padding: 5px 12px; border-top: 1px solid var(--vs-separator); color: var(--vs-text-2); font-size: 12px; white-space: nowrap; }
.xv-status button { border: none; background: none; padding: 0; cursor: pointer; display: inline-flex; align-items: center; gap: 4px; color: inherit; }
.xv-status .ok { color: var(--vs-success); }
.xv-status .bad { color: var(--vs-danger); }
.xv-status .ms { font-size: 15px; }
.xv-note { margin-left: auto; overflow: hidden; text-overflow: ellipsis; }
`
