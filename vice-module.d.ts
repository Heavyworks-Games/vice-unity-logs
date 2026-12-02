/**
 * Vice module SDK typings.
 *
 * Copy this file next to your module (Vice's "Create module" does it for you) and reference it:
 *   // @ts-check
 *   /// <reference path="./vice-module.d.ts" />
 *
 * Covers:
 *  - `require('vice')`      — the Vice module API (backend)
 *  - `require('electron')`  — the Electron compatibility subset available to backends
 *  - `window.vice`          — the bridge Vice injects into every module tab (UI)
 *
 * Docs: https://github.com/Heavyworks-Games/vice/blob/main/docs/modules.md
 */

declare namespace ViceModule {
  type Permission = 'terminal' | 'notifications' | 'network' | 'filesystem' | 'shell';
  type TerminalTool = 'claude' | 'codex' | 'agy' | 'shell';

  /** vice-module.json */
  interface Manifest {
    /** Unique id: ^[a-z0-9][a-z0-9.-]{1,63}$ (e.g. "steampipe" or "dev.ali.steampipe"). */
    id: string;
    name: string;
    version: string;
    description?: string;
    author?: string;
    /** Relative path to a png/svg/ico icon. */
    icon?: string;
    repository?: string;
    engines?: { vice?: string };
    /** Relative path of the Node.js backend (.js / .cjs / .mjs), run in its own process. */
    backend?: string;
    ui?: {
      /** Relative path of the tab's HTML page. */
      entry: string;
      /** Optional Electron-style preload (contextBridge + ipcRenderer). */
      preload?: string;
      title?: string;
      multiInstance?: boolean;
    };
    permissions?: Permission[];
    /**
     * Optional (soft) dependencies: other modules this one can work with, e.g. ["agent-tools"].
     * Offered as opt-in add-ons (unchecked) when the user installs this module, and shown as
     * "Works with". Use vice.modules.isAvailable() at runtime — a module must keep working (with
     * those features off) when they are not installed.
     */
    uses?: string[];
    /**
     * Hard dependencies: module id -> version range, e.g. { "steam-core": "^1.2.0" } (max 16).
     * Ranges: "*", "1.2.3" (exact), ">=1.2.3", "^1.2.3" (same major; 0.x: same minor), "~1.2.3"
     * (same minor). Vice installs them (from the module list, by manifest id) together with this
     * module, starts their backends first, and won't enable this module while one is missing or
     * turned off. Disabling / uninstalling a required module asks to do the same to this one.
     */
    requires?: Record<string, string>;
    /**
     * Start the backend with Vice (and when the module is enabled / installed) even when no tab
     * is open — for hubs / services other modules call. Costs memory: use only when needed.
     * Needs "backend". (Backend-only modules always start with Vice.)
     */
    backgroundStart?: boolean;
    /**
     * Optional button in Vice's title bar (left of Vice's own icons) that opens/focuses the
     * module's tab. Needs "ui". `icon` (relative png/svg/ico, ~16-20px) defaults to `icon`;
     * `title` is the tooltip. Users can hide it (right-click, or Module Library).
     */
    titlebar?: { icon?: string; title?: string };
  }

  interface Theme {
    id: string;
    name: string;
    isLight: boolean;
    dark: boolean;
    colors: {
      bg: string;
      panel: string;
      elevated: string;
      hover: string;
      text: string;
      textSecondary: string;
      textMuted: string;
      border: string;
      borderStrong: string;
      accent: string;
      accentSoft: string;
      danger: string;
      success: string;
    };
  }

  /** `require('vice')` inside a module backend. */
  type ActivityStatus = 'running' | 'waiting' | 'done' | 'error' | 'stopped' | 'idle';

  interface ActivityItem {
    id: string;
    /** e.g. a tool name */
    label: string;
    /** short one-line detail (args summary, result summary, error) */
    detail?: string;
    status: 'running' | 'done' | 'error' | 'waiting' | 'stopped';
    /** set when finished */
    durationMs?: number;
    /** epoch ms; Vice shows a live timer while running */
    startedAt?: number;
  }

  interface ActivityCard {
    /** stable id chosen by the module (unique per module) */
    id: string;
    /** VICE_SESSION_ID of the terminal session this card belongs to (anchors it to that pane) */
    sessionId?: string;
    /** header title, e.g. "SteamPipe Uploader" */
    title: string;
    /** small text after the title, e.g. "Claude Code · Food Cart" */
    subtitle?: string;
    /** header icon: another module's id (Vice uses its icon) or a data: URL */
    iconModuleId?: string;
    iconDataUrl?: string;
    status: ActivityStatus;
    /** newest last; Vice shows the last ~8 and a "+N earlier" line */
    items?: ActivityItem[];
    /** inline question (answer comes back as 'activity-action' with questionId + answer) */
    question?: { id: string; text: string; options?: string[]; allowText?: boolean; placeholder?: string };
    /** buttons in the card footer (max 4) */
    actions?: Array<{ id: string; label: string; kind?: 'primary' | 'danger' | 'default' }>;
    /** collapse to a small pill automatically this many ms after status becomes done/error/stopped */
    autoCollapseMs?: number;
  }

  interface BackendApi {
    readonly moduleId: string;
    /** Module folder (where vice-module.json lives). */
    readonly moduleDir: string;
    /** Private, persistent data folder (also app.getPath('userData')). Removed on uninstall. */
    readonly dataDir: string;
    readonly viceVersion: string;
    ui: {
      /** Send an event to every open tab of this module (ipcRenderer.on / window.vice.on). */
      send(channel: string, ...args: unknown[]): void;
      /** Open (or focus) this module's tab. */
      open(): Promise<void>;
      /** true while at least one tab of this module is open. */
      isOpen(): boolean;
    };
    /** Desktop notification. Needs the "notifications" permission. */
    notify(title: string, body?: string, options?: {
      /** Also send it to the user's configured webhook (Discord/Slack/Telegram → phone). */
      webhook?: boolean;
    }): Promise<void>;
    /** Small JSON key/value store in dataDir/vice-storage.json (synchronous). */
    storage: {
      get<T = unknown>(key: string, fallback?: T): T;
      set(key: string, value: unknown): void;
      delete(key: string): void;
      all(): Record<string, unknown>;
    };
    terminal: {
      /** Open a Vice terminal tab running `tool` in `cwd`. Needs the "terminal" permission. */
      open(options: { tool: TerminalTool; cwd: string }): Promise<void>;
      /**
       * Open a Vice shell tab and run a program in it (typed into the shell once it is ready, so
       * the user can interact with it — e.g. a login prompt). `command` is an absolute path or a
       * bare program name; `cwd` defaults to the program's folder. Needs the "terminal" permission.
       */
      run(options: { command: string; args?: string[]; cwd?: string; title?: string }): Promise<void>;
    };
    theme: {
      get(): Theme;
    };

    // ---------------------------------------------------------------- module <-> module
    /** Functions this module offers to other modules (called with vice.modules.call). */
    exports: {
      /** `ctx.from` is the calling module's id (authorize with it if needed). */
      handle(name: string, fn: (ctx: { from: string }, ...args: any[]) => unknown | Promise<unknown>): void;
      remove(name: string): void;
    };
    modules: {
      /** Installed AND enabled (synchronous; kept up to date by Vice). */
      isAvailable(id: string): boolean;
      /** `iconDataUrl`: the module icon as a data: URL (<= 64 KB) — usable in your tab's <img>. */
      list(): Array<{
        id: string;
        name: string;
        version: string;
        enabled: boolean;
        uses?: string[];
        /**
         * Ids of its hard dependencies ("requires"); always present (`[]` when none) on Vice versions
         * that support `requires`. Provider modules can restrict exports to dependents: check that the
         * caller's entry has your id in `requires`.
         */
        requires: string[];
        iconDataUrl?: string;
      }>;
      /**
       * Call an exported function of another module. Vice starts its backend if needed.
       * Rejects with an Error whose `code` is 'MODULE_UNAVAILABLE' (not installed / disabled),
       * 'NO_EXPORT' (no such function) or 'TIMEOUT' (default 60 s, `timeoutMs` up to 30 min).
       */
      call<T = unknown>(id: string, name: string, args?: unknown[], options?: { timeoutMs?: number }): Promise<T>;
      /**
       * Open / focus another module's tab. Rejects with `code` 'MODULE_UNAVAILABLE'
       * (not installed / disabled) or 'NO_UI' (the module has no tab).
       */
      open(id: string): Promise<void>;
      on(event: 'change', cb: () => void): () => void;
    };

    // ---------------------------------------------------------------- Vice terminal sessions
    /**
     * Every terminal Vice starts gets the env var VICE_SESSION_ID=<session id>, so programs running
     * in it (e.g. an MCP server launched by Claude Code) can tell which Vice tab they belong to.
     */
    sessions: {
      /** Read-only metadata of a live session; null for unknown ids. */
      get(id: string): Promise<{ id: string; title: string; tool: string; cwd: string; status: string } | null>;
      /** Bring that session's tab to the front (rejects for unknown ids). */
      focus(id: string): Promise<void>;
    };

    // ---------------------------------------------------------------- Vice UI
    // ---------------------------------------------------------------- activity cards
    /**
     * Compact, non-modal "activity" cards that Vice renders itself (theme-native, no webview),
     * anchored to the bottom-right corner of the pane that shows a given terminal session
     * (`sessionId` = a VICE_SESSION_ID), or to the window corner when the session isn't visible /
     * unknown. They never take focus or switch tabs. Typical use: show what an AI agent is doing
     * with a module's tools, ask the user a question inline, offer Stop.
     */
    activity: {
      /** Create or replace a card (same `id` = update in place). Returns the card id. */
      show(card: ActivityCard): Promise<string>;
      /** Shallow-merge fields into an existing card (items/actions/question replace as a whole;
       *  `null` clears an optional field). Ignored when the card no longer exists (e.g. the user
       *  closed it: you then get 'activity-action' with actionId 'vice:dismiss'). */
      update(id: string, patch: Partial<Omit<ActivityCard, 'id'>>): Promise<void>;
      /** Remove a card. */
      close(id: string): Promise<void>;
    };
    workspace: {
      /** Open a file in a Vice preview tab (image/video/pdf/markdown/code; `line` highlights). */
      openPreview(path: string, line?: number): Promise<void>;
      /** Open Vice's git diff/review tab for a repository folder (or any folder inside one).
       *  Rejects with "Not a git repository: <folder>" otherwise. */
      openDiff(folder: string): Promise<void>;
    };

    // ---------------------------------------------------------------- agent CLIs
    agents: {
      /**
       * Claude Code config folders Vice manages: the default (~ / CLAUDE_CONFIG_DIR unset) is
       * returned as '' and every extra Claude account profile as its absolute config dir.
       * Needs the "filesystem" permission.
       */
      claudeConfigDirs(): Promise<string[]>;
      /** Absolute path of the Vice executable (run it with ELECTRON_RUN_AS_NODE=1 for plain Node). */
      readonly viceExecutable: string;
    };

    on(event: 'theme', cb: (theme: Theme) => void): () => void;
    on(event: 'ui-open' | 'ui-close', cb: (info: { guestId: number }) => void): () => void;
    /** Fired before Vice removes the module (uninstall): undo anything written outside dataDir.
     *  Vice waits up to 5 s for the returned promise. */
    on(event: 'uninstall', cb: () => void | Promise<void>): () => void;
    /** A button on one of this module's activity cards was clicked, or its question answered
     *  (the question is then removed from the card). `actionId: 'vice:dismiss'` = the user closed
     *  the card with its × button (the card is gone). */
    on(
      event: 'activity-action',
      cb: (e: { cardId: string; actionId?: string; questionId?: string; answer?: string }) => void
    ): () => void;
    /** Fired when the set of installed/enabled modules changes. */
    on(event: 'modules-change', cb: () => void): () => void;
    off(event: string, cb: (...args: any[]) => void): void;
    log(...args: unknown[]): void;
  }

  // -------------------------------------------------------------------------
  // Electron compatibility subset (backend). Everything not listed either is a harmless
  // no-op (cosmetic BrowserWindow/Tray methods) or throws "not available in Vice modules".
  // -------------------------------------------------------------------------

  interface IpcMainEvent {
    sender: WebContents;
    senderFrame: { url: string; send(channel: string, ...args: unknown[]): void };
    frameId: number;
    processId: number;
    returnValue: unknown;
    /** Send `channel` back to the tab that sent this message. */
    reply(channel: string, ...args: unknown[]): void;
  }
  type IpcMainInvokeEvent = Omit<IpcMainEvent, 'reply' | 'returnValue'>;

  interface IpcMain {
    handle(channel: string, handler: (event: IpcMainInvokeEvent, ...args: any[]) => unknown): void;
    handleOnce(channel: string, handler: (event: IpcMainInvokeEvent, ...args: any[]) => unknown): void;
    removeHandler(channel: string): void;
    on(channel: string, listener: (event: IpcMainEvent, ...args: any[]) => void): this;
    once(channel: string, listener: (event: IpcMainEvent, ...args: any[]) => void): this;
    removeListener(channel: string, listener: (...args: any[]) => void): this;
    off(channel: string, listener: (...args: any[]) => void): this;
    removeAllListeners(channel?: string): this;
  }

  interface WebContents {
    readonly id: number;
    /** Deliver an event to the module tab(s) (ipcRenderer.on in the preload). */
    send(channel: string, ...args: unknown[]): void;
    isDestroyed(): boolean;
    isLoading(): boolean;
    getURL(): string;
    reload(): void;
    on(event: 'did-finish-load' | 'dom-ready' | 'destroyed' | string, listener: (...args: any[]) => void): this;
    once(event: string, listener: (...args: any[]) => void): this;
    [cosmetic: string]: any;
  }

  interface BrowserWindow {
    readonly id: number;
    readonly webContents: WebContents;
    /** No-op: the UI comes from vice-module.json "ui". */
    loadFile(file: string): Promise<void>;
    loadURL(url: string): Promise<void>;
    /** Open / focus the module tab. */
    show(): void;
    focus(): void;
    restore(): void;
    /** Asks Vice to close the module tab (if the Vice UI supports it). Emits 'close' (preventable) and 'closed'. */
    close(): void;
    destroy(): void;
    hide(): void;
    isVisible(): boolean;
    isFocused(): boolean;
    isDestroyed(): boolean;
    isMinimized(): boolean;
    isMaximized(): boolean;
    getBounds(): { x: number; y: number; width: number; height: number };
    /** 'ready-to-show' fires when the module tab has loaded. */
    on(event: 'ready-to-show' | 'close' | 'closed' | string, listener: (...args: any[]) => void): this;
    once(event: string, listener: (...args: any[]) => void): this;
    /** Any other BrowserWindow method is accepted and ignored. */
    [cosmetic: string]: any;
  }

  interface App {
    /** Assignable flag used by tray apps. */
    isQuitting: boolean;
    readonly isPackaged: true;
    getName(): string;
    getVersion(): string;
    /** Module folder. */
    getAppPath(): string;
    /** userData/appData/sessionData -> module data dir; temp/cache/logs -> subfolders of it; home/desktop/documents/downloads/... -> real folders. */
    getPath(name: string): string;
    getLocale(): string;
    whenReady(): Promise<void>;
    isReady(): boolean;
    requestSingleInstanceLock(): boolean;
    /** Emits before-quit / will-quit / quit, then stops the module backend. */
    quit(): void;
    exit(code?: number): void;
    /** Restart the module backend. */
    relaunch(): void;
    on(event: 'ready' | 'before-quit' | 'will-quit' | 'quit' | 'window-all-closed' | 'second-instance' | string, listener: (...args: any[]) => void): this;
    once(event: string, listener: (...args: any[]) => void): this;
    [noop: string]: any;
  }

  interface ElectronCompat {
    app: App;
    ipcMain: IpcMain;
    BrowserWindow: {
      new (options?: Record<string, unknown>): BrowserWindow;
      getAllWindows(): BrowserWindow[];
      getFocusedWindow(): BrowserWindow | null;
      fromWebContents(wc: unknown): BrowserWindow | null;
    };
    dialog: {
      showOpenDialog(options: Record<string, unknown>): Promise<{ canceled: boolean; filePaths: string[] }>;
      showOpenDialog(win: BrowserWindow | undefined, options: Record<string, unknown>): Promise<{ canceled: boolean; filePaths: string[] }>;
      showSaveDialog(options: Record<string, unknown>): Promise<{ canceled: boolean; filePath?: string }>;
      showSaveDialog(win: BrowserWindow | undefined, options: Record<string, unknown>): Promise<{ canceled: boolean; filePath?: string }>;
      showMessageBox(options: Record<string, unknown>): Promise<{ response: number; checkboxChecked: boolean }>;
      showMessageBox(win: BrowserWindow | undefined, options: Record<string, unknown>): Promise<{ response: number; checkboxChecked: boolean }>;
      showErrorBox(title: string, content: string): void;
    };
    shell: {
      /** http(s) and mailto: only. */
      openExternal(url: string): Promise<void>;
      /** Any existing local path; running a program/script asks the user first. Resolves '' or an error string. */
      openPath(path: string): Promise<string>;
      showItemInFolder(path: string): void;
      beep(): void;
    };
    Notification: {
      new (options: { title?: string; body?: string; silent?: boolean; icon?: unknown }): {
        show(): void;
        close(): void;
        on(event: 'click' | 'show' | 'failed', listener: (...args: any[]) => void): any;
      };
      isSupported(): boolean;
    };
    nativeTheme: { readonly shouldUseDarkColors: boolean; themeSource: string; on(event: 'updated', cb: () => void): any };
    clipboard: { readText(): string; writeText(text: string): void; clear(): void };
    /** Windows DPAPI (current user). Ciphertext is only readable by Vice modules of the same user. */
    safeStorage: { isEncryptionAvailable(): boolean; encryptString(text: string): Buffer; decryptString(data: Buffer): string };
    /** Inert stubs (no tray / global shortcuts / menus inside a tab). */
    Tray: new (image?: unknown) => any;
    Menu: { setApplicationMenu(menu: unknown): void; buildFromTemplate(template: unknown[]): any };
    MenuItem: new (options?: Record<string, unknown>) => any;
    globalShortcut: { register(accelerator: string, cb: () => void): boolean; unregister(a: string): void; unregisterAll(): void };
    nativeImage: { createFromPath(path: string): any; createEmpty(): any };
    screen: { getPrimaryDisplay(): any; getAllDisplays(): any[] };
    /** Real Electron `net` (utility process). */
    net: any;
    [unsupported: string]: any;
  }

  /** `window.vice` in a module tab. */
  interface UiBridge {
    readonly moduleId: string;
    readonly inVice: true;
    /** Theme at load time; see getTheme()/onTheme() for updates. */
    readonly theme: Theme;
    getTheme(): Theme;
    onTheme(cb: (theme: Theme) => void): () => void;
    /** ipcMain.handle(channel) in the backend. */
    invoke<T = unknown>(channel: string, ...args: unknown[]): Promise<T>;
    /** ipcMain.on(channel) in the backend. */
    send(channel: string, ...args: unknown[]): void;
    /** Events from webContents.send / vice.ui.send / event.reply. Returns an unsubscribe function. */
    on(channel: string, cb: (...args: any[]) => void): () => void;
    /** Open an http(s)/mailto link in the user's browser. */
    openExternal(url: string): Promise<void>;
  }
}

declare module 'vice' {
  const vice: ViceModule.BackendApi;
  export = vice;
}

interface Window {
  /** Injected by Vice into module tabs. Also sets <html data-vice="1" class="in-vice" data-vice-theme="dark|light"> and --vice-* CSS variables. */
  vice: ViceModule.UiBridge;
}
