// What the side bar views and the palette get from the workbench (app.tsx).
import type { Appearance } from '@shared/index'
import type { Listed } from './vfs'

export type TabInfo = {
    id: string
    path: string | null
    name: string
    desc: string
    preview: boolean
    dirty: boolean
    deleted: boolean
}

export type OpenOptions = { preview?: boolean; at?: { line: number; col?: number; len?: number }; focus?: boolean }
export type Creating = { parent: string; kind: 'file' | 'folder' } | null

export type Bench = {
    fs: any
    mode: Appearance
    mod: string
    ws: string | null
    tabs: TabInfo[]
    active: string | null
    activePath: string | null
    recentFolders: string[]
    // tree
    treeVersion: number
    listDir: (dir: string) => Listed[]
    expanded: Set<string>
    toggleDir: (dir: string, open?: boolean) => void
    selected: string | null
    setSelected: (p: string | null) => void
    creating: Creating
    setCreating: (c: Creating) => void
    renaming: string | null
    setRenaming: (p: string | null) => void
    reveal: { path: string; n: number } | null
    sections: { editors: boolean; folder: boolean }
    setSections: (s: { editors: boolean; folder: boolean }) => void
    // actions
    openFile: (path: string, o?: OpenOptions) => void
    activate: (id: string) => void
    closeTab: (id: string) => void
    closeAll: () => void
    saveAll: () => void
    newUntitled: () => void
    openFolderDialog: () => void
    openFolder: (path: string | null) => void
    createEntry: (parent: string, kind: 'file' | 'folder', name: string) => string | null
    renameEntry: (path: string, name: string) => string | null
    deleteEntry: (path: string) => void
    moveEntry: (src: string, destDir: string) => void
    refreshTree: () => void
    collapseAll: () => void
    fileMenu: (e: { clientX: number; clientY: number }, path: string, dir: boolean) => void
    tabMenu: (e: { clientX: number; clientY: number }, id: string) => void
    folderMenu: (e: { clientX: number; clientY: number }) => void
    sideMenu: (e: { clientX: number; clientY: number }) => void
    focusEditor: () => void
    bufferText: (path: string) => string | null
}
