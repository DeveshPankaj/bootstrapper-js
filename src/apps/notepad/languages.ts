// CodeMirror support for each LanguageId (model.ts). Lezer grammars where CodeMirror has
// one, legacy stream modes for the rest; plain text gets no extension.
import type { Extension } from '@codemirror/state'
import { StreamLanguage } from '@codemirror/language'
import { javascript } from '@codemirror/lang-javascript'
import { html } from '@codemirror/lang-html'
import { css } from '@codemirror/lang-css'
import { json } from '@codemirror/lang-json'
import { markdown } from '@codemirror/lang-markdown'
import { python } from '@codemirror/lang-python'
import { xml } from '@codemirror/lang-xml'
import { yaml } from '@codemirror/legacy-modes/mode/yaml'
import { shell } from '@codemirror/legacy-modes/mode/shell'
import { powerShell } from '@codemirror/legacy-modes/mode/powershell'
import { c, cpp, csharp, java, kotlin, scala, dart } from '@codemirror/legacy-modes/mode/clike'
import { go } from '@codemirror/legacy-modes/mode/go'
import { rust } from '@codemirror/legacy-modes/mode/rust'
import { ruby } from '@codemirror/legacy-modes/mode/ruby'
import { lua } from '@codemirror/legacy-modes/mode/lua'
import { standardSQL } from '@codemirror/legacy-modes/mode/sql'
import { toml } from '@codemirror/legacy-modes/mode/toml'
import { properties } from '@codemirror/legacy-modes/mode/properties'
import { diff } from '@codemirror/legacy-modes/mode/diff'
import { dockerFile } from '@codemirror/legacy-modes/mode/dockerfile'
import { swift } from '@codemirror/legacy-modes/mode/swift'
import { perl } from '@codemirror/legacy-modes/mode/perl'
import { r } from '@codemirror/legacy-modes/mode/r'
import type { LanguageId } from './model'

// legacy-modes types its parsers with @codemirror/streamparser's StreamParser, the same
// shape as @codemirror/language's.
const stream = (mode: unknown) => () => StreamLanguage.define(mode as Parameters<typeof StreamLanguage.define>[0])

const SUPPORT: Record<LanguageId, () => Extension> = {
    plaintext: () => [],
    javascript: () => javascript({ jsx: true }),
    jsx: () => javascript({ jsx: true }),
    typescript: () => javascript({ typescript: true }),
    tsx: () => javascript({ typescript: true, jsx: true }),
    json: () => json(),
    html: () => html(),
    css: () => css(),
    markdown: () => markdown(),
    python: () => python(),
    xml: () => xml(),
    yaml: stream(yaml),
    shell: stream(shell),
    powershell: stream(powerShell),
    c: stream(c),
    cpp: stream(cpp),
    csharp: stream(csharp),
    java: stream(java),
    kotlin: stream(kotlin),
    scala: stream(scala),
    dart: stream(dart),
    go: stream(go),
    rust: stream(rust),
    ruby: stream(ruby),
    lua: stream(lua),
    sql: stream(standardSQL),
    toml: stream(toml),
    properties: stream(properties),
    diff: stream(diff),
    dockerfile: stream(dockerFile),
    swift: stream(swift),
    perl: stream(perl),
    r: stream(r),
}

export const languageSupport = (id: LanguageId): Extension => (SUPPORT[id] || SUPPORT.plaintext)()
