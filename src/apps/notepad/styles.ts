// Notepad's page CSS: a VS Code–style workbench (activity bar, side bar, tabs, breadcrumbs,
// status bar) on the spatial glass material, light or dark.
import { GLASS_SCROLLBAR_CSS, GLASS_TOKENS_CSS } from '@shared/glass'

export const NOTEPAD_CSS = `
${GLASS_TOKENS_CSS}
${GLASS_SCROLLBAR_CSS}
:root {
    --hl-keyword: #ff8ac0; --hl-string: #ff9a8a; --hl-number: #f0e08a; --hl-comment: #b4bec8;
    --hl-type: #8fe6ff; --hl-function: #8ef0d4; --hl-property: #c6f5ea; --hl-tag: #ff8ac0;
    --hl-selection: rgba(255, 255, 255, 0.22); --hl-search: rgba(255, 214, 102, 0.28);
    --np-accent: #0a84ff;
    --np-accent-soft: rgba(10, 132, 255, 0.30);
    --np-tab-active: rgba(255, 255, 255, 0.10);
    --np-pane: rgba(0, 0, 0, 0.10);
    --np-match: rgba(255, 196, 0, 0.32);
}
:root[data-appearance="light"] {
    --hl-keyword: #ad3da4; --hl-string: #c41a16; --hl-number: #1c00cf; --hl-comment: #707f8c;
    --hl-type: #0b4f79; --hl-function: #326d74; --hl-property: #3e6d74; --hl-tag: #ad3da4;
    --hl-selection: rgba(10, 100, 214, 0.18); --hl-search: rgba(255, 196, 0, 0.32);
    --np-accent: #007aff;
    --np-accent-soft: rgba(0, 122, 255, 0.18);
    --np-tab-active: rgba(255, 255, 255, 0.72);
    --np-pane: rgba(255, 255, 255, 0.30);
    --np-match: rgba(255, 176, 0, 0.36);
}
html, body { margin: 0; padding: 0; height: 100%; background: transparent; color: var(--vs-text); font-family: var(--vs-font); font-size: 13px; -webkit-font-smoothing: antialiased; overflow: hidden; }
*, *::before, *::after { box-sizing: border-box; }
button, input, select { font: inherit; color: inherit; }
@font-face {
    font-family: 'Material Symbols Outlined';
    font-style: normal;
    font-weight: 100 700;
    src: url(https://fonts.gstatic.com/s/materialsymbolsoutlined/v138/kJEhBvYX7BgnkSrUwT8OhrdQw4oELdPIeeII9v6oFsLjBuVY.woff2) format('woff2');
}
.ms {
    font-family: 'Material Symbols Outlined'; font-weight: normal; font-style: normal; font-size: 18px; line-height: 1;
    letter-spacing: normal; text-transform: none; white-space: nowrap; direction: ltr; -webkit-font-smoothing: antialiased;
    font-variation-settings: 'FILL' 0, 'wght' 300; user-select: none; display: inline-block; width: 1em; height: 1em; overflow: hidden; flex-shrink: 0;
}

.np { display: flex; flex-direction: column; height: 100%; position: relative; }
.np-body { flex: 1; min-height: 0; display: flex; }

/* Activity bar */
.np-activity { width: 46px; flex-shrink: 0; display: flex; flex-direction: column; align-items: center; gap: 4px; padding-top: 6px; border-right: 1px solid var(--vs-separator); }
.np-act {
    position: relative; width: 38px; height: 38px; display: flex; align-items: center; justify-content: center;
    border: 0; border-radius: 10px; background: transparent; color: var(--vs-text-3); cursor: pointer; transition: color .15s, background .15s;
}
.np-act .ms { font-size: 23px; }
.np-act:hover { color: var(--vs-text); }
.np-act.on { color: var(--vs-text); background: var(--vs-fill); }
.np-act.on::before { content: ''; position: absolute; left: -4px; top: 9px; bottom: 9px; width: 2px; border-radius: 2px; background: var(--np-accent); }
.np-act:focus-visible { outline: none; box-shadow: 0 0 0 2px var(--np-accent-soft); }
.np-act-badge { position: absolute; right: 3px; bottom: 4px; min-width: 15px; height: 15px; padding: 0 4px; border-radius: 999px; background: var(--np-accent); color: #fff; font-size: 9.5px; font-weight: 600; line-height: 15px; text-align: center; }

/* Side bar */
.np-sidebar { flex-shrink: 0; display: flex; flex-direction: column; min-width: 0; background: var(--vs-sidebar); }
.np-sash { width: 5px; margin: 0 -2px; flex-shrink: 0; cursor: col-resize; position: relative; z-index: 3; }
.np-sash::after { content: ''; position: absolute; left: 2px; top: 0; bottom: 0; width: 1px; background: var(--vs-separator); transition: background .15s; }
.np-sash:hover::after, .np-sash.drag::after { background: var(--np-accent); width: 2px; left: 1.5px; }
.np-side-title { display: flex; align-items: center; height: 35px; padding: 0 8px 0 16px; font-size: 11px; font-weight: 600; letter-spacing: .06em; text-transform: uppercase; color: var(--vs-text-2); flex-shrink: 0; }
.np-side-title .np-spacer { flex: 1; }
.np-side-scroll { flex: 1; min-height: 0; overflow: auto; display: flex; flex-direction: column; }
.np-section { display: flex; flex-direction: column; min-height: 0; }
.np-section.grow { flex: 1; }
.np-section-head {
    display: flex; align-items: center; gap: 2px; height: 24px; padding: 0 6px 0 2px; flex-shrink: 0; cursor: pointer; user-select: none;
    font-size: 11px; font-weight: 700; letter-spacing: .04em; text-transform: uppercase; color: var(--vs-text);
    border-top: 1px solid var(--vs-separator); outline: none;
}
.np-section:first-child .np-section-head { border-top: 0; }
.np-section-head:focus-visible { box-shadow: inset 0 0 0 1px var(--np-accent); }
.np-section-head .np-chev { font-size: 18px; color: var(--vs-text-2); }
.np-section-head .np-section-name { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.np-section-actions { display: none; gap: 1px; }
.np-section:hover .np-section-actions, .np-section-head:focus-within .np-section-actions { display: flex; }
.np-icon-btn { width: 22px; height: 22px; display: inline-flex; align-items: center; justify-content: center; border: 0; border-radius: 5px; background: transparent; color: var(--vs-text-2); cursor: pointer; padding: 0; }
.np-icon-btn .ms { font-size: 17px; }
.np-icon-btn:hover:not(:disabled) { background: var(--vs-fill-2); color: var(--vs-text); }
.np-icon-btn:disabled { opacity: .35; cursor: default; }
.np-icon-btn:focus-visible { outline: none; box-shadow: 0 0 0 2px var(--np-accent-soft); }

/* Tree and lists */
.np-tree { position: relative; padding: 2px 0 8px; outline: none; flex: 1; min-height: 0; }
.np-row {
    position: relative; display: flex; align-items: center; gap: 5px; height: 22px; padding-right: 8px; cursor: pointer; white-space: nowrap;
    color: var(--vs-text); border: 1px solid transparent;
}
.np-row:hover { background: var(--vs-fill); }
.np-row.active { background: var(--vs-fill-2); }
.np-row.selected { background: var(--vs-fill-2); }
.np-tree:focus .np-row.selected, .np-tree:focus-within .np-row.selected { border-color: var(--np-accent); background: var(--np-accent-soft); }
.np-row.drop { background: var(--np-accent-soft); box-shadow: inset 0 0 0 1px var(--np-accent); }
.np-row .np-chev { font-size: 16px; color: var(--vs-text-2); width: 16px; }
.np-row .np-chev.none { visibility: hidden; }
.np-row-name { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; }
.np-row.deleted .np-row-name { text-decoration: line-through; color: var(--vs-text-3); }
.np-row-desc { color: var(--vs-text-3); font-size: 12px; overflow: hidden; text-overflow: ellipsis; max-width: 45%; }
.np-row-dirty { width: 8px; height: 8px; border-radius: 50%; background: var(--vs-text-2); flex-shrink: 0; margin-right: 4px; }
.np-guide { position: absolute; top: 0; bottom: 0; width: 1px; background: var(--vs-separator); opacity: 0; transition: opacity .15s; }
.np-tree:hover .np-guide, .np-tree:focus-within .np-guide { opacity: 1; }
.np-row input.np-inline { flex: 1; min-width: 0; height: 20px; padding: 0 5px; border: 1px solid var(--np-accent); border-radius: 3px; background: var(--vs-recessed); outline: none; color: var(--vs-text); }
.np-inline-error { margin: 0 8px 4px 28px; padding: 4px 8px; border-radius: 4px; background: rgba(255, 69, 58, 0.18); color: var(--vs-text); font-size: 12px; }
.np-open-editor .np-close-x { visibility: hidden; }
.np-open-editor:hover .np-close-x, .np-open-editor.active .np-close-x { visibility: visible; }
.np-empty { padding: 10px 18px; color: var(--vs-text-2); line-height: 1.5; font-size: 12.5px; }
.np-empty p { margin: 0 0 10px; }
.np-btn {
    display: inline-flex; align-items: center; justify-content: center; gap: 6px; height: 28px; padding: 0 14px; border: 0; border-radius: 999px;
    background: var(--vs-fill-2); color: var(--vs-text); box-shadow: inset 0 0 0 1px var(--vs-stroke); cursor: pointer; font-weight: 500; white-space: nowrap;
}
.np-btn .ms { font-size: 17px; }
.np-btn:hover:not(:disabled) { background: var(--vs-fill-3); }
.np-btn.primary { background: var(--np-accent); color: #fff; box-shadow: none; }
.np-btn.primary:hover:not(:disabled) { background: var(--np-accent); filter: brightness(1.08); }
.np-btn.block { width: 100%; }
.np-btn:disabled { opacity: .4; cursor: default; }
.np-btn:focus-visible { outline: none; box-shadow: 0 0 0 2px var(--np-accent-soft); }
.np-link { border: 0; padding: 0; background: none; color: var(--vs-link); cursor: pointer; text-align: left; }
.np-link:hover { text-decoration: underline; }
.np-recent { display: flex; flex-direction: column; gap: 2px; margin-top: 6px; }
.np-recent .np-row { padding-left: 4px; border-radius: 6px; }

/* File icons */
.np-ficon { width: 16px; height: 16px; flex-shrink: 0; display: inline-flex; align-items: center; justify-content: center; }
.np-ficon .ms { font-size: 16px; font-variation-settings: 'FILL' 1, 'wght' 400; }
.np-ficon-text { font-family: var(--vs-font); font-weight: 800; font-size: 8.5px; letter-spacing: -.02em; line-height: 1; white-space: nowrap; }
.np-ficon-text.long { font-size: 7px; letter-spacing: -.04em; }

/* Search */
.np-search-box { padding: 4px 12px 8px; display: flex; flex-direction: column; gap: 6px; flex-shrink: 0; }
.np-field { position: relative; display: flex; align-items: center; }
.np-field input { width: 100%; height: 26px; padding: 0 76px 0 8px; border: 0; border-radius: 6px; background: var(--vs-recessed); box-shadow: inset 0 0 0 1px var(--vs-stroke); outline: none; }
.np-field input:focus { box-shadow: inset 0 0 0 1px var(--np-accent); }
.np-field-toggles { position: absolute; right: 3px; display: flex; gap: 1px; }
.np-toggle { width: 22px; height: 20px; border: 1px solid transparent; border-radius: 4px; background: transparent; color: var(--vs-text-2); cursor: pointer; font-size: 11px; font-weight: 600; padding: 0; display: inline-flex; align-items: center; justify-content: center; }
.np-toggle .ms { font-size: 15px; }
.np-toggle:hover { background: var(--vs-fill-2); }
.np-toggle.on { color: var(--vs-text); background: var(--np-accent-soft); border-color: var(--np-accent); }
.np-search-meta { font-size: 12px; color: var(--vs-text-2); padding: 0 12px 6px; flex-shrink: 0; }
.np-search-meta.bad { color: var(--vs-danger); }
.np-results { flex: 1; min-height: 0; overflow: auto; padding-bottom: 8px; }
.np-result-file { padding-left: 4px; font-weight: 500; }
.np-count { min-width: 18px; height: 16px; padding: 0 5px; border-radius: 999px; background: var(--vs-fill-2); color: var(--vs-text-2); font-size: 10.5px; line-height: 16px; text-align: center; flex-shrink: 0; }
.np-result-line { padding-left: 34px; font-size: 12.5px; color: var(--vs-text-2); }
.np-result-line .np-row-name { color: var(--vs-text-2); }
mark.np-hit { background: var(--np-match); color: var(--vs-text); border-radius: 2px; }

/* Main: tabs, breadcrumbs, editor */
.np-main { flex: 1; min-width: 0; display: flex; flex-direction: column; background: var(--np-pane); }
.np-tabbar { display: flex; align-items: stretch; height: 35px; flex-shrink: 0; border-bottom: 1px solid var(--vs-separator); }
.np-tabs { flex: 1; min-width: 0; display: flex; overflow-x: auto; overflow-y: hidden; scrollbar-width: none; }
.np-tabs::-webkit-scrollbar { display: none; }
.np-tab {
    position: relative; display: flex; align-items: center; gap: 6px; height: 100%; padding: 0 6px 0 12px; max-width: 220px; flex-shrink: 0;
    border-right: 1px solid var(--vs-separator); color: var(--vs-text-2); cursor: pointer; user-select: none; outline: none;
}
.np-tab:hover { background: var(--vs-fill); }
.np-tab.active { background: var(--np-tab-active); color: var(--vs-text); }
.np-tab.active::before { content: ''; position: absolute; left: 0; right: 0; top: 0; height: 2px; background: var(--np-accent); }
.np-tab:focus-visible { box-shadow: inset 0 0 0 1px var(--np-accent); }
.np-tab.preview .np-tab-name { font-style: italic; }
.np-tab.deleted .np-tab-name { text-decoration: line-through; }
.np-tab.drop-before { box-shadow: inset 2px 0 0 var(--np-accent); }
.np-tab-name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.np-tab-desc { color: var(--vs-text-3); font-size: 12px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; max-width: 90px; }
.np-tab-close { width: 20px; height: 20px; display: inline-flex; align-items: center; justify-content: center; border: 0; border-radius: 5px; background: transparent; color: var(--vs-text-2); cursor: pointer; padding: 0; flex-shrink: 0; }
.np-tab-close .ms { font-size: 16px; }
.np-tab-close:hover { background: var(--vs-fill-2); color: var(--vs-text); }
.np-tab:not(:hover):not(.active) .np-tab-close:not(.dirty) { visibility: hidden; }
.np-tab-close.dirty .np-dot { width: 8px; height: 8px; border-radius: 50%; background: var(--vs-text-2); }
.np-tab-close.dirty:hover .np-dot { display: none; }
.np-tab-close:not(.dirty) .np-dot, .np-tab-close.dirty:not(:hover) .ms { display: none; }
.np-title-actions { display: flex; align-items: center; gap: 2px; padding: 0 8px; flex-shrink: 0; }
.np-crumbs { display: flex; align-items: center; height: 24px; padding: 0 14px; gap: 2px; flex-shrink: 0; font-size: 12px; color: var(--vs-text-2); white-space: nowrap; overflow: hidden; }
.np-crumb { display: inline-flex; align-items: center; gap: 4px; border: 0; padding: 1px 4px; border-radius: 4px; background: transparent; color: inherit; cursor: pointer; }
.np-crumb:hover { color: var(--vs-text); background: var(--vs-fill); }
.np-crumb.last { color: var(--vs-text); cursor: default; }
.np-crumb.last:hover { background: transparent; }
.np-crumb-sep { font-size: 14px; color: var(--vs-text-3); }
.np-editor-wrap { flex: 1; min-height: 0; position: relative; }
.np-editor { position: absolute; inset: 0; }
.np-editor.hidden { visibility: hidden; }
.np-editor .cm-editor { height: 100%; }
.np-editor .cm-editor.cm-focused { outline: none; }
.np-pane-msg { position: absolute; inset: 0; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 10px; padding: 24px; text-align: center; color: var(--vs-text-2); }
.np-pane-msg > .ms { font-size: 44px; color: var(--vs-text-3); }
.np-pane-msg h3 { margin: 0; color: var(--vs-text); font-size: 15px; font-weight: 600; }
.np-pane-msg p { margin: 0; max-width: 440px; line-height: 1.5; }
.np-pane-actions { display: flex; flex-wrap: wrap; gap: 8px; justify-content: center; margin-top: 4px; }
.np-image { position: absolute; inset: 0; display: flex; align-items: center; justify-content: center; padding: 20px; overflow: auto; }
.np-image img { max-width: 100%; max-height: 100%; object-fit: contain; image-rendering: auto; border-radius: 4px;
    background-color: rgba(127, 127, 127, 0.18);
    background-image: linear-gradient(45deg, rgba(127,127,127,.25) 25%, transparent 25%), linear-gradient(-45deg, rgba(127,127,127,.25) 25%, transparent 25%), linear-gradient(45deg, transparent 75%, rgba(127,127,127,.25) 75%), linear-gradient(-45deg, transparent 75%, rgba(127,127,127,.25) 75%);
    background-size: 16px 16px; background-position: 0 0, 0 8px, 8px -8px, -8px 0; }
.np-watermark { position: absolute; inset: 0; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 22px; color: var(--vs-text-3); user-select: none; }
.np-watermark-logo { width: 84px; height: 84px; border-radius: 24px; display: grid; place-items: center; background: var(--vs-fill); box-shadow: inset 0 0 0 1px var(--vs-stroke); }
.np-watermark-logo .ms { font-size: 46px; color: var(--vs-text-3); }
.np-keys { display: grid; grid-template-columns: auto auto; gap: 9px 22px; font-size: 12.5px; }
.np-keys dt { text-align: right; }
.np-keys dd { margin: 0; display: flex; gap: 3px; }
kbd { display: inline-block; min-width: 20px; padding: 1px 6px; border-radius: 5px; background: var(--vs-fill-2); box-shadow: inset 0 -1px 0 var(--vs-stroke); font-family: var(--vs-font); font-size: 11.5px; color: var(--vs-text-2); text-align: center; }

/* Status bar */
.np-status { display: flex; align-items: center; height: 24px; padding: 0 6px; gap: 2px; flex-shrink: 0; border-top: 1px solid var(--vs-separator); font-size: 12px; color: var(--vs-text-2); white-space: nowrap; }
.np-status .np-spacer { flex: 1; }
.np-status-item { display: inline-flex; align-items: center; gap: 5px; height: 20px; padding: 0 7px; border: 0; border-radius: 5px; background: transparent; color: inherit; cursor: default; font-size: 12px; }
button.np-status-item { cursor: pointer; }
button.np-status-item:hover { background: var(--vs-fill-2); color: var(--vs-text); }
.np-status-item .ms { font-size: 15px; }

/* Quick open / command palette */
.np-palette-shade { position: absolute; inset: 0; z-index: 30; }
.np-palette {
    position: absolute; z-index: 31; top: 6px; left: 50%; transform: translateX(-50%); width: min(620px, calc(100% - 40px));
    display: flex; flex-direction: column; max-height: min(460px, calc(100% - 40px)); padding: 6px; border-radius: 12px;
    background: var(--vs-menu-bg); backdrop-filter: blur(30px) saturate(170%); box-shadow: var(--vs-surface-shadow), inset 0 0 0 1px var(--vs-stroke);
}
.np-palette input { height: 30px; padding: 0 10px; border: 0; border-radius: 7px; background: var(--vs-recessed); box-shadow: inset 0 0 0 1px var(--np-accent); outline: none; font-size: 13.5px; flex-shrink: 0; }
.np-palette-list { margin-top: 6px; overflow: auto; min-height: 0; }
.np-pal-row { display: flex; align-items: center; gap: 8px; height: 28px; padding: 0 8px; border-radius: 6px; cursor: pointer; white-space: nowrap; }
.np-pal-row.on { background: var(--vs-fill-3); }
.np-pal-label { overflow: hidden; text-overflow: ellipsis; }
.np-pal-desc { color: var(--vs-text-3); font-size: 12px; overflow: hidden; text-overflow: ellipsis; flex: 1; min-width: 0; }
.np-pal-keys { margin-left: auto; display: flex; gap: 3px; flex-shrink: 0; }
.np-pal-hint { padding: 8px 10px; color: var(--vs-text-2); font-size: 12.5px; }
.np-pal-sep { margin: 4px 8px 2px; font-size: 11px; color: var(--vs-text-3); text-transform: uppercase; letter-spacing: .05em; }
.np-pal-row mark { background: none; color: var(--vs-link); font-weight: 700; }

/* Dialogs and toast */
.np-overlay { position: absolute; inset: 0; z-index: 40; display: grid; place-items: center; background: rgba(0, 0, 0, 0.22); }
.np-dialog { width: min(calc(100vw - 40px), 440px); display: flex; flex-direction: column; gap: 12px; padding: 18px; border-radius: 16px; background: var(--vs-dialog-bg); backdrop-filter: blur(30px) saturate(160%); box-shadow: 0 24px 60px rgba(0, 0, 0, 0.35), inset 0 0 0 1px var(--vs-stroke); }
.np-dialog.wide { width: min(calc(100vw - 40px), 560px); }
.np-dialog h2 { margin: 0; font-size: 14.5px; font-weight: 600; line-height: 1.4; }
.np-dialog p { margin: 0; color: var(--vs-text-2); line-height: 1.5; font-size: 12.5px; }
.np-dialog-actions { display: flex; justify-content: flex-end; gap: 8px; flex-wrap: wrap; }
.np-picker-bar { display: flex; align-items: center; gap: 6px; }
.np-picker-path { flex: 1; min-width: 0; height: 28px; line-height: 28px; padding: 0 12px; border-radius: 999px; background: var(--vs-recessed); font-size: 12.5px; color: var(--vs-text-2); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.np-picker-list { height: 280px; overflow: auto; padding: 4px; border-radius: 10px; background: var(--vs-recessed); }
.np-picker-list .np-row { border-radius: 6px; padding-left: 6px; }
.np-picker-list .np-row.file { opacity: .5; cursor: default; }
.np-name-field { display: flex; align-items: center; gap: 8px; }
.np-name-field label { font-size: 12.5px; color: var(--vs-text-2); }
.np-name-field input { flex: 1; height: 28px; padding: 0 10px; border: 0; border-radius: 7px; background: var(--vs-recessed); box-shadow: inset 0 0 0 1px var(--vs-stroke); outline: none; }
.np-name-field input:focus { box-shadow: inset 0 0 0 1px var(--np-accent); }
.np-toast { position: absolute; left: 50%; bottom: 38px; z-index: 50; max-width: calc(100% - 40px); padding: 8px 16px; border-radius: 999px; background: var(--vs-menu-bg); backdrop-filter: blur(30px); box-shadow: 0 10px 30px rgba(0, 0, 0, 0.28), inset 0 0 0 1px var(--vs-stroke); font-size: 12.5px; font-weight: 500; transform: translateX(-50%); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; animation: np-toast .22s var(--vs-ease); }
.np-toast.bad { color: var(--vs-danger); }
@keyframes np-toast { from { opacity: 0; transform: translate(-50%, 8px); } }
`
