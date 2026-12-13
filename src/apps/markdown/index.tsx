import { Platform, UICallbackProps } from "@shared/index";
import React from "react";
import { createRoot } from "react-dom/client";
import { parseMarkdown } from "./markdown";
import { GLASS_TOKENS_CSS, GLASS_SCROLLBAR_CSS, followAppearance } from "@shared/glass";

const platform: Platform = window.platform;

const fullScreenCallbackRef = {
    current: (...args: any[]) => {}
}
platform.register('fullscreen', (...args: any[]) => fullScreenCallbackRef.current(...args))

let subscriptions: Array<{ unsubscribe: () => void }> = []

platform.host.registerCommand('ui.markdown', (body: HTMLBodyElement, props: UICallbackProps, filePath?: string) => {
    if (!body) {
        console.error('Invalid command call. first item must be a dom element')
        return
    }

    subscriptions = []

    const container = platform.window.document.createElement('div')
    body.appendChild(container)
    const win = body.ownerDocument.defaultView!

    // Spatial glass look, light or dark (Settings › Window Manager › Themes › Mode).
    const windowProps = props as UICallbackProps & { setWindowMaterial?: (material: string) => void }
    if (typeof windowProps.setWindowMaterial === 'function') windowProps.setWindowMaterial('glass')
    followAppearance(platform, body.ownerDocument)

    const styles = new win.CSSStyleSheet()
    styles.replace(`
        ${GLASS_TOKENS_CSS}
        ${GLASS_SCROLLBAR_CSS}
        html, body {
            margin: 0;
            padding: 0;
            font-family: var(--vs-font);
            height: 100%;
            background: transparent;
            color: var(--vs-text);
            -webkit-font-smoothing: antialiased;
        }
        * { box-sizing: border-box; }
        .md-error { padding: 2rem; color: var(--vs-danger); }
        .md-scroll { height: 100%; overflow: auto; padding: 2rem 3rem 3rem; line-height: 1.65; font-size: 14.5px; }
        .md-body { max-width: 46rem; margin: 0 auto; }
        .md-body h1 { font-size: 2.1em; font-weight: 700; letter-spacing: -0.02em; margin: .4em 0 .6em; }
        .md-body h2 { font-size: 1.45em; font-weight: 650; letter-spacing: -0.01em; border-bottom: 1px solid var(--vs-separator); padding-bottom: .35em; margin: 1.4em 0 .6em; }
        .md-body h3 { font-size: 1.2em; font-weight: 600; margin: 1.2em 0 .5em; }
        .md-body h4, .md-body h5, .md-body h6 { margin: 1em 0 .5em; font-weight: 600; }
        .md-body p { margin: 0 0 1em; }
        .md-body code { background: var(--vs-recessed); padding: .15em .45em; border-radius: 6px; font-size: 86%; font-family: var(--vs-mono); }
        .md-body pre { background: var(--vs-fill); box-shadow: inset 0 0 0 1px var(--vs-stroke); padding: 1em 1.2em; border-radius: 16px; overflow-x: auto; }
        .md-body pre code { background: none; padding: 0; font-size: 90%; }
        .md-body blockquote { margin: 1em 0; padding: .6em 1.1em; border-radius: 14px; background: var(--vs-fill); box-shadow: inset 3px 0 0 var(--vs-selected-rim); color: var(--vs-text-2); }
        .md-body ul, .md-body ol { padding-left: 1.6em; }
        .md-body li { margin: .25em 0; }
        .md-body a { color: var(--vs-link); text-decoration: none; }
        .md-body a:hover { text-decoration: underline; }
        .md-body hr { border: none; border-top: 1px solid var(--vs-separator); margin: 1.6em 0; }
        .md-body img { max-width: 100%; border-radius: 12px; }
        .md-body table { border-collapse: collapse; margin: 1em 0; }
        .md-body th, .md-body td { padding: .45em .8em; border-bottom: 1px solid var(--vs-separator); text-align: left; }
        .md-body del { color: var(--vs-text-3); }
    `)
    body.ownerDocument.adoptedStyleSheets.push(styles)

    props.setWindowView(true)
    props.setTitle(filePath ? filePath.split('/').pop()! : 'Markdown')

    const root = createRoot(container)
    root.render(<MarkdownViewer filePath={filePath} props={props} />)

    fullScreenCallbackRef.current = () => {
        setTimeout(() => props.toggleFullScreen(), 0)
    }

    subscriptions.push({ unsubscribe: () => { root.unmount(); container.remove() } })
}, {
    icon: 'description', title: 'Markdown', fullScreen: false, fileExtensions: ['.md'],
    // The built-in viewer: the Markdown app from the registry (markdown-reader,
    // commandName ui.markdown) may replace it when the user installs it (KRN-10).
    fallback: true,
})


const MarkdownViewer = ({ filePath, props }: { filePath?: string, props: UICallbackProps }) => {
    const [html, setHtml] = React.useState('')
    const [error, setError] = React.useState('')

    React.useEffect(() => {
        if (!filePath) { setError('No file specified'); return }
        try {
            const fs = platform.host.getFS()
            const content = fs.readFileSync(filePath).toString()
            setHtml(parseMarkdown(content))
        } catch (e: any) {
            setError(e.message || 'Failed to read file')
        }
    }, [filePath])

    React.useEffect(() => {
        const { remove } = props.appendActionButton({
            icon: 'edit_note',
            title: 'Edit in Notepad',
            onClick: () => {
                if (filePath) platform.host.openWindow('ui.notepad', filePath)
            }
        })
        return () => remove()
    }, [])

    if (error) return <div className="md-error">{error}</div>

    return (
        <div className="md-scroll">
            <div className="md-body" dangerouslySetInnerHTML={{ __html: html }} />
        </div>
    )
}
