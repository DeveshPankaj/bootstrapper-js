import { Module } from "@modules/modules"
import { BehaviorSubject, Observable, Subject } from "rxjs"
import type fs from 'fs'
import { CommandRegistry } from '../platform/command-registry'
import { ProcessManager } from '../platform/process-manager'
import { ProxyFS } from '../platform/proxy-fs'
import { pathPolicy, type PathPolicy } from '../kernel/path-policy'
import { linkMatches, parseLinkPatterns, type LinkPattern } from '../kernel/link-patterns'
import type { IpcFramePolicy } from '../kernel/ipc-bus'
import type { ObjectStorageApi } from '../kernel/object-storage'
// Babel standalone (~5 MB) lives only in the remote bundle (src/remote.ts calls
// provideBabel). Every Host and Platform instance is created there, so only that
// bundle's copy of this module ever transpiles; the other bundles import this file
// for its classes and types and must not each carry their own copy of Babel.
type BabelStandalone = { transform: (code: string, opts: unknown) => { code: string; map: any } };
let babelStandalone: BabelStandalone | null = null;
export function provideBabel(babel: BabelStandalone): void { babelStandalone = babel; }

// While the bundles that load after the landing page are still loading (src/remote.ts),
// openWindow waits for them instead of failing on a command they are about to register.
let modulesPending: Promise<unknown> | null = null;
export function setModulesPending(pending: Promise<unknown> | null): void { modulesPending = pending; }
// The same for startup (systemd's units and the apps the shell loads), which also
// runs after the landing page.
let startupPending: Promise<unknown> | null = null;
export function setStartupPending(pending: Promise<unknown> | null): void { startupPending = pending; }
/** Resolves once the installed apps and the background bundles are in. */
export const whenStarted = async (): Promise<void> => { await startupPending; await modulesPending; };
const Babel = {
  transform(code: string, opts: unknown) {
    if (!babelStandalone) throw new Error('Babel is not available in this bundle (only the remote bundle transpiles)');
    return babelStandalone.transform(code, opts);
  },
};

// A named span in the page's performance timeline (DevTools › Performance, and
// testing/scripts/perf/debug-boot-timeline.mjs): where boot time goes.
const measureSpan = (name: string, start: number): void => {
    try { performance.measure(name, { start, end: performance.now() }) } catch (_) {}
}

const babelOpts = (filename: string, cwd: string) => ({
    presets: [['env', { modules: 'commonjs' }], 'react', 'typescript'],
    sourceMaps: true,
    filename,
    cwd,
})

declare global{
    interface Window {
        platform: Platform
        require: (moduleName: string) => unknown
    }
}

export type PlatformEvent = {
    type: string
    service?: {
        namespace: string
        name: string
    }
    payload: any,
    module?: Module
}


export type Command = {
  name: string;
  exec: (...args: unknown[]) => void;
  servicePlatformName: string;
  meta: Record<string, unknown>;
};

// A widget is a small piece of UI rendered onto the desktop (e.g. a clock or
// a status display), registered via `platform.host.registerWidget(...)` from
// any script - typically one of the auto-loaded files in `/etc/widgets/`, but
// the registration call itself isn't special to that location.
export type WidgetApi = {
  platform: Platform;
  onDestroy: (cb: Function) => void;
};

export type WidgetDef = {
  name: string;
  render: (container: HTMLElement, api: WidgetApi) => void | (() => void);
  servicePlatformName: string;
  meta: Record<string, unknown>;
};

export type WidgetTypeRenderer = (container: HTMLElement, config: Record<string, unknown>, api: WidgetApi) => void;

export type PersistedWidget = {
  id: string;
  typeId: string;
  config: Record<string, unknown>;
  title: string;
};

// A settings section is a dynamically-registered page in the Settings app
// (see /opt/apps/settings/main.html) - registered via
// `platform.host.registerSettingsSection(...)` (or the 'settings' service's
// `registerSection`/`unregisterSection`). Settings renders one nav item per
// section (using `name` + `icon` from `meta`) and, when selected, calls
// `render` with a container element to fill, mirroring `WidgetDef.render`.
// Names are unique: registering a name again replaces that section in place.
export type SettingsSectionApi = {
  platform: Platform;
  onDestroy: (cb: Function) => void;
};

export type SettingsSectionDef = {
  name: string;
  render: (container: HTMLElement, api: SettingsSectionApi) => void | (() => void);
  servicePlatformName: string;
  meta: Record<string, unknown>;
};

// An "activity" is a lightweight, app-owned unit of in-progress work that isn't
// itself a window/process (e.g. distributed-compute acting as a worker for
// another peer's job in the background) but that other surfaces — Task Manager,
// a CLI command — want to list and, where possible, kill generically, without
// each app having to invent its own bespoke process-listing mechanism.
// Registered via `platform.host.registerActivity(...)`, analogous to
// `registerWidget`/`registerSettingsSection`. `pid`, when given, lets a listing
// UI/CLI nest an activity under its owning window's process entry (see
// `process.list` in window-manager.ts). `onKill` is optional — omit it when the
// work genuinely cannot be interrupted (e.g. synchronous, main-thread execution
// that has already started; see distributed-compute's task-runtime.js) so
// callers can tell "not killable" apart from "kill silently did nothing".
export type ActivityDef = {
  id: string;
  pid?: number;
  kind: string;
  label: string;
  state: string;
  startedAt: number;
  meta: Record<string, unknown>;
  onKill?: () => boolean | void;
  servicePlatformName: string;
};


// ── Open policy (decisions.md D10: opening is not running; audit WIN-3, BOOT-3,
// APP-2, NET-8) ──────────────────────────────────────────────────────────────
// `.js`/`.run` files in these system folders are executables: opening one runs
// it. Anywhere else (home, /tmp, /mnt, downloads, received files) opening a
// script shows it in the editor, and running it is an explicit `Host.runFile`
// that asks for confirmation naming the file.
const SYSTEM_EXEC_DIRS: readonly string[] = ['/bin', '/usr/bin', '/opt/apps'];
// Transitional compatibility net: the shipped callers now use `host.runFile`
// (/opt/systemd/lib/shell-init.js for /home/user1/initd.run; src/core/cron.ts
// and /etc/widgets/public-ip.js for /opt/cron/*.js), but older vfs copies of
// those scripts — and a new bundle meeting a cached old meta.json during
// GitHub Pages' 10-minute cache window — still reach them through `host.exec`.
// Both are kernel-owned system paths (path-policy), not user or peer content.
// Remove in phase 4 (legacy removal, TODO.md).
const LEGACY_AUTORUN_PATHS: readonly string[] = ['/home/user1/initd.run', '/opt/cron'];
const SCRIPT_EXTS: ReadonlySet<string> = new Set(['js', 'run']);
const EDITOR_COMMAND = 'ui.notepad';
// Pages under /opt/apps are first-party and open same-origin (they get
// window.platform); any other .html opens in an opaque sandbox.
const FIRST_PARTY_PAGES_DIR = '/opt/apps';
// System default handler per extension. Apps add handlers for other extensions
// (meta.fileExtensions) and appear under "Open with", but can't take over these
// (audit KRN-10). '' is the fallback for anything without a handler.
const SYSTEM_FILE_HANDLERS: Readonly<Record<string, string>> = Object.freeze({
  '': EDITOR_COMMAND, txt: EDITOR_COMMAND, ts: EDITOR_COMMAND,
  png: 'ui.imageviewer', jpg: 'ui.imageviewer', jpeg: 'ui.imageviewer', gif: 'ui.imageviewer',
  webp: 'ui.imageviewer', bmp: 'ui.imageviewer', avif: 'ui.imageviewer',
  svg: 'ui.imageviewer', ico: 'ui.imageviewer',
  md: 'ui.markdown', csv: 'ui.csv-viewer', pdf: 'ui.pdf-viewer',
  db: 'ui.sqlite-charts', sqlite: 'ui.sqlite-charts', sqlite3: 'ui.sqlite-charts',
  mmd: 'ui.mermaid', mermaid: 'ui.mermaid',
});

// Commands that are gone, and the one that does their job now. Names in the user's own
// files (/.initd.run, /etc/taskbar.json, /etc/contextmenu.json) keep working.
const RETIRED_COMMANDS: Readonly<Record<string, string>> = Object.freeze({
  'ui.file-explorer': 'explorer', // the compiled copy of Files
});

// Files, the built-in file manager, and where the user's default one is kept (getFileManager).
const DEFAULT_FILE_MANAGER = 'explorer';
const MANAGERS_CONFIG_PATH = '/etc/managers.json';

// Parsed `meta.urlPatterns` per registration (registrations are frozen, so this never goes stale).
const linkPatternCache = new WeakMap<object, LinkPattern[]>();

/** Lower-case extension of a path's last segment, without the dot ('' for none or a dotfile). */
const fileExtOf = (path: string): string => {
  const name = path.slice(path.lastIndexOf('/') + 1);
  const dot = name.lastIndexOf('.');
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : '';
};

/** True for `.js`/`.run` files that are system executables (D10): they run on open and Run without asking. */
export const isSystemExecutablePath = (path: string): boolean => {
  try { return SYSTEM_EXEC_DIRS.some(dir => pathPolicy.isInside(dir, path)); }
  catch (_) { return false; }
};

// The kernel's cross-bundle hook (src/kernel/ipc-bus.ts) lives on the OS
// window — the one the bootstrapper booted in. Look there first: the OS may
// itself run inside a same-origin frame (allowed since KRN-11), where `top`
// is someone else's page. Fall back to `top` only when this Host was built
// for a window without the hook; a cross-origin `top` yields undefined.
const kernelHookOf = (win: Window): Window['__wosKernel'] => {
  if (win.__wosKernel) return win.__wosKernel;
  try { return (win.top as Window | null)?.__wosKernel; } catch (_) { return undefined; }
};

// The layout module (src/modules/modules.json), the only owner of the top document (D2).
const LAYOUT_MODULE = '001-core.layout';

// Platforms of scripts (execString) and first-party pages (ui.iframe) by name,
// so getModulePlatform/process.list can find them like module platforms. Every
// Host instance is created by the remote bundle, so this map is shared.
const scriptPlatforms = new Map<string, Platform>();

export type UICallbackProps = {
    pid: number
    setWindowView: (show: boolean) => void
    setTitle: (title: string) => void
    appendActionButton: (props: {icon: string, title: string, onClick: () => void}) => {remove: ()=>void}
    close: () => void
    onMessage: (cb: (message: unknown) => void) => () => void
    onDestroy: (cb: Function) => void
    toggleFullScreen: () => void
    getBoundingClientRect: () => Record<string, number>
    setBoundingClientRect: (rect: Record<string, number>) => void
    $args?: any[]
}

// Light or dark, for apps drawn on the glass material (Settings, Files). The
// user picks a mode (system / dark / light / time); src/system/appearance.ts
// resolves it and publishes the result here.
// The system file dialog (host.showFileDialog, drawn by src/core/layout/file-dialog.tsx).
export type FileDialogOptions = {
  /** 'open' a file (default), pick a 'folder', or choose where to 'save'. */
  mode?: 'open' | 'save' | 'folder';
  /** The dialog's heading, e.g. "Open a Markdown File". */
  title?: string;
  /** A line under the heading. */
  message?: string;
  /** The folder to start in (or a file in it). Default: the folder last used, else home. */
  start?: string;
  /** Files that can be picked (open) or are listed as matches (save), e.g. ['.md', '.markdown']. */
  extensions?: string[];
  /** Names the file types in the footer, e.g. "Markdown files". */
  typeLabel?: string;
  /** save: the suggested file name. */
  name?: string;
  /** The confirm button's label. Default: Open, Save or Choose. */
  confirmLabel?: string;
  /** open: pick several files; the dialog then resolves to an array. */
  multiple?: boolean;
  /** open: a selected folder can be picked too (a double-click still goes into it). With `multiple`, files and folders mix. */
  folders?: boolean;
  /** An element (or window) of the asking app: the dialog sits over its window and gives focus back to it. */
  anchor?: Element | Window | null;
};

export type Appearance = 'light' | 'dark';
export const APPEARANCE_MODES = ['system', 'dark', 'light', 'time'] as const;
export type AppearanceMode = typeof APPEARANCE_MODES[number];

// One value for every Host: each module window gets its own Host instance (all
// built by the remote bundle, src/remote.ts), so this lives at module level.
const appearanceSubject = new BehaviorSubject<Appearance>('dark');

// A tool an app offers to browser agents (host.registerAgentTool). src/system/webmcp.ts registers it
// with the browser (WebMCP) and runs it; documentation/features/webmcp.md is the reference.
export type AgentToolDef = {
  /** Lowercase words joined by `_`, e.g. 'find_apps'. Agents see it with the app's id in front. */
  name: string;
  /** A short name for people, e.g. "Find apps". */
  title: string;
  /** What it does and when to use it, for the agent. Under 500 characters. */
  description: string;
  /** JSON Schema of the input (type: 'object'). Every call is checked against it. */
  inputSchema?: Record<string, unknown>;
  /** 'read' only looks, 'open' changes what's on screen, 'change' and 'delete' may ask the user first. */
  access: 'read' | 'open' | 'change' | 'delete';
  /** Ask every time, whatever the user's setting, and never as part of "Allow changes until reload". For what a yes to changes doesn't cover, such as installing software. */
  alwaysAsk?: boolean;
  /** The result holds text from elsewhere (the web, files), which the agent shouldn't trust. */
  untrusted?: boolean;
  /**
   * What the user is asked, for 'change', 'delete' and alwaysAsk. Plain text. Default: the title.
   * It throws when the call can't work anyway, so the user isn't asked for nothing. It has 20 s, and
   * may run more than once for a call, so it may not change anything itself.
   */
  describe?: (input: any) => { title: string; detail?: string } | Promise<{ title: string; detail?: string }>;
  /** Does it. Returns something JSON can hold; an error's message goes to the agent. */
  execute: (input: any, context: { signal?: AbortSignal }) => unknown | Promise<unknown>;
};
export type AgentTool = AgentToolDef & { owner: string };
// Like the appearance: one list for every Host.
const agentToolsSubject = new BehaviorSubject<readonly AgentTool[]>([]);

export class Host {
  /** The tools apps offer to browser agents. */
  public readonly agentTools$: Observable<readonly AgentTool[]> = agentToolsSubject.asObservable();
  /** Offers a tool to browser agents (WebMCP). One per app and name: registering again replaces it. */
  public registerAgentTool(tool: AgentToolDef): { remove: () => void } {
    if (!tool || !/^[a-z][a-z0-9_]{1,29}$/.test(String(tool.name))) throw new Error('registerAgentTool: the name must be 2 to 30 lowercase letters, digits and _');
    if (typeof tool.execute !== 'function' || typeof tool.description !== 'string' || !tool.description) throw new Error(`registerAgentTool: ${tool.name} needs a description and an execute function`);
    if (!['read', 'open', 'change', 'delete'].includes(tool.access)) throw new Error(`registerAgentTool: ${tool.name} needs an access of read, open, change or delete`);
    const entry: AgentTool = Object.freeze({ ...tool, owner: this.platform.name });
    agentToolsSubject.next([...agentToolsSubject.getValue().filter((t) => t.owner !== entry.owner || t.name !== entry.name), entry]);
    return { remove: () => agentToolsSubject.next(agentToolsSubject.getValue().filter((t) => t !== entry)) };
  }

  /** The resolved light/dark appearance; emits the current value on subscribe. */
  public readonly appearance$: Observable<Appearance> = appearanceSubject.asObservable();
  public getAppearance(): Appearance { return appearanceSubject.getValue(); }
  /** Set by the appearance service (src/system/appearance.ts); other values are ignored. */
  public setAppearance(value: unknown): void {
    if ((value === 'light' || value === 'dark') && value !== appearanceSubject.getValue()) appearanceSubject.next(value);
  }
  public readonly commands$: Observable<Array<Command>>;
  public readonly widgets$: Observable<Array<WidgetDef>>;
  public readonly settingsSections$: Observable<Array<SettingsSectionDef>>;
  public readonly activities$: Observable<Array<ActivityDef>>;

  constructor(
    private window: Window,
    private readonly platform: Platform,
    private commands: BehaviorSubject<Array<Command>>,
    private widgets: BehaviorSubject<Array<WidgetDef>> = new BehaviorSubject<Array<WidgetDef>>([]),
    protected modulesMap: Map<
      string,
      {
        module: Module;
        window: Window;
        eventEmitter: Subject<PlatformEvent>;
        platform: Platform;
      }
    > = new Map(),
    private settingsSections: BehaviorSubject<Array<SettingsSectionDef>> = new BehaviorSubject<Array<SettingsSectionDef>>([]),
    private widgetTypes: Map<string, WidgetTypeRenderer> = new Map(),
    private activities: BehaviorSubject<Array<ActivityDef>> = new BehaviorSubject<Array<ActivityDef>>([])
  ) {
    this.commands$ = this.commands.asObservable();
    this.widgets$ = this.widgets.asObservable();
    this.settingsSections$ = this.settingsSections.asObservable();
    this.activities$ = this.activities.asObservable();
  }

  // Looks up a module's `Platform` instance by its (unique) module name -
  // e.g. `command.servicePlatformName` - via the shared `modulesMap`, which
  // is the same `Map` instance passed to every `Host` across bundles. Used
  // by the task manager to inspect which services a process has requested.
  public getModulePlatform(name: string): Platform | undefined {
    return this.modulesMap.get(name)?.platform ?? scriptPlatforms.get(name);
  }

  // A view of this Host for another platform: the same registries and state
  // (everything is inherited from this instance), but what it registers is
  // owned by — and its getFS() is accounted to — that platform. Scripts run by
  // execString and first-party pages framed by ui.iframe get one, so a command
  // registration records the script or page that made it (audit KRN-10).
  public forPlatform(platform: Platform): Host {
    scriptPlatforms.set(platform.name, platform);
    return Object.create(this, { platform: { value: platform } }) as Host;
  }

  // Appends to the top document's body — the layout's job alone (decisions.md
  // D2, audit WIN-5): apps render into their own window, never the top document.
  public appendDomElement(el: HTMLElement) {
    if (this.platform.name !== LAYOUT_MODULE) {
      throw new Error(`appendDomElement is reserved for the layout (called by ${this.platform.name})`);
    }
    this.window.document.body.appendChild(el);
  }

  public createCSSStyleSheet() {
    return new CSSStyleSheet();
  }

  public addCSSStyleSheet(style: CSSStyleSheet) {
    if (this.window.document.adoptedStyleSheets.find((x) => x === style))
      return;

    this.window.document.adoptedStyleSheets.push(style);
  }

  public removeCSSStyleSheet(style: CSSStyleSheet) {
    this.window.document.adoptedStyleSheets =
      this.window.document.adoptedStyleSheets.filter((x) => x !== style);
  }

  public registerCommand(
    command_name: string,
    callback: (...args: any[]) => void,
    meta: Record<string, unknown> = {}
  ): { remove: () => void } {
    // New registrations are prepended and `getCommand`/`callCommand` use `.find()`,
    // so the most-recently-registered command with a given name wins and any earlier
    // one is shadowed. A name belongs to whoever registered it (the registering
    // platform: a module, or the script/page for code run by execString/ui.iframe):
    // another owner can replace it only when that registration is marked
    // `meta.fallback === true` (audit KRN-10, decisions.md D9).
    const owner = this.platform.name;
    const active = this.commands.getValue().find((x) => x.name === command_name);
    if (active && active.servicePlatformName !== owner && (active.meta as any)?.fallback !== true) {
      console.error(`registerCommand: '${command_name}' belongs to ${active.servicePlatformName}; ${owner} can't replace it.`);
      return { remove: () => {} };
    }
    if (active) {
      console.warn(`registerCommand: '${command_name}' is already registered — the new registration will take precedence.`);
    }

    const newCommandObject = Object.freeze({
      name: command_name,
      exec: callback,
      servicePlatformName: this.platform.name,
      meta,
    });
    this.commands.next([newCommandObject, ...this.commands.getValue()]);

    // Mirror into Ring 1 CommandRegistry so system/platform code can reach commands
    // without going through the Host BehaviorSubject.
    const regHandle = CommandRegistry.getInstance().register(
      command_name, callback, meta, this.platform.name
    );

    return {
      remove: () => {
        this.commands.next(
          this.commands.getValue().filter((x) => x !== newCommandObject)
        );
        regHandle.remove();
      },
    };
  }

  // Ring 1 accessors — used by system layer (window-manager, etc.) to reach
  // platform services without going through Host's private internals.
  public getProcessManager(): ProcessManager {
    return ProcessManager.getInstance()
  }

  public getProxyFs(pid: number): ProxyFS | undefined {
    const ns = ProcessManager.getInstance().get(pid)?.namespace
    if (!ns) return undefined
    return new ProxyFS(this.getFS(), ns)
  }

  public registerWidget(
    widget_name: string,
    render: WidgetDef["render"],
    meta: Record<string, unknown> = {}
  ): { remove: () => void } {
    const newWidget = Object.freeze({
      name: widget_name,
      render,
      servicePlatformName: this.platform.name,
      meta,
    });
    this.widgets.next([...this.widgets.getValue(), newWidget]);

    return {
      remove: () => {
        this.widgets.next(
          this.widgets.getValue().filter((x) => x !== newWidget)
        );
      },
    };
  }

  public registerWidgetType(
    typeId: string,
    renderer: WidgetTypeRenderer
  ): { remove: () => void } {
    this.widgetTypes.set(typeId, renderer);
    return { remove: () => { this.widgetTypes.delete(typeId); } };
  }

  public getWidgetTypeRenderer(typeId: string): WidgetTypeRenderer | undefined {
    return this.widgetTypes.get(typeId);
  }

  public getRegisteredWidgetTypes(): string[] {
    return Array.from(this.widgetTypes.keys());
  }

  public registerSettingsSection(
    section_name: string,
    render: SettingsSectionDef["render"],
    meta: Record<string, unknown> = {}
  ): { remove: () => void } {
    const newSection = Object.freeze({
      name: section_name,
      render,
      servicePlatformName: this.platform.name,
      meta,
    });
    // One entry per name: a script that runs again (Settings loads its section
    // scripts each time it opens) replaces its section instead of adding a copy.
    const sections = this.settingsSections.getValue();
    const at = sections.findIndex((x) => x.name === section_name);
    this.settingsSections.next(at < 0
      ? [...sections, newSection]
      : sections.map((x, i) => (i === at ? newSection : x)).filter((x, i) => i <= at || x.name !== section_name));

    return {
      remove: () => {
        this.settingsSections.next(
          this.settingsSections.getValue().filter((x) => x !== newSection)
        );
      },
    };
  }

  // Registers one in-progress unit of work. Returns `update(patch)` to change
  // its `state`/`meta`/label as it progresses, and `end()` to remove it once
  // it's finished (callers that want a "just finished" state to remain briefly
  // visible to a listing UI/CLI should `update()` to a terminal state first,
  // then `end()` after their own short delay — Host doesn't impose one).
  public registerActivity(
    initial: Omit<ActivityDef, "servicePlatformName">
  ): { update: (patch: Partial<ActivityDef>) => void; end: () => void } {
    let current: ActivityDef = Object.freeze({
      ...initial,
      servicePlatformName: this.platform.name,
    });
    this.activities.next([...this.activities.getValue(), current]);

    return {
      update: (patch: Partial<ActivityDef>) => {
        const next = Object.freeze({ ...current, ...patch });
        this.activities.next(
          this.activities.getValue().map((a) => (a === current ? next : a))
        );
        current = next;
      },
      end: () => {
        this.activities.next(
          this.activities.getValue().filter((a) => a !== current)
        );
      },
    };
  }

  // Looks up a registered activity by id and calls its `onKill` hook, if any.
  // Returns false both when the activity doesn't exist and when it exists but
  // declared no `onKill` (i.e. it can't be interrupted) — callers that need to
  // tell those two cases apart should check `activities$`/getActivity by id first.
  public killActivity(id: string): boolean {
    const activity = this.activities.getValue().find((a) => a.id === id);
    if (!activity || typeof activity.onKill !== "function") return false;
    try {
      const result = activity.onKill();
      return result !== false;
    } catch (_) {
      return false;
    }
  }

  public getCommand(command_name: string) {
    const allCommands = this.commands.getValue();
    const found = allCommands.find((x) => x.name === command_name);
    if (found || !Object.prototype.hasOwnProperty.call(RETIRED_COMMANDS, command_name)) return found;
    const current = RETIRED_COMMANDS[command_name];
    return allCommands.find((x) => x.name === current);
  }

  // File managers: apps whose command meta has `fileManager: true` and that take
  // `(body, props, folder?)`. Files ('explorer') is the built-in one; another installed
  // one can be made the default in Settings › Managers (`fileManager` in /etc/managers.json).
  public getFileManagers(): Array<{ name: string; title: string; icon: string }> {
    // The active registration of each name (the newest) decides; Files comes first.
    const seen = new Set<string>();
    const results: Array<{ name: string; title: string; icon: string }> = [];
    for (const cmd of this.commands.getValue()) {
      if (seen.has(cmd.name)) continue;
      seen.add(cmd.name);
      if ((cmd.meta as any)?.fileManager !== true) continue;
      results.push({ name: cmd.name, title: (cmd.meta as any)?.title || cmd.name, icon: (cmd.meta as any)?.icon || 'folder' });
    }
    return results.sort((a, b) => Number(b.name === DEFAULT_FILE_MANAGER) - Number(a.name === DEFAULT_FILE_MANAGER) || a.title.localeCompare(b.title));
  }

  // The file manager that opens folders: the Settings › Managers choice while that app is
  // installed and still declares itself a file manager, else Files ('explorer').
  public getFileManager(): string {
    try {
      const fs = this.getFS();
      if (!fs.existsSync(MANAGERS_CONFIG_PATH)) return DEFAULT_FILE_MANAGER;
      const chosen = JSON.parse(fs.readFileSync(MANAGERS_CONFIG_PATH, 'utf-8') as string)?.fileManager;
      if (typeof chosen !== 'string' || chosen === DEFAULT_FILE_MANAGER) return DEFAULT_FILE_MANAGER;
      return (this.getCommand(chosen)?.meta as any)?.fileManager === true ? chosen : DEFAULT_FILE_MANAGER;
    } catch (_) {
      return DEFAULT_FILE_MANAGER;
    }
  }

  public getCommandsForExtension(ext: string) {
    const seen = new Set<string>();
    const results: Array<{ name: string; title: string; icon: string; wildcard: boolean }> = [];
    const dotExt = ext.startsWith('.') ? ext.toLowerCase() : `.${ext}`.toLowerCase();
    for (const cmd of this.commands.getValue()) {
      if (seen.has(cmd.name)) continue;
      const exts = (cmd.meta as any)?.fileExtensions as string[] | undefined;
      if (!exts || !Array.isArray(exts)) continue;
      seen.add(cmd.name);
      const isWild = exts.includes('*');
      const isMatch = isWild || exts.some(e => (e.startsWith('.') ? e : `.${e}`).toLowerCase() === dotExt);
      if (isMatch) {
        results.push({ name: cmd.name, title: (cmd.meta as any)?.title || cmd.name, icon: (cmd.meta as any)?.icon || 'apps', wildcard: isWild });
      }
    }
    results.sort((a, b) => (a.wildcard === b.wildcard ? a.title.localeCompare(b.title) : a.wildcard ? 1 : -1));
    return results;
  }

  // Apps that can open this web link: the active registrations whose
  // `meta.urlPatterns` match it (decisions.md D18, src/kernel/link-patterns.ts).
  // Only ever offered to the user ("Open in <app>"); the kernel opens nothing here.
  public getLinkHandlers(url: unknown): Array<{ name: string; title: string; icon: string }> {
    const seen = new Set<string>();
    const results: Array<{ name: string; title: string; icon: string }> = [];
    for (const cmd of this.commands.getValue()) {
      if (seen.has(cmd.name)) continue;
      seen.add(cmd.name); // only the active registration of a name counts
      let patterns = linkPatternCache.get(cmd);
      if (!patterns) linkPatternCache.set(cmd, patterns = parseLinkPatterns((cmd.meta as any)?.urlPatterns));
      if (!linkMatches(patterns, url)) continue;
      const meta = cmd.meta as any;
      const title = typeof meta?.title === 'string' && meta.title.trim() ? meta.title.trim().slice(0, 60) : cmd.name;
      const icon = typeof meta?.icon === 'string' && /^[a-z0-9_]{1,40}$/.test(meta.icon) ? meta.icon : 'apps';
      results.push({ name: cmd.name, title, icon });
    }
    return results.sort((a, b) => a.title.localeCompare(b.title));
  }

  public callCommand(command_name: string, ...args: any) {
    const command = this.getCommand(command_name);
    if (!command) { console.log(`Command [${command_name}] not registered!`); return; }
    return command.exec(...args);
  }

  public execCommand(command: string, platform: Platform, ...args: string[]) {
    const context = {
      window: null,
      document: null,
      global: null,
      globalThis: null,
      platform,
      service: (moduleName: string, serviceName: string) => {
        return this.getService(moduleName, serviceName);
      },
      command: (commandName: string) => {
        const allCommands = this.commands.getValue();
        const _cmd = allCommands.find((x) => x.name === commandName);
        if (!_cmd) throw `Command: [${commandName}] not found`;
        return _cmd;
      },
      $args: args
    };
    //   const factory = new Function(...Object.keys(context), 'return '+command);
    // Wrap in an async IIFE so command strings/`.run` scripts can use `await` and
    // callers (e.g. the terminal) can await completion of async commands. For
    // existing synchronous commands this has no observable effect: the body still
    // runs synchronously up to its first `await` (i.e. fully synchronously if it
    // has none), and the returned promise can simply be ignored.
    const factory = new Function(...Object.keys(context), `return (async () => {\n${command}\n})();`);
    return factory.call({}, ...Object.values(context));
  }

  public execString(source: string, filenameAlias: string = '/tmp/dynamic.js', _platform?: Platform, _platformProps?: Record<string, unknown>) {
    const runJS = (source: string) => {
      const t0 = performance.now();
      const program = Babel.transform(source, babelOpts(filenameAlias, this.platform.cwd));
      measureSpan(`wos:babel ${filenameAlias}`, t0);
      program.map.sources = ['babel://'+filenameAlias]
      const base64SourceMap = btoa(unescape(encodeURIComponent(JSON.stringify(program.map))));
      const codeWithSourceMap = `${program.code}\n//# sourceMappingURL=data:application/json;charset=utf-8;base64,${base64SourceMap}`;

        const platformEventEmitter = new Subject<PlatformEvent>();
        const lastSlash = filenameAlias.lastIndexOf('/')
        const pwd = lastSlash > -1 ? filenameAlias.slice(0, lastSlash) || "/" : "/"
        let newPlatform = _platform ? _platform : new Platform(platformEventEmitter, filenameAlias, pwd);
        if(!_platform) {
          // The script's own view of this Host: what it registers is owned by it.
          newPlatform.setHost(this.forPlatform(newPlatform));
          newPlatform.register('props', {});
          newPlatform.register('$args', []);
          newPlatform.register('React', this.platform.getService('React'));
          newPlatform.register('ReactDOM', this.platform.getService('ReactDOM'));
        }
        if (_platformProps) {
          Object.assign(newPlatform, _platformProps);
        }
        const _ctx: any = {
          exports: {}, 
          require: (req_filename: string) => newPlatform.require.bind(newPlatform)(req_filename, filenameAlias, newPlatform), 
          window: {platform: newPlatform, document: this.window.document, top: this.window.top},
          platform: newPlatform,
        }
        _ctx.module = _ctx.exports
        const t1 = performance.now()
        const factory = new Function(...Object.keys(_ctx), codeWithSourceMap)
        factory.call(this, ...Object.values(_ctx))
        measureSpan(`wos:run ${filenameAlias}`, t1)

        return _ctx.exports
    };

    return runJS(source);
  }

  // "Open" a file or folder — double-click, Open, `files <path>`. Opening views
  // (decisions.md D10): folders open in the explorer; `.js`/`.run` files run
  // only when they are system executables (/bin, /usr/bin, /opt/apps) and open
  // in the editor anywhere else; `.html` opens same-origin only under /opt/apps
  // and in the opaque `ui.sandboxed-app` anywhere else; every other file opens
  // with its system default handler. To run a script on purpose use runFile().
  public exec(callerPlatform: Platform, filepath: string, ...args: string[]) {
    const path = pathPolicy.normalizePath(filepath);
    console.log(`$${path}`);
    const stat = this.getFS().statSync(path);

    // Opens a window with values, never DSL source (audit KRN-3). Returns a
    // promise like the execCommand call this replaced, so callers that await
    // exec() or ignore its result behave as before.
    const openWith = (commandName: string) => {
      try { return Promise.resolve(this.openWindow(commandName, path, ...args)); }
      catch (err) { return Promise.reject(err); }
    };

    if (stat.isDirectory()) return openWith('explorer');
    if (!stat.isFile()) return Promise.resolve(undefined);

    const autorun = SCRIPT_EXTS.has(fileExtOf(path))
      && (isSystemExecutablePath(path) || LEGACY_AUTORUN_PATHS.some(p => pathPolicy.isInside(p, path)));
    if (autorun) return this.runFile(callerPlatform, path, args, { confirm: false });
    return openWith(this.getViewerCommand(path));
  }

  // The command that shows a file without running anything (the open policy
  // above minus system executables): the default file manager for folders, the editor for
  // scripts, the first-party Browser for .html under /opt/apps and the opaque
  // `ui.sandboxed-app` for any other .html, else the extension's default.
  public getViewerCommand(filepath: string): string {
    const path = pathPolicy.normalizePath(filepath);
    try { if (this.getFS().statSync(path).isDirectory()) return this.getFileManager(); } catch (_) { /* missing: by extension */ }
    const ext = fileExtOf(path);
    if (SCRIPT_EXTS.has(ext)) return EDITOR_COMMAND;
    if (ext === 'html') return pathPolicy.isInside(FIRST_PARTY_PAGES_DIR, path) ? 'ui.iframe' : 'ui.sandboxed-app';
    return this.getDefaultCommandForExtension(ext);
  }

  // Explicit-intent "Run" of a `.js` (execString) or `.run` (execCommand) file
  // — a Run button, the terminal, an init script. Outside the system folders
  // (/bin, /usr/bin, /opt/apps) it first asks the user, naming the file
  // (decisions.md D10); pass `{ confirm: false }` only when the caller already
  // is the user's explicit intent (e.g. a command typed in the terminal).
  // Returns what execString/execCommand return, or undefined if declined.
  public runFile(callerPlatform: Platform, filepath: string, args: string[] = [], opts: { confirm?: boolean } = {}): unknown {
    const path = pathPolicy.normalizePath(filepath);
    const ext = fileExtOf(path);
    if (!SCRIPT_EXTS.has(ext)) throw new Error(`runFile: ${path} is not a .js or .run file`);
    if (opts.confirm !== false && !this.confirmRun(path)) return undefined;

    const source = this.getFS().readFileSync(path).toString();
    if (ext === 'js') {
      const appDir = (callerPlatform as any)?._appDir;
      return this.execString(source, '/(sw)' + path, undefined, appDir ? { _appDir: appDir } : undefined);
    }
    return this.execCommand(source, callerPlatform, ...(Array.isArray(args) ? args : []));
  }

  // The confirmation runFile() asks before running a script outside the
  // system folders. True when the script may run. Also used by editors whose
  // Run button runs the unsaved buffer of a file.
  public confirmRun(filepath: string): boolean {
    let path: string;
    try { path = pathPolicy.normalizePath(filepath); } catch (_) { return false; }
    if (isSystemExecutablePath(path)) return true;
    return this.window.confirm(
      `Run "${path}"?\n\nScripts run with full access to your files and apps. Only run files you trust.`
    );
  }

  // The command that opens files with this extension by default: the system
  // default if that app is installed, otherwise the first app (in load order)
  // that declared the extension, otherwise the editor. Never decided by title,
  // so an app can't take over an extension by naming itself "AAA" (KRN-10).
  private getDefaultCommandForExtension(ext: string): string {
    const systemDefault = SYSTEM_FILE_HANDLERS[ext];
    if (systemDefault && this.getCommand(systemDefault)) return systemDefault;
    const dotExt = `.${ext}`;
    const oldestFirst = [...this.commands.getValue()].reverse();
    const claimant = ext && oldestFirst.find(cmd => {
      const exts = (cmd.meta as any)?.fileExtensions;
      return Array.isArray(exts) && exts.some((e: unknown) =>
        typeof e === 'string' && (e.startsWith('.') ? e : `.${e}`).toLowerCase() === dotExt);
    });
    return claimant ? claimant.name : (SYSTEM_FILE_HANDLERS[''] as string);
  }

  // Structured replacement for the DSL string
  // `service('001-core.layout','open-window')(command(name), ...args)`.
  // Arguments travel as values, never as source code (audit KRN-2/KRN-3,
  // decisions.md D9) — use this wherever a file path, URL or other data is
  // passed to a window.
  // An app that keeps one window for its documents (meta.reuseWindow, e.g. Notepad) may
  // take the request into a window it already has; openNewWindow always opens another.
  public openWindow(commandName: string, ...args: unknown[]): unknown {
    return this.openVia('open-window', commandName, args);
  }

  public openNewWindow(commandName: string, ...args: unknown[]): unknown {
    return this.openVia('open-new-window', commandName, args);
  }

  private openVia(service: 'open-window' | 'open-new-window', commandName: string, args: unknown[]): unknown {
    const command = this.getCommand(commandName);
    if (!command) {
      // Bundles that aren't needed for the landing page load in the background
      // (src/remote.ts), and so do the installed apps; one of them may be about
      // to register this command.
      const pending = modulesPending ?? startupPending;
      if (pending) return pending.then(() => this.openVia(service, commandName, args));
      throw new Error(`Command: [${commandName}] not found`);
    }
    const open = this.getService('001-core.layout', service) as
      | ((command: Command, ...args: unknown[]) => unknown)
      | undefined;
    if (typeof open !== 'function') throw new Error(`${service} service is not available yet`);
    return open(command, ...args);
  }

  // Installs the kernel's window hardening (cross-origin `window.open` gets
  // `noopener,noreferrer`, audit KRN-11/APP-9) on a same-origin window this
  // module created, e.g. a window or module iframe. No-op until the kernel
  // hook provides it.
  public hardenWindow(win: Window | null | undefined): void {
    const kernel = kernelHookOf(this.window);
    try { kernel?.hardenWindow?.(win); } catch (_) { /* cross-origin or closed frame */ }
  }

  // Background work after the landing page (src/kernel/background.ts): shown by the
  // small spinner in the bottom-right corner while it runs. Errors are logged.
  public trackBackgroundTask<T>(work: Promise<T> | (() => Promise<T>), label?: string): Promise<T | undefined> {
    const kernel = kernelHookOf(this.window);
    if (kernel?.trackBackground) return kernel.trackBackground(work, label);
    return Promise.resolve(typeof work === 'function' ? work() : work).catch(() => undefined);
  }

  // The server's sha256 (from meta.json) for a vfs path, if listed. Trusted code uses
  // it to run a vfs copy only when it is byte-identical to the deployed file.
  public metaSha256(path: string): string | undefined {
    return kernelHookOf(this.window)?.metaSha256?.(path);
  }

  // Resolves once the landing page is on screen and the browser is idle.
  public whenLandingReady(): Promise<void> {
    return kernelHookOf(this.window)?.whenLandingReady?.() ?? Promise.resolve();
  }

  // The system file dialog (src/core/layout/file-dialog.tsx): open a file, pick a folder or
  // choose where to save. Resolves to the chosen path (an array with `multiple`), or null when
  // the user cancels. It only returns paths: reading or writing them is the caller's job.
  public showFileDialog(options: FileDialogOptions = {}): Promise<string | string[] | null> {
    const show = this.getService('001-core.layout', 'file-dialog') as
      | ((options: FileDialogOptions) => Promise<string | string[] | null>)
      | undefined;
    if (typeof show !== 'function') return Promise.reject(new Error('The file dialog is not available yet'));
    return show(options);
  }

  public getService(moduleName: string, serviceName: string): unknown {
    if(!moduleName) return;

    const mod = this.modulesMap.get(moduleName)!;
    if (!mod) return;

    const srv = mod.platform.getServiceSync(serviceName)!;
    if (!srv) console.warn(`Service: [${moduleName}/${serviceName}] not found`);

    return srv;
  }

  private fileTypeIcons: Record<string, string> = {};

  public registerFileTypeIcon(ext: string, iconUrl: string): void {
    this.fileTypeIcons[ext] = iconUrl;
  }

  public getFileTypeIcons(): Record<string, string> {
    return { ...this.fileTypeIcons };
  }

  public getFS() {
    this.platform.requestedServices.add('fs')
    // @ts-ignore
    return this.window.fs as typeof fs;
  }

  // The S3-like Object Storage beside the vfs (src/kernel/object-storage.ts): buckets of objects
  // kept on disk (OPFS), for files too big for the in-memory vfs. Every bucket is also mounted at
  // /mnt/objects/<bucket> (object-mount.ts), so getFS() reads and writes its objects as files.
  // Undefined only in a window without the kernel. Reference: documentation/features/object-storage.md.
  public getObjectStorage(): ObjectStorageApi | undefined {
    this.platform.requestedServices.add('objects')
    return kernelHookOf(this.window)?.objectStorage;
  }

  // Path normalisation / containment helpers (src/kernel/path-policy.ts,
  // decisions.md D6). vfs code must use these instead of hand-rolled joins —
  // this copy is compiled into the bundle, so a vfs write can't weaken it.
  public get pathPolicy(): PathPolicy {
    return pathPolicy;
  }

  // Registers a frame this module created (dock, wallpaper, sandboxed app)
  // with the kernel IPC bus, so it may use the events/paths in `policy` and
  // nothing else (audit KRN-1). Returns an unregister function. The registry
  // lives in the bootstrapper bundle and is reached through the frozen
  // `__wosKernel` hook it installs on the top window (src/kernel/ipc-bus.ts).
  public registerIpcFrame(win: Window | null | undefined, policy: IpcFramePolicy): () => void {
    const kernel = kernelHookOf(this.window);
    if (!kernel) {
      console.warn('[ipc] kernel hook missing — frame not registered:', policy?.id);
      return () => {};
    }
    return kernel.registerIpcFrame(win, policy);
  }

  public getServiceWorker() {
    return navigator.serviceWorker.controller;
  }

  public getModulesDetails() {
    const mp: Record<string, Array<string>> = {};
    this.modulesMap.forEach(
      (item) => (mp[item.platform.name] = item.platform.getServiceList())
    );
    return mp;
  }
}


export class Platform {
    private _services = new Map<string, unknown>()

    // Services this platform instance has requested via `getService`, used
    // by the task manager to show "which services are requested by the
    // process" (looked up cross-bundle via `Host.getModulePlatform`).
    public readonly requestedServices = new Set<string>()

    public readonly events$: Observable<PlatformEvent>
    public host!: Host
    public window: Window = window
    public userPref!: UserPreference
    constructor(private readonly _events: Subject<PlatformEvent>, public readonly name: string, public readonly cwd='/') {
        this.events$ = _events.asObservable()
    }

    public setHost(host: Host) {
        this.host = host
        this.userPref = new UserPreference('/user-preferences.json', this);
    }

    static getInstance() {
        return window.platform
    }

    public register(serviceName: string, service: unknown) {
        this._services.set(serviceName, service)
    }

    public getServiceList() {
        return Array.from(this._services.keys());
    }

    public getServiceSync<T>(serviceName: string) {
      return this._services.get(serviceName) as T;
    }
    public getService<T>(serviceName: string) {
        console.log(`Resolving service [${serviceName}]`)
        this.requestedServices.add(serviceName)
        // this.host.getService(serviceName)
        if(this._services.has(serviceName)) return this._services.get(serviceName) as T;

        // FIXME: BUG - service should not update other service function diractly, use shared point of memory for communication
        const oldCallerPlatform = (this.host.getService as any).callerPlatform;
        (this.host.getService as any).callerPlatform = this;
        const result = this.host.getService('root', serviceName);
        (this.host.getService as any).callerPlatform = oldCallerPlatform;
        return result
    }

    public require(filepath: string, by?: string, _platform?:Platform) {
      if(filepath.startsWith('./')) {
        // TODO: prefix current program working directory

        let pwd = _platform ? _platform.cwd : this.cwd
        if(by) {
          pwd = by.slice(0, by.lastIndexOf('/') > -1 ? by.lastIndexOf('/'): undefined) || pwd
        }
        //FIXME: fallback to root (/) is not a good idea
        filepath = (pwd || '/') + filepath.slice(1)
      }

      if(filepath.startsWith('/(sw)/')){
        filepath = filepath.slice('/(sw)'.length)
      }

      const fs = this.host.getFS()
      
      try {

        if(filepath.startsWith('https://')) {
          return fetch(filepath).then(res => res.text()).then(code => Babel.transform(code,  { presets: [['env', { modules: false }], 'typescript', "react"],  sourceMaps: true, filename: 'dynamic.js' }).code)
            .then(
              code => {
                const _ctx: any = {
                  exports: {}, 
                  require: (req_filename: string) => this.require.bind(this)(req_filename, filepath, _platform), 
                  platform: _platform,
                  // React: this.getService('React'),
                }
                _ctx.module = _ctx.exports
                const factory = new Function(...Object.keys(_ctx), code)
                factory.call(this, ...Object.values(_ctx))
                return _ctx.exports
              }
            )
        }

        if(!fs.existsSync(filepath)) return this.getService(filepath);

        let code = fs.readFileSync(filepath).toString()

        if(filepath.endsWith('.js') || filepath.endsWith('.ts') || filepath.endsWith('.tsx')) {
          const program = Babel.transform(code, babelOpts(filepath, this.cwd));
          const base64SourceMap = btoa(unescape(encodeURIComponent(JSON.stringify(program.map))));
          program.map.sources = ['babel://'+filepath]
          const codeWithSourceMap = `${program.code}\n//# sourceMappingURL=data:application/json;charset=utf-8;base64,${base64SourceMap}`;

          code = codeWithSourceMap
        }
        const _ctx: any = {
          exports: {}, 
          require: (req_filename: string) => this.require.bind(this)(req_filename, filepath, _platform), 
          // React: this.getService('React')
        }
        const factory = new Function(...Object.keys(_ctx), code)
        factory.call(this, ...Object.values(_ctx))
        return _ctx.exports
      } catch (error) {
        console.error(error)
        return undefined
      }
      
    }

}

type UserPreferences = {
  wallpaper?: string;
  wallpapers?: Array<string>;
  [key: string]: any; // Allows for additional preference properties
};

class UserPreference {
  private preferences: UserPreferences = {};
  private filePath: string;

  constructor(filePath: string, private platform: Platform) {
    this.filePath = filePath;
    this.loadPreferences();
  }

  // Load preferences from JSON file
  private loadPreferences(): void {
    const fs = this.platform.host.getFS();
    try {
      const data = fs.readFileSync(this.filePath, 'utf-8');
      this.preferences = JSON.parse(data);
    } catch (err: any) {
      if (err.code === 'ENOENT') {
        console.log('Preferences file not found, creating a new one.');
        this.savePreferences();
      } else {
        console.error('Error loading preferences:', err);
      }
    }
  }

  // Save preferences to JSON file
  private savePreferences(): void {
    const fs = this.platform.host.getFS();
    try {
      const data = JSON.stringify(this.preferences, null, 2);
      fs.writeFileSync(this.filePath, data);
    } catch (err) {
      console.error('Error saving preferences:', err);
    }
  }

  // Get the current wallpaper setting
  public getWallpaper(): string | undefined {
    return this.preferences.wallpaper;
  }

  // Set a new wallpaper and save the preferences
  public setWallpaper(wallpaper: string): void {
    this.loadPreferences();
    this.preferences.wallpaper = wallpaper;
    this.savePreferences();
  }

  public addWallpaper(wallpaper: string): void {
    this.loadPreferences();
    this.preferences.wallpapers?.push(wallpaper);
    this.savePreferences();
  }

  // Get the directory the Wallpaper settings page additionally lists images from
  public getWallpapersDir(): string | undefined {
    return this.preferences.wallpapers_dir;
  }

  public setWallpapersDir(dir: string): void {
    this.loadPreferences();
    this.preferences.wallpapers_dir = dir;
    this.savePreferences();
  }

  // Removes a wallpaper from the saved list. If it was the active wallpaper, falls
  // back to default_wallpaper (or the first remaining wallpaper).
  public removeWallpaper(wallpaper: string): string | undefined {
    this.loadPreferences();
    this.preferences.wallpapers = this.preferences.wallpapers?.filter(w => w !== wallpaper);

    if (this.preferences.wallpaper === wallpaper) {
      this.preferences.wallpaper = this.preferences.default_wallpaper ?? this.preferences.wallpapers?.[0];
    }

    this.savePreferences();
    return this.preferences.wallpaper;
  }

  // Require method for specific preference key
  public require(key: string): any {
    if (!this.preferences[key]) {
      throw new Error(`Preference for ${key} is required but not found.`);
    }
    return this.preferences[key];
  }
}