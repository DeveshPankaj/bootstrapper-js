const React = platform.getService('React')
const ReactDOM = platform.getService('ReactDOM')

// Settings › Browser Agents: the tools this desktop offers to a browser's agent (WebMCP,
// src/system/webmcp.ts), when it asks first, and what agents have done since the page loaded.
// Everything goes through the webmcp.status and webmcp.configure commands.

const ACCESS = {
  read: { label: 'Looks', icon: 'visibility' },
  open: { label: 'Opens and shows', icon: 'open_in_new' },
  change: { label: 'Changes', icon: 'edit' },
  delete: { label: 'Deletes', icon: 'delete' },
}
const ASK = [
  { id: 'changes', label: 'Before every change' },
  { id: 'deletes', label: 'Only before deleting' },
  { id: 'never', label: 'Never' },
]
const RESULT = {
  running: { label: 'Waiting', color: 'var(--vs-text-2)' },
  done: { label: 'Done', color: 'var(--vs-success)' },
  failed: { label: 'Failed', color: 'var(--vs-warning)' },
  declined: { label: 'Not allowed', color: 'var(--vs-danger)' },
}
const GROUP = { marginBottom: 18 }
const WORDS = { wordBreak: 'normal', overflowWrap: 'anywhere' } // the stylesheet breaks words anywhere
const read = () => platform.host.callCommand('webmcp.status')
const Icon = ({ name }) => <span className="material-symbols-outlined" aria-hidden="true" style={{ fontSize: 18, color: 'var(--vs-text-2)', flexShrink: 0 }}>{name}</span>

const BrowserAgents = () => {
  const [s, setS] = React.useState(read)
  React.useEffect(() => {
    const id = setInterval(() => setS(read()), 1500)
    return () => clearInterval(id)
  }, [])
  if (!s) return null
  const set = (patch) => setS(platform.host.callCommand('webmcp.configure', patch))
  const { settings } = s
  const toggle = (name, on) => set({ off: on ? settings.off.filter(n => n !== name) : [...settings.off, name] })

  return (
    <div className="settings-page" data-page="browser-agents">
      <h1 className="settings-page-title">Browser Agents</h1>
      <p className="settings-page-subtitle">
        A browser with a built-in agent can use this desktop through tools: find and open apps, read and
        write your files, arrange windows. It works through WebMCP, a new browser feature.
      </p>

      <div className="settings-group" style={GROUP}>
        <div className="settings-group-body">
          <div className="settings-row" data-status={s.supported ? 'supported' : 'unsupported'}>
            <Icon name={s.supported ? 'check_circle' : 'info'} />
            <div className="settings-row-text" style={{ flex: 1 }}>
              <div className="settings-row-title">{s.supported ? 'This browser has WebMCP' : 'This browser doesn’t have WebMCP'}</div>
              <div className="settings-row-subtitle" style={WORDS}>
                {s.supported
                  ? (settings.enabled ? `${s.tools.filter(t => t.on && !t.problem).length} tools are on offer to its agent.` : 'Nothing is on offer while this is off.')
                  : 'Chrome 149 and later have it as a trial: the site needs a trial token, or turn on the WebMCP flag in chrome://flags to try it yourself.'}
              </div>
            </div>
          </div>
          <label className="settings-row">
            <div className="settings-row-text" style={{ flex: 1 }}>
              <div className="settings-row-title">Let browser agents use this desktop</div>
            </div>
            <input type="checkbox" data-field="enabled" checked={settings.enabled} onChange={e => set({ enabled: e.target.checked })} />
          </label>
        </div>
      </div>

      <div className="settings-group" style={GROUP}>
        <div className="settings-group-title">Permission</div>
        <div className="settings-group-body">
          <label className="settings-row">
            <div className="settings-row-text" style={{ flex: 1 }}>
              <div className="settings-row-title">Ask me</div>
              <div className="settings-row-subtitle" style={WORDS}>Opening a web address, installing an app, and files on other computers always ask.</div>
            </div>
            <select className="settings-select" data-field="ask" value={settings.ask} onChange={e => set({ ask: e.target.value })}>
              {ASK.map(o => <option key={o.id} value={o.id}>{o.label}</option>)}
            </select>
          </label>
          {s.changesAllowed && (
            <div className="settings-row">
              <div className="settings-row-text" style={{ flex: 1 }}>
                <div className="settings-row-title">Changes are allowed until this page reloads</div>
              </div>
              <button className="settings-btn" data-action="ask-again" onClick={() => set({ changesAllowed: false })}>Ask again</button>
            </div>
          )}
          <label className="settings-row">
            <div className="settings-row-text" style={{ flex: 1 }}>
              <div className="settings-row-title">Allow hidden files</div>
              <div className="settings-row-subtitle" style={WORDS}>Apps keep keys, tokens and private data in files whose name starts with a dot.</div>
            </div>
            <input type="checkbox" data-field="hidden" checked={settings.hidden} onChange={e => set({ hidden: e.target.checked })} />
          </label>
        </div>
      </div>
      <p className="settings-hint" style={{ margin: '-8px 4px 18px' }}>
        With these tools an agent can’t change system files, run scripts or change the settings on this
        page. What it reads goes to the service behind it.
      </p>

      <div className="settings-group" style={GROUP}>
        <div className="settings-group-title">Activity since the page loaded</div>
        <div className="settings-group-body" data-role="log" style={{ maxHeight: 280, overflowY: 'auto' }}>
          {s.log.length === 0 && <div className="settings-row"><div className="settings-row-text"><div className="settings-row-subtitle" style={WORDS}>No agent has used a tool yet.</div></div></div>}
          {s.log.map((l, i) => (
            <div className="settings-row" key={`${l.at}-${i}`} data-result={l.result}>
              <div className="settings-row-text" style={{ flex: 1, minWidth: 0 }}>
                <div className="settings-row-title" style={{ overflowWrap: 'anywhere' }}>{l.title}</div>
                <div className="settings-row-subtitle" style={WORDS}>{new Date(l.at).toLocaleTimeString()} · {l.tool}{l.error ? ` · ${l.error}` : ''}</div>
              </div>
              <span style={{ fontSize: 12, color: RESULT[l.result].color, whiteSpace: 'nowrap' }}>{l.result === 'done' && l.asked ? 'Allowed' : RESULT[l.result].label}</span>
            </div>
          ))}
        </div>
      </div>

      {Object.keys(ACCESS).map(a => {
        const tools = s.tools.filter(t => t.access === a)
        return tools.length ? (
          <div className="settings-group" style={GROUP} key={a}>
            <div className="settings-group-title">{ACCESS[a].label}</div>
            <div className="settings-group-body">
              {tools.map(t => (
                <label className="settings-row" key={t.name} data-tool={t.name} title={t.description}>
                  <Icon name={ACCESS[a].icon} />
                  <div className="settings-row-text" style={{ flex: 1, minWidth: 0 }}>
                    <div className="settings-row-title">{t.title}</div>
                    <div className="settings-row-subtitle" style={WORDS}>{t.name}{t.app ? ` · from ${t.app}` : ''}{t.problem ? ` · not registered: ${t.problem}` : ''}</div>
                  </div>
                  <input type="checkbox" checked={!settings.off.includes(t.name)} disabled={!settings.enabled} onChange={e => toggle(t.name, e.target.checked)} />
                </label>
              ))}
            </div>
          </div>
        ) : null
      })}
    </div>
  )
}

platform.getService('settings').registerSection('16-browser-agents', (container) => {
  const root = ReactDOM.createRoot(container)
  root.render(React.createElement(BrowserAgents))
  return () => setTimeout(() => root.unmount(), 0)
}, {
  title: 'Browser Agents',
  icon: 'smart_toy',
  color: '#af52de',
})
