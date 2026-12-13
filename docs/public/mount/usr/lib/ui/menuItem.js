
const platform = window.platform;
const React = platform.getService("React");

// Desktop context menu item template. The layout (src/core/layout/contextmenu.tsx)
// renders groups and submenu rows itself and passes everything else here, with
// `iconSpace` true when some item in the same panel has an icon (items without
// one then get a blank spacer, so titles line up).
const ICON_NAME = /^[a-z0-9_]{1,40}$/;

exports.default = ({item, onClick, iconSpace}) => {
  if (item.type === 'divider') {
    return <hr style={{ margin: '5px 10px', border: 'none', borderTop: '1px solid var(--vs-separator, rgba(127,127,127,0.2))', flexShrink: 0 }} />;
  }
  const icon = typeof item.icon === 'string' && ICON_NAME.test(item.icon) ? item.icon : undefined;
  return (
    <button key={item.id} onClick={ev => onClick(ev)}>
      {/* The glyph comes from data-icon via CSS (.ctx-icon::before), so the button's
          text stays its title. */}
      {icon || iconSpace ? <span className="ctx-icon material-symbols-outlined" data-icon={icon} aria-hidden="true" /> : null}
      <span className="ctx-label">{item.title}</span>
    </button>
  );
}

exports.getStyles = (containerId, items) => {
  return `
    #${containerId} .ctx-panel > button,
    #${containerId} .ctx-child-btn {
      cursor: pointer;
      text-align: start;
      display: flex;
      align-items: center;
      gap: 10px;
      width: 15rem;
      height: 2.4rem;
      border: none;
      background: transparent;
      border-radius: 12px;
      padding: 0 14px;
      font-size: 13px;
      /* <button> is a form control - browsers reset its text color via the
         UA stylesheet instead of inheriting it, so without this the menu's
         ambient text color (--vs-text, set on .contextmenu, see
         src/core/layout/styles/contextmenu.ts) never reaches the buttons
         themselves no matter how the container is styled. */
      color: inherit;
      font: inherit;
    }

    #${containerId} .ctx-flyout > button {
      width: auto;
      min-width: 12rem;
      max-width: 18rem;
    }

    .ctx-child-btn {
      padding-left: 26px !important;
      height: 2.5rem !important;
      opacity: 0.9;
    }

    /* Glass hover pill (--vs-* tokens from the desktop document). */
    #${containerId} .ctx-panel > button:hover,
    #${containerId} .ctx-child-btn:hover {
      background: var(--vs-fill-2, rgba(0,0,0,0.85));
      color: inherit;
    }
  `
}
