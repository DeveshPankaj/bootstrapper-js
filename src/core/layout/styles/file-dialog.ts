// The system file dialog (src/core/layout/file-dialog.tsx), on the desktop document: the same
// --vs-* glass tokens as the context menus and the glass apps, light and dark.
export const FILE_DIALOG_CSS = `
.wos-fd-backdrop {
    position: fixed; inset: 0; z-index: 9600;
    background: rgba(0, 0, 0, 0.14);
    animation: wos-fd-fade 0.16s ease-out;
}
:root[data-appearance="light"] .wos-fd-backdrop { background: rgba(0, 0, 0, 0.08); }
.wos-file-dialog {
    position: absolute; display: flex; flex-direction: column;
    width: min(720px, calc(100vw - 16px)); height: min(480px, calc(100vh - 16px));
    border-radius: 22px; overflow: hidden;
    background: var(--vs-dialog-bg);
    -webkit-backdrop-filter: blur(40px) saturate(1.7); backdrop-filter: blur(40px) saturate(1.7);
    box-shadow: inset 0 0 0 1px var(--vs-surface-rim), 0 24px 70px rgba(0, 0, 0, 0.38);
    color: var(--vs-text); font-family: var(--vs-font); font-size: 13px; -webkit-font-smoothing: antialiased;
    animation: wos-fd-in 0.22s var(--vs-ease);
}
.wos-file-dialog.fd-mode-save { height: min(520px, calc(100vh - 16px)); }
@keyframes wos-fd-fade { from { opacity: 0; } }
@keyframes wos-fd-in { from { opacity: 0; transform: translateY(-8px) scale(0.985); } }
.wos-file-dialog * { box-sizing: border-box; }
.wos-file-dialog button, .wos-file-dialog input { font-family: inherit; font-size: 13px; color: inherit; }
.wos-file-dialog .fd-ms { font-size: 18px; width: 1em; height: 1em; overflow: hidden; flex-shrink: 0; user-select: none; }

.fd-head { display: flex; align-items: flex-start; gap: 12px; padding: 16px 16px 10px 20px; }
.fd-head-text { flex: 1; min-width: 0; }
.fd-head h2 { margin: 2px 0 0; font-size: 15px; font-weight: 650; letter-spacing: -0.01em; }
.fd-head p { margin: 4px 0 0; color: var(--vs-text-2); line-height: 1.4; }

.fd-icon-btn {
    display: grid; place-items: center; width: 28px; height: 28px; flex-shrink: 0; padding: 0;
    border: 0; border-radius: 999px; background: var(--vs-fill); box-shadow: inset 0 0 0 1px var(--vs-stroke);
    cursor: pointer; transition: background 0.15s, opacity 0.15s;
}
.fd-icon-btn:hover:not(:disabled) { background: var(--vs-fill-2); }
.fd-icon-btn:disabled { opacity: 0.3; cursor: default; }
.fd-icon-btn.on { background: var(--vs-fill-3); }
.fd-icon-btn:focus-visible, .fd-btn:focus-visible, .fd-crumb:focus-visible, .fd-side-item:focus-visible { outline: none; box-shadow: 0 0 0 2px var(--vs-selected-rim); }

.fd-name-row { display: flex; align-items: center; gap: 10px; margin: 0 20px 10px; }
.fd-name-row span { color: var(--vs-text-2); font-weight: 500; flex-shrink: 0; }
.fd-name {
    flex: 1; min-width: 0; height: 32px; padding: 0 12px; border: 0; border-radius: 10px; outline: none;
    background: var(--vs-recessed); box-shadow: inset 0 0 0 1px var(--vs-stroke);
}
.fd-name:focus { box-shadow: inset 0 0 0 1px var(--vs-stroke), 0 0 0 3px rgba(10, 132, 255, 0.45); }

.fd-body { flex: 1; min-height: 0; display: flex; border-top: 1px solid var(--vs-separator); border-bottom: 1px solid var(--vs-separator); }
.fd-side { width: 158px; flex-shrink: 0; padding: 10px 8px; overflow: auto; background: var(--vs-sidebar); border-right: 1px solid var(--vs-separator); }
.fd-side-label { margin: 8px 10px 4px; color: var(--vs-text-3); font-size: 10.5px; font-weight: 600; letter-spacing: 0.06em; text-transform: uppercase; }
.fd-side-label:first-child { margin-top: 2px; }
.fd-side-item {
    display: flex; align-items: center; gap: 8px; width: 100%; height: 30px; padding: 0 10px;
    border: 0; border-radius: 10px; background: none; text-align: left; cursor: pointer;
    white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
}
.fd-side-item .fd-ms { color: var(--vs-text-2); }
.fd-side-item:hover { background: var(--vs-fill); }
.fd-side-item.active { background: var(--vs-fill-2); font-weight: 600; }

.fd-main { flex: 1; min-width: 0; display: flex; flex-direction: column; }
.fd-toolbar { display: flex; align-items: center; gap: 6px; padding: 8px 10px; border-bottom: 1px solid var(--vs-separator); }
.fd-crumbs {
    flex: 1; min-width: 0; display: flex; align-items: center; gap: 1px; height: 28px; padding: 0 6px; margin-left: 4px;
    border-radius: 999px; background: var(--vs-recessed); overflow: hidden; white-space: nowrap;
}
.fd-crumb { flex-shrink: 1; min-width: 0; max-width: 160px; padding: 2px 7px; border: 0; border-radius: 999px; background: none; cursor: pointer; overflow: hidden; text-overflow: ellipsis; color: var(--vs-text-2); }
.fd-crumb:hover:not(:disabled) { background: var(--vs-fill-2); color: var(--vs-text); }
.fd-crumb:disabled { color: var(--vs-text); font-weight: 600; cursor: default; flex-shrink: 0; }
.fd-crumb-sep { font-size: 14px !important; color: var(--vs-text-3); }
.fd-filter-box { display: flex; align-items: center; gap: 6px; width: 190px; flex-shrink: 1; min-width: 110px; height: 28px; padding: 0 10px; border-radius: 999px; background: var(--vs-recessed); box-shadow: inset 0 0 0 1px var(--vs-stroke); }
.fd-filter-box .fd-ms { font-size: 16px; color: var(--vs-text-3); }
.fd-filter { flex: 1; min-width: 0; border: 0; outline: none; background: none; }
.fd-filter::placeholder, .fd-name::placeholder { color: var(--vs-text-3); }
.fd-filter-box:focus-within { box-shadow: inset 0 0 0 1px var(--vs-stroke), 0 0 0 3px rgba(10, 132, 255, 0.45); }

.fd-list { flex: 1; min-height: 0; overflow: auto; padding: 6px; scrollbar-width: thin; scrollbar-color: var(--vs-scroll) transparent; }
.fd-row {
    display: grid; grid-template-columns: 22px minmax(0, 1fr) 74px 120px 16px; align-items: center; gap: 8px;
    height: 30px; padding: 0 8px; border-radius: 9px; cursor: default; user-select: none;
}
.fd-row:hover { background: var(--vs-fill); }
.fd-row.selected { background: #0a84ff; color: #fff; }
.fd-row.selected .fd-row-size, .fd-row.selected .fd-row-date, .fd-row.selected .fd-row-icon, .fd-row.selected .fd-row-chev { color: rgba(255, 255, 255, 0.82); }
.fd-row.dim { opacity: 0.4; }
.fd-row.dim:hover { background: none; }
.fd-row-icon { color: var(--vs-text-2); }
.fd-row-icon.folder { color: #5ac8fa; font-variation-settings: 'FILL' 1; }
:root[data-appearance="light"] .fd-row-icon.folder { color: #1e88e5; }
.fd-row-name { overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
.fd-row-size, .fd-row-date { overflow: hidden; color: var(--vs-text-3); font-size: 12px; white-space: nowrap; text-overflow: ellipsis; text-align: right; font-variant-numeric: tabular-nums; }
.fd-row-chev { font-size: 16px !important; color: var(--vs-text-3); }
.fd-creating { background: var(--vs-fill); }
.fd-new-name { grid-column: 2 / 5; height: 24px; padding: 0 8px; border: 0; border-radius: 7px; outline: none; background: var(--vs-recessed); box-shadow: 0 0 0 2px rgba(10, 132, 255, 0.6); }
.fd-empty { padding: 40px 16px; color: var(--vs-text-3); text-align: center; }

.fd-foot { display: flex; align-items: center; gap: 8px; padding: 12px 16px 14px 20px; }
.fd-foot-info { flex: 1; min-width: 0; display: flex; align-items: baseline; gap: 10px; overflow: hidden; white-space: nowrap; }
.fd-types { overflow: hidden; text-overflow: ellipsis; color: var(--vs-text-2); }
.fd-status { color: var(--vs-text-3); font-size: 12px; }
.fd-error { overflow: hidden; text-overflow: ellipsis; color: var(--vs-danger); font-weight: 500; }
.fd-btn {
    display: inline-flex; align-items: center; justify-content: center; gap: 6px; height: 30px; padding: 0 16px; flex-shrink: 0;
    border: 0; border-radius: 999px; background: var(--vs-fill-2); box-shadow: inset 0 0 0 1px var(--vs-stroke);
    font-weight: 500; cursor: pointer; white-space: nowrap;
}
.fd-btn .fd-ms { font-size: 17px; }
.fd-btn:hover:not(:disabled) { background: var(--vs-fill-3); }
.fd-btn.primary { min-width: 84px; background: #0a84ff; color: #fff; box-shadow: none; }
.fd-btn.primary:hover:not(:disabled) { background: #0a84ff; filter: brightness(1.08); }
.fd-btn.danger { background: #ff3b30; color: #fff; box-shadow: none; }
.fd-btn:disabled { opacity: 0.4; cursor: default; }

.fd-sheet {
    position: absolute; inset: 0; display: grid; place-items: center; border-radius: inherit;
    background: rgba(0, 0, 0, 0.22); -webkit-backdrop-filter: blur(6px); backdrop-filter: blur(6px);
    animation: wos-fd-fade 0.15s ease-out;
}
:root[data-appearance="light"] .fd-sheet { background: rgba(255, 255, 255, 0.3); }
.fd-sheet-card {
    display: flex; flex-direction: column; align-items: center; gap: 8px; width: min(380px, calc(100% - 32px)); padding: 22px 22px 18px;
    border-radius: 18px; background: var(--vs-dialog-bg); box-shadow: inset 0 0 0 1px var(--vs-surface-rim), 0 18px 50px rgba(0, 0, 0, 0.35); text-align: center;
    -webkit-backdrop-filter: blur(30px) saturate(1.6); backdrop-filter: blur(30px) saturate(1.6);
}
.fd-sheet-icon { font-size: 30px !important; color: #ffcc00; }
.fd-sheet-card h3 { margin: 2px 0 0; font-size: 14px; font-weight: 650; overflow-wrap: anywhere; }
.fd-sheet-card p { margin: 0; color: var(--vs-text-2); line-height: 1.45; overflow-wrap: anywhere; }
.fd-sheet-actions { display: flex; gap: 8px; margin-top: 8px; }

@media (max-width: 560px) {
    .fd-side { display: none; }
    .fd-row { grid-template-columns: 22px minmax(0, 1fr) 70px 16px; }
    .fd-row-date { display: none; }
}
`
