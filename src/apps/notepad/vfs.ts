// vfs reads for Notepad: one folder's entries, and a bounded walk of a workspace (Go to
// File, Find in Files). Remote mounts (/mnt) are only walked from inside them: listing a
// lazy SSH or WebRTC mount downloads it.
import { compareEntries, isInside, joinPath } from './model'

export type Listed = { name: string; path: string; dir: boolean }

export const listFolder = (fs: any, dir: string): Listed[] | null => {
    let names: string[]
    try { names = fs.readdirSync(dir) } catch (_) { return null }
    return names.map((name) => {
        const path = joinPath(dir, name)
        let isDir = false
        try { isDir = fs.statSync(path).isDirectory() } catch (_) { /* gone meanwhile */ }
        return { name, path, dir: isDir }
    }).sort(compareEntries)
}

const SKIP_DIRS = new Set(['node_modules', '.git', '.cache'])

/** Files under `root` (depth-first, folders in name order), at most `limit`. */
export const walkFiles = (fs: any, root: string, limit = 5000, maxDepth = 16): { files: string[]; truncated: boolean } => {
    const files: string[] = []
    const remoteOk = isInside('/mnt', root)
    const visit = (dir: string, depth: number): boolean => {
        const entries = listFolder(fs, dir)
        if (!entries) return true
        for (const e of entries) {
            if (files.length >= limit) return false
            if (e.dir) {
                if (SKIP_DIRS.has(e.name) || depth >= maxDepth) continue
                if (!remoteOk && (e.path === '/mnt' || e.path === '/proc')) continue
                if (!visit(e.path, depth + 1)) return false
            } else files.push(e.path)
        }
        return true
    }
    const complete = visit(root, 0)
    return { files, truncated: !complete }
}

export const statOf = (fs: any, path: string): { dir: boolean; size: number; mtime: number } | null => {
    try {
        const st = fs.statSync(path)
        const mtime = typeof st.mtimeMs === 'number' ? st.mtimeMs : st.mtime ? +new Date(st.mtime) : 0
        return { dir: st.isDirectory(), size: Number(st.size) || 0, mtime }
    } catch (_) { return null }
}

export const mkdirp = (fs: any, dir: string) => {
    let cur = ''
    for (const part of dir.split('/').filter(Boolean)) {
        cur += `/${part}`
        if (!fs.existsSync(cur)) fs.mkdirSync(cur)
    }
}
