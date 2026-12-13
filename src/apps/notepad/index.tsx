import { Platform, PlatformEvent, UICallbackProps } from "@shared/index";
import { FileType } from '@shared/types';
import { getFileExtension } from "@shared/utils";

import _React from "react";
import { createRoot as _createRoot } from "react-dom/client";

import { EditorView, basicSetup } from "codemirror";
import { EditorState } from "@codemirror/state";
import { javascript, typescriptLanguage } from "@codemirror/lang-javascript";
import { html } from "@codemirror/lang-html";
import { placeholder } from "@codemirror/view";
import { HighlightStyle, syntaxHighlighting } from "@codemirror/language";
import { tags } from "@lezer/highlight";
import { Subject } from "rxjs";
import { GLASS_TOKENS_CSS, GLASS_SCROLLBAR_CSS, followAppearance } from "@shared/glass";


const platform: Platform = window.platform
// const React = platform.getService('react') as typeof _React
// const {createRoot} = platform.getService('ReactDOM') as {createRoot: typeof _createRoot}
let React: typeof _React
let createRoot: typeof _createRoot

const IMAGE_EXTENSIONS = ['.png', '.jpg', '.jpeg', '.gif', '.webp', '.svg', '.bmp', '.ico', '.avif']

// Spatial glass editor: transparent on the glass window, token colours, and syntax
// colours from --hl-* variables (Xcode-like light and dark palettes in the page CSS),
// so the whole editor follows the light/dark mode without being rebuilt.
const glassEditorTheme = EditorView.theme({
    '&': { height: '100%', backgroundColor: 'transparent', color: 'var(--vs-text)' },
    '.cm-scroller': { fontFamily: 'var(--vs-mono)', lineHeight: '1.55' },
    '.cm-content': { caretColor: 'var(--vs-text)', padding: '10px 0' },
    '.cm-cursor, .cm-dropCursor': { borderLeftColor: 'var(--vs-text)' },
    '.cm-gutters': { backgroundColor: 'transparent', color: 'var(--vs-text-3)', border: 'none', borderRight: '1px solid var(--vs-separator)' },
    '.cm-activeLine': { backgroundColor: 'var(--vs-fill)' },
    '.cm-activeLineGutter': { backgroundColor: 'var(--vs-fill)', color: 'var(--vs-text-2)' },
    '&.cm-focused .cm-selectionBackground, .cm-selectionBackground, .cm-content ::selection': { backgroundColor: 'var(--hl-selection) !important' },
    '.cm-selectionMatch': { backgroundColor: 'var(--vs-fill-2)' },
    '&.cm-focused .cm-matchingBracket': { backgroundColor: 'var(--vs-fill-3)', outline: '1px solid var(--vs-stroke)' },
    '.cm-placeholder': { color: 'var(--vs-text-3)' },
    '.cm-foldPlaceholder': { backgroundColor: 'var(--vs-fill-2)', border: 'none', color: 'var(--vs-text-2)' },
    '.cm-tooltip': { backgroundColor: 'var(--vs-menu-bg)', color: 'var(--vs-text)', border: 'none', borderRadius: '12px', boxShadow: 'var(--vs-surface-shadow), inset 0 0 0 1px var(--vs-stroke)', backdropFilter: 'blur(30px) saturate(170%)', overflow: 'hidden' },
    '.cm-tooltip-autocomplete > ul > li[aria-selected]': { backgroundColor: 'var(--vs-fill-3)', color: 'var(--vs-text)' },
    '.cm-panels': { backgroundColor: 'var(--vs-dialog-bg)', color: 'var(--vs-text)', backdropFilter: 'blur(30px) saturate(170%)' },
    '.cm-panels.cm-panels-top': { borderBottom: '1px solid var(--vs-separator)' },
    '.cm-panels.cm-panels-bottom': { borderTop: '1px solid var(--vs-separator)' },
    '.cm-textfield': { backgroundColor: 'var(--vs-recessed)', color: 'var(--vs-text)', border: 'none', borderRadius: '8px', padding: '3px 8px' },
    '.cm-button': { backgroundImage: 'none', backgroundColor: 'var(--vs-fill-2)', color: 'var(--vs-text)', border: 'none', borderRadius: '999px', padding: '2px 10px' },
    '.cm-searchMatch': { backgroundColor: 'var(--hl-search)', outline: 'none' },
    '.cm-searchMatch.cm-searchMatch-selected': { backgroundColor: 'var(--hl-selection)' },
})

const glassHighlight = HighlightStyle.define([
    { tag: [tags.keyword, tags.modifier, tags.controlKeyword, tags.operatorKeyword, tags.definitionKeyword, tags.moduleKeyword], color: 'var(--hl-keyword)', fontWeight: '600' },
    { tag: [tags.string, tags.special(tags.string), tags.regexp], color: 'var(--hl-string)' },
    { tag: [tags.number, tags.bool, tags.null, tags.atom], color: 'var(--hl-number)' },
    { tag: [tags.comment, tags.lineComment, tags.blockComment, tags.docComment], color: 'var(--hl-comment)', fontStyle: 'italic' },
    { tag: [tags.typeName, tags.className, tags.namespace, tags.standard(tags.variableName)], color: 'var(--hl-type)' },
    { tag: [tags.function(tags.variableName), tags.function(tags.propertyName), tags.macroName], color: 'var(--hl-function)' },
    { tag: [tags.propertyName, tags.attributeName], color: 'var(--hl-property)' },
    { tag: [tags.tagName, tags.angleBracket], color: 'var(--hl-tag)' },
    { tag: [tags.operator, tags.punctuation, tags.separator, tags.bracket], color: 'var(--vs-text-2)' },
    { tag: tags.invalid, color: 'var(--vs-danger)' },
])

const cacheName = 'MyFancyCacheName_v1';
const cacheRef = { current: null as Cache | null }

// caches.open(cacheName).then((cache) => {cacheRef.current = cache})
const putCache = (key: string, value: string) => {
    const extContentTypeMap = {
        '.html': 'text/html',
        '.js': 'application/javascript',
        '.png': 'image/png'
    } as const
    const ext = getFileExtension(key)
    cacheRef.current?.put(key,
        new Response(value, { headers: { 'Content-Type': (extContentTypeMap[ext as keyof typeof extContentTypeMap] || 'text/html') } })
    )
}


const fullScreenCallbackRef = {
    current: (...args: any[]) => { }
}
const resizeCallbackRef = {
    current: (...args: any[]) => { }
}
platform.register('fullscreen', (...args: any[]) => fullScreenCallbackRef.current(...args))
platform.register('resize', (...args: any[]) => resizeCallbackRef.current(...args))

platform.host.registerCommand('ui.notepad', (body: HTMLBodyElement, props: UICallbackProps, file?: FileType) => {

    React = platform.getService('React') as typeof _React
    createRoot = (platform.getService('ReactDOM') as {createRoot: typeof _createRoot}).createRoot;
    const fs = platform.host.getFS()

    if (typeof file === 'string') {
        
        file = {
            name: (file as string).split('/').at(-1)!,
            path: file,
            meta: { ext: getFileExtension(file) },
            type: fs.statSync(file).isDirectory() ? 'dir' : 'file'
        }
    }

    if (!file) {
        file = {
            name: '123.html',
            path: '/tmp/123.html',
            meta: { ext: '.html' },
            type: 'file'
        }

        if(!fs.existsSync(file.path)) {
            fs.writeFileSync(file.path, '')
        }
    }

    const container = platform.window.document.createElement('div')
    body.appendChild(container)
    const win = body.ownerDocument.defaultView!;

    const styles = new win.CSSStyleSheet()
    // Spatial glass look, light or dark (Settings › Window Manager › Themes › Mode).
    const windowProps = props as UICallbackProps & { setWindowMaterial?: (material: string) => void }
    if (typeof windowProps.setWindowMaterial === 'function') windowProps.setWindowMaterial('glass')
    followAppearance(platform, body.ownerDocument)

    styles.replace(`
        ${GLASS_TOKENS_CSS}
        ${GLASS_SCROLLBAR_CSS}
        :root {
            --hl-keyword: #ff8ac0; --hl-string: #ff9a8a; --hl-number: #f0e08a; --hl-comment: #b4bec8;
            --hl-type: #8fe6ff; --hl-function: #8ef0d4; --hl-property: #c6f5ea; --hl-tag: #ff8ac0;
            --hl-selection: rgba(255, 255, 255, 0.22); --hl-search: rgba(255, 214, 102, 0.28);
        }
        :root[data-appearance="light"] {
            --hl-keyword: #ad3da4; --hl-string: #c41a16; --hl-number: #1c00cf; --hl-comment: #707f8c;
            --hl-type: #0b4f79; --hl-function: #326d74; --hl-property: #3e6d74; --hl-tag: #ad3da4;
            --hl-selection: rgba(10, 100, 214, 0.18); --hl-search: rgba(255, 196, 0, 0.32);
        }
        html, body {
            margin: 0;
            padding:0;
            font-family: var(--vs-font);
            height: 100svh;
            background: transparent;
            color: var(--vs-text);
            -webkit-font-smoothing: antialiased;
        }

        .np-shell { display: flex; height: 100%; }
        .np-rail {
            width: 3.25rem;
            height: 100%;
            flex-shrink: 0;
            display: flex;
            flex-direction: column;
            align-items: center;
            gap: .45rem;
            padding-top: .7rem;
            background: var(--vs-sidebar);
            border-right: 1px solid var(--vs-separator);
        }
        .np-rail .np-btn {
            width: 2.2rem;
            height: 2.2rem;
            display: inline-flex;
            align-items: center;
            justify-content: center;
            border-radius: 50%;
            background: var(--vs-fill-2);
            box-shadow: inset 0 0 0 1px var(--vs-stroke);
            color: var(--vs-text);
            font-size: 20px !important;
            cursor: pointer;
            transition: background .18s var(--vs-ease), transform .18s var(--vs-ease);
        }
        .np-rail .np-btn:hover { background: var(--vs-fill-3); }
        .np-rail .np-btn:active { transform: scale(.94); }
        .np-editor { width: calc(100% - 3.25rem); height: 100%; }

        @font-face {
            font-family: 'Material Symbols Outlined';
            font-style: normal;
            font-weight: 100 700;
            src: url(https://fonts.gstatic.com/s/materialsymbolsoutlined/v138/kJEhBvYX7BgnkSrUwT8OhrdQw4oELdPIeeII9v6oFsLjBuVY.woff2) format('woff2');
        }
        .material-symbols-outlined {
            font-family: 'Material Symbols Outlined';
            font-weight: normal;
            font-style: normal;
            font-size: 24px;
            line-height: 1;
            letter-spacing: normal;
            text-transform: none;
            display: inline-block;
            white-space: nowrap;
            word-wrap: normal;
            direction: ltr;
            -webkit-font-feature-settings: 'liga';
            -webkit-font-smoothing: antialiased;
            font-variation-settings: 'FILL' 0, 'wght' 300;
        }
    
        * {
            box-sizing: border-box;
        }

        textarea {
            width: 100%;
            padding: 0;
            margin: 0;
            border: none;
        }

        .cm-editor { height: 100% }
        .cm-scroller { overflow: auto }

    `)

    body.ownerDocument.adoptedStyleSheets.push(styles)

    const move = (diff: { [key in 'left' | 'right' | 'top' | 'bottom']?: number }) => {
        return () => {
            const rect = props.getBoundingClientRect()
            const dir = { left: 0, right: 0, top: 0, bottom: 0, ...diff }
            const newPosition = { ...rect, left: rect.left + dir.left, right: rect.right + dir.right, top: rect.top + dir.top, bottom: rect.bottom + dir.bottom }
            props.setBoundingClientRect(newPosition)
        }
    }

    move({ right: 100, left: 100, top: 100, bottom: 100 })();

    props.setTitle(file.path)
    props.setWindowView(true)
    render(container, { ...props, file })
    fullScreenCallbackRef.current = props.toggleFullScreen
    resizeCallbackRef.current = props.setBoundingClientRect

}, { icon: 'edit_note', title: 'Edit (about.html)', fullScreen: false, fileExtensions: ['*'] })

const render = (container: HTMLElement, props: UICallbackProps & { file: FileType }) => {

    const root = createRoot(container)

    root.render(<App {...props} />)
}


const App = (props: UICallbackProps & { file: FileType }) => {
    const fs = platform.host.getFS();
    const scriptRef = React.useRef<string>(fs.readFileSync(props.file.path).toString() || '')
    const editorRef = React.useRef<EditorView | null>(null);
    const save = () => {
        if (editorRef.current) {
            scriptRef.current = editorRef.current.state.doc.toString()
        }

        fs.writeFileSync(props.file.path, scriptRef.current);

        // localStorage.setItem(props.file.path, scriptRef.current)
        // putCache(`/cache${props.file.path}`, scriptRef.current)

        // platform.host.getServiceWorker()?.postMessage({type: "OPEN_SOCKET", payload: {id: 1}});
    }


    const move = (diff: { [key in 'left' | 'right' | 'top' | 'bottom']?: number }) => {
        return () => {
            const rect = props.getBoundingClientRect()
            const dir = { left: 0, right: 0, top: 0, bottom: 0, ...diff }
            const newPosition = { ...rect, left: rect.left + dir.left, right: rect.right + dir.right, top: rect.top + dir.top, bottom: rect.bottom + dir.bottom }
            props.setBoundingClientRect(newPosition)
        }
    }

    const openIframe = () => {
        platform.host.openWindow('ui.iframe', props.file.path)
    }

    // Run buttons run the editor's (possibly unsaved) buffer. Outside the
    // system folders that's an explicit Run that asks first, naming the file
    // (decisions.md D10) — the same confirmation as host.runFile.
    const runSource = () => {
        if (!platform.host.confirmRun(props.file.path)) return
        const code = editorRef.current?.state.doc.toString() || '';
        platform.host.execCommand(code, platform)
    }


    const runningInstencesRef = React.useRef<Array<() => void>>([])
    const runJS = () => {
        if (!platform.host.confirmRun(props.file.path)) return
        runningInstencesRef.current.forEach(ref => typeof ref === 'function' && ref())

        const code = editorRef.current?.state.doc.toString() || '';

        // const ctx = { platform, React, ReactDOM: { createRoot } }
        // const program = Babel.transform(code, { presets: ['env', "react"] });
        // console.log(program);
        // const factory = new Function(...Object.keys(ctx), program.code);
        // factory.call(ctx, ...Object.values(ctx));


        // Add Platform
        const platformEventEmitter = new Subject<PlatformEvent>();
        // const newPlatform = new Platform(platformEventEmitter, props.url, props.url);
        //@ts-ignore
        const newPlatform = new platform.constructor(platformEventEmitter, props.url, props.file.path);
        newPlatform.setHost(platform.host);
        // newPlatform.register('props', props);
        // newPlatform.register('$args', props.$args);
        // newPlatform.register('React', React)
        // newPlatform.register('ReactDOM', { createRoot })

        const destroy = newPlatform.host.execString(code, props.file.path, newPlatform)
        runningInstencesRef.current.push(destroy)
    }

    const ref = React.useRef<HTMLDivElement>(null)
    React.useEffect(() => {
        if (!ref.current) return;

        editorRef.current = new EditorView({
            parent: ref.current,
            state: EditorState.create({
                doc: scriptRef.current,
                extensions: [
                    basicSetup,
                    props.file.name.endsWith('.html') ? html() : javascript({ 
                        typescript: props.file.name.endsWith('.js') || props.file.name.endsWith('.jsx') || props.file.name.endsWith('.ts') || props.file.name.endsWith('.tsx'),
                        jsx: true
                    }),
                    placeholder("Type something here..."),
                    glassEditorTheme,
                    syntaxHighlighting(glassHighlight),
                ]
            })
        });

    }, [ref.current])

    React.useEffect(() => {
        const unsubscribeOnWindowDestroy = props.onDestroy(() => {
            editorRef.current?.destroy()
        });
    }, []);

    // const compileTs = () => {
    //     const modules = {
    //         react: React,
    //         platform: platform
    //     }
    //     const ctx = {
    //         require: (moduleName: string) => {
    //             return modules[moduleName as keyof typeof modules] || {};
    //         }
    //     };
    //     const code = scriptRef.current = editorRef.current!.state.doc.toString() || '';
    //     // const program = Babel.transform(code, {presets: ['env']});
    //     // console.log(program);

    //     // const factory = new Function(...Object.keys(ctx), program.code);
    //     // factory(...Object.values(ctx));

    //     // const jsBlob = new Blob([program.code], {type: 'application/javascript'});
    //     const jsBlob = new Blob([code], {type: 'application/javascript'});
    //     const url = URL.createObjectURL(jsBlob)



    //     const loadModule = () => {
    //         const configPlacegholder = `{
    //             "url": "${url}",
    //             "metedata": {
    //                 "version": "0.0.1"
    //             },
    //             "params": []
    //         }`
    //         const form = {
    //             namespace: 'new-app',
    //             config: configPlacegholder
    //         }
    //         const config = JSON.parse(form.config)
    //         console.log({...form, config})
    //         platform.host.callCommand('core.add-module', form.namespace, config)
    //     }

    //     loadModule();
    // }

    return (
        <div className="np-shell">
            <div className="np-rail">
                <span className="material-symbols-outlined np-btn" onClick={save} aria-label="save" title="save">save</span>

                {props.file.name.endsWith('.html') ? <span className="material-symbols-outlined np-btn" onClick={openIframe} aria-label="open_in_browser" title="open in iframe">open_in_browser</span> : null}
                {IMAGE_EXTENSIONS.some(ext => props.file.name.endsWith(ext)) ? <span className="material-symbols-outlined np-btn" onClick={openIframe} aria-label="open_in_browser" title="open in iframe">open_in_browser</span> : null}
                {props.file.name.endsWith('.run') ? <span className="material-symbols-outlined np-btn" onClick={runSource} aria-label="terminal" title="open in terminal">terminal</span> : null}
                {props.file.name.endsWith('.js') ? <span className="material-symbols-outlined np-btn" onClick={runJS} aria-label="run" title="Run">terminal</span> : null}
                {/* {props.file.name.endsWith('.ts') ? <span className="material-symbols-outlined" style={{cursor: 'pointer'}} onClick={compileTs} aria-label="compile" title="compile">token</span> : null} */}


                {/* <button onClick={save} >save</button> */}
                {/* <button onClick={props.close} >close</button> */}
                {/* <button onClick={props.toggleFullScreen} >toggleFullScreen</button> */}
                {/* <button onClick={move({right:10, left:10})} >moveRight</button> */}
                {/* <button onClick={move({right:-10, left: -10})} >moveLeft</button> */}
                {/* <button onClick={move({top:-10, bottom: -10})} >moveTop</button> */}
                {/* <button onClick={move({top:10, bottom: 10})} >moveDown</button> */}

            </div>
            <div ref={ref} className="np-editor"></div>
            {/* <textarea defaultValue={scriptRef.current} onChange={ev => scriptRef.current=ev.target.value}></textarea> */}
        </div>
    )
}

