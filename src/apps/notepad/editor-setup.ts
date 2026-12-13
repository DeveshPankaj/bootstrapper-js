// The CodeMirror setup every Notepad tab uses: glass theme, syntax colours from --hl-*
// variables (so light/dark switch without rebuilding), and compartments for the parts a
// tab can change later (language, word wrap, indentation).
import { EditorView, basicSetup } from 'codemirror'
import { Compartment, EditorState, Extension } from '@codemirror/state'
import { keymap } from '@codemirror/view'
import { indentWithTab } from '@codemirror/commands'
import { HighlightStyle, indentUnit, syntaxHighlighting } from '@codemirror/language'
import { tags } from '@lezer/highlight'
import { languageSupport } from './languages'
import type { Indent, LanguageId } from './model'

export const glassEditorTheme = EditorView.theme({
    '&': { height: '100%', backgroundColor: 'transparent', color: 'var(--vs-text)', fontSize: 'var(--np-font-size, 13px)' },
    '.cm-scroller': { fontFamily: 'var(--vs-mono)', lineHeight: '1.55', overflow: 'auto' },
    '.cm-content': { caretColor: 'var(--vs-text)', padding: '6px 0' },
    '.cm-cursor, .cm-dropCursor': { borderLeftColor: 'var(--vs-text)', borderLeftWidth: '2px' },
    '.cm-gutters': { backgroundColor: 'transparent', color: 'var(--vs-text-3)', border: 'none' },
    '.cm-lineNumbers .cm-gutterElement': { padding: '0 10px 0 14px' },
    '.cm-activeLine': { backgroundColor: 'var(--vs-fill)' },
    '.cm-activeLineGutter': { backgroundColor: 'transparent', color: 'var(--vs-text)' },
    '&.cm-focused .cm-selectionBackground, .cm-selectionBackground, .cm-content ::selection': { backgroundColor: 'var(--hl-selection) !important' },
    '.cm-selectionMatch': { backgroundColor: 'var(--vs-fill-2)' },
    '&.cm-focused .cm-matchingBracket': { backgroundColor: 'var(--vs-fill-3)', outline: '1px solid var(--vs-stroke)' },
    '.cm-foldPlaceholder': { backgroundColor: 'var(--vs-fill-2)', border: 'none', color: 'var(--vs-text-2)' },
    '.cm-tooltip': { backgroundColor: 'var(--vs-menu-bg)', color: 'var(--vs-text)', border: 'none', borderRadius: '10px', boxShadow: 'var(--vs-surface-shadow), inset 0 0 0 1px var(--vs-stroke)', backdropFilter: 'blur(30px) saturate(170%)', overflow: 'hidden' },
    '.cm-tooltip-autocomplete > ul > li[aria-selected]': { backgroundColor: 'var(--vs-fill-3)', color: 'var(--vs-text)' },
    '.cm-panels': { backgroundColor: 'var(--vs-dialog-bg)', color: 'var(--vs-text)', backdropFilter: 'blur(30px) saturate(170%)' },
    '.cm-panels.cm-panels-top': { borderBottom: '1px solid var(--vs-separator)' },
    '.cm-panels.cm-panels-bottom': { borderTop: '1px solid var(--vs-separator)' },
    '.cm-textfield': { backgroundColor: 'var(--vs-recessed)', color: 'var(--vs-text)', border: 'none', borderRadius: '6px', padding: '3px 8px' },
    '.cm-button': { backgroundImage: 'none', backgroundColor: 'var(--vs-fill-2)', color: 'var(--vs-text)', border: 'none', borderRadius: '999px', padding: '2px 10px' },
    '.cm-searchMatch': { backgroundColor: 'var(--hl-search)', outline: 'none' },
    '.cm-searchMatch.cm-searchMatch-selected': { backgroundColor: 'var(--hl-selection)' },
})

export const glassHighlight = HighlightStyle.define([
    { tag: [tags.keyword, tags.modifier, tags.controlKeyword, tags.operatorKeyword, tags.definitionKeyword, tags.moduleKeyword], color: 'var(--hl-keyword)', fontWeight: '600' },
    { tag: [tags.string, tags.special(tags.string), tags.regexp, tags.character], color: 'var(--hl-string)' },
    { tag: [tags.number, tags.bool, tags.null, tags.atom], color: 'var(--hl-number)' },
    { tag: [tags.comment, tags.lineComment, tags.blockComment, tags.docComment, tags.meta], color: 'var(--hl-comment)', fontStyle: 'italic' },
    { tag: [tags.typeName, tags.className, tags.namespace, tags.standard(tags.variableName)], color: 'var(--hl-type)' },
    { tag: [tags.function(tags.variableName), tags.function(tags.propertyName), tags.macroName], color: 'var(--hl-function)' },
    { tag: [tags.propertyName, tags.attributeName, tags.labelName], color: 'var(--hl-property)' },
    { tag: [tags.tagName, tags.angleBracket], color: 'var(--hl-tag)' },
    { tag: [tags.operator, tags.punctuation, tags.separator, tags.bracket], color: 'var(--vs-text-2)' },
    { tag: tags.heading, color: 'var(--hl-keyword)', fontWeight: '700' },
    { tag: [tags.link, tags.url], color: 'var(--vs-link)', textDecoration: 'underline' },
    { tag: tags.emphasis, fontStyle: 'italic' },
    { tag: tags.strong, fontWeight: '700' },
    { tag: tags.strikethrough, textDecoration: 'line-through' },
    { tag: [tags.inserted], color: 'var(--vs-success)' },
    { tag: [tags.deleted], color: 'var(--vs-danger)' },
    { tag: tags.invalid, color: 'var(--vs-danger)' },
])

export const langComp = new Compartment()
export const wrapComp = new Compartment()
export const indentComp = new Compartment()

export const indentExtension = (indent: Indent): Extension => [
    indentUnit.of(indent.tabs ? '\t' : ' '.repeat(indent.size)),
    EditorState.tabSize.of(indent.size),
]
export const wrapExtension = (wrap: boolean): Extension => (wrap ? EditorView.lineWrapping : [])

/** A tab's editor state. `listener` is the window's one update listener (shared by all tabs). */
export const makeState = (doc: string, o: { lang: LanguageId; indent: Indent; wrap: boolean; listener: Extension }) =>
    EditorState.create({
        doc,
        extensions: [
            basicSetup,
            keymap.of([indentWithTab]),
            langComp.of(languageSupport(o.lang)),
            wrapComp.of(wrapExtension(o.wrap)),
            indentComp.of(indentExtension(o.indent)),
            glassEditorTheme,
            syntaxHighlighting(glassHighlight),
            o.listener,
        ],
    })

export { EditorView, EditorState }
