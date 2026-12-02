'use strict';
// Unity Logs — Vice backend. Follows the Unity Editor.log and Player.log of your projects, groups
// what goes wrong (compile errors, exceptions, errors, warnings, crashes) and offers it to the tab,
// to AI agents (Agent Tools) and to other modules (export "issues").
//
// Everything here only READS Unity's files.

const fs = require('fs');
const path = require('path');
const { app, ipcMain, dialog, shell, clipboard } = require('electron');
const vice = require('vice');
const { LogParser } = require('./lib/parse');
const { SourceStore } = require('./lib/store');
const { Tailer } = require('./lib/tailer');
const D = require('./lib/discovery');
const F = require('./lib/format');

const FAST = process.env.VICE_UNITY_LOGS_FAST === '1'; // tests
const POLL_MS = FAST ? 40 : 1000;
const DISCOVER_MS = FAST ? 500 : 15000;
const ACTIVE_MS = 7 * 24 * 3600 * 1000; // logs written in the last week are followed from the start
const IDLE_FLUSH_MS = FAST ? 40 : 700;
const PUSH_MS = FAST ? 40 : 300;
const NOTIFY_GATHER_MS = FAST ? 60 : 2500;
const NOTIFY_MIN_GAP_MS = FAST ? 0 : 10000;
const CARD_DONE_CLOSE_MS = FAST ? 200 : 12000;

const DEFAULT_SETTINGS = { notifyExceptions: false, compileCard: true, extraProjects: [] };
const KIND_ORDER = { editor: 0, player: 1, 'editor-prev': 2, 'player-prev': 3 };

let env = D.defaultEnv();
let projects = new Map(); // id -> project
let metas = new Map(); // source id -> discovered source
const runtimes = new Map(); // source id -> { tailer, parser, store, file, ... }
const wanted = new Set(); // sources asked for (tab / tools) even when old
let watchedSource = null; // the source the tab shows (raw lines are pushed for it)
let selectRequest = null; // the tab should switch to this source (activity card "Show")
const dirty = new Set();
const rawQueue = new Map();
const watchers = new Map(); // dir -> FSWatcher
let stopped = false;

function settings() {
  const s = vice.storage.get('settings', {}) || {};
  return { ...DEFAULT_SETTINGS, ...s, extraProjects: Array.isArray(s.extraProjects) ? s.extraProjects.filter((p) => typeof p === 'string') : [] };
}

function saveSettings(patch) {
  const s = settings();
  const next = { ...s };
  if (typeof patch.notifyExceptions === 'boolean') next.notifyExceptions = patch.notifyExceptions;
  if (typeof patch.compileCard === 'boolean') next.compileCard = patch.compileCard;
  if (Array.isArray(patch.extraProjects)) next.extraProjects = patch.extraProjects;
  vice.storage.set('settings', next);
  return next;
}

const activityAvailable = () => !!(vice.activity && typeof vice.activity.show === 'function');
const avail = (id) => {
  try {
    return vice.modules.isAvailable(id);
  } catch {
    return false;
  }
};

// --------------------------------------------------------------------------------- discovery

function refresh() {
  if (stopped) return;
  let found;
  try {
    found = D.discover({ env, extraProjects: settings().extraProjects });
  } catch (err) {
    vice.log('discovery failed:', err && err.message);
    return;
  }
  const nextProjects = new Map(found.projects.map((p) => [p.id, p]));
  if (found.sources.some((s) => s.projectId === 'global')) {
    const g = found.sources.find((s) => s.projectId === 'global');
    nextProjects.set('global', {
      id: 'global',
      key: 'global',
      path: '',
      title: g.unknownProject ? path.basename(g.unknownProject) : 'Unity Editor',
      source: 'log',
      lastActivity: g.mtime,
      unknown: true,
    });
  }
  projects = nextProjects;
  metas = new Map(found.sources.map((s) => [s.id, s]));

  const now = Date.now();
  for (const s of metas.values()) {
    const active = s.exists && (now - s.mtime < ACTIVE_MS || wanted.has(s.id));
    const rt = runtimes.get(s.id);
    if (rt && rt.file !== s.file) disposeRuntime(s.id);
    if (active || (runtimes.has(s.id) && wanted.has(s.id))) ensureRuntime(s.id);
  }
  for (const id of [...runtimes.keys()]) if (!metas.has(id)) disposeRuntime(id);
  syncWatchers();
  markAllDirty();
}

function ensureRuntime(id) {
  const meta = metas.get(id);
  if (!meta) return null;
  let rt = runtimes.get(id);
  if (rt && rt.file === meta.file) return rt;
  if (rt) disposeRuntime(id);
  const prev = meta.kind.endsWith('-prev');
  rt = {
    id,
    file: meta.file,
    prev,
    parser: new LogParser(),
    store: new SourceStore(),
    tailer: new Tailer(meta.file),
    flushTimer: null,
    lastLineAt: 0,
    version: '',
    project: '',
  };
  rt.tailer.on('lines', (lines, info) => ingest(rt, lines, !info.initial && !prev));
  rt.tailer.on('reset', () => {
    rt.parser.reset();
    rt.store.reset();
    dirty.add(id);
    if (watchedSource === id && vice.ui.isOpen()) vice.ui.send('reset', id);
  });
  runtimes.set(id, rt);
  try {
    rt.tailer.poll();
    handleEvents(rt, rt.parser.flush(), false);
  } catch (err) {
    vice.log('first read failed:', meta.file, err && err.message);
  }
  return rt;
}

function disposeRuntime(id) {
  const rt = runtimes.get(id);
  if (!rt) return;
  clearTimeout(rt.flushTimer);
  rt.tailer.removeAllListeners();
  runtimes.delete(id);
}

function syncWatchers() {
  const dirs = new Set([...runtimes.values()].map((rt) => path.dirname(rt.file)));
  for (const [dir, w] of watchers) {
    if (!dirs.has(dir)) {
      try {
        w.close();
      } catch {
        /* ignore */
      }
      watchers.delete(dir);
    }
  }
  for (const dir of dirs) {
    if (watchers.has(dir)) continue;
    try {
      let timer = null;
      const w = fs.watch(dir, { persistent: false }, () => {
        if (timer) return;
        timer = setTimeout(() => {
          timer = null;
          for (const rt of runtimes.values()) if (path.dirname(rt.file) === dir) pollOne(rt);
        }, 60);
      });
      w.on('error', () => {
        try {
          w.close();
        } catch {
          /* ignore */
        }
        watchers.delete(dir);
      });
      watchers.set(dir, w);
    } catch {
      /* folder missing: polling covers it */
    }
  }
}

// --------------------------------------------------------------------------------- ingest

function pollOne(rt) {
  try {
    rt.tailer.poll();
  } catch (err) {
    vice.log('read failed:', rt.file, err && err.message);
  }
}

function ingest(rt, lines, live) {
  if (live) rt.lastLineAt = Date.now(); // "live" = Unity is writing now, not the first read
  rt.store.addLines(lines);
  handleEvents(rt, rt.parser.push(lines), live);
  clearTimeout(rt.flushTimer);
  rt.flushTimer = setTimeout(() => {
    if (runtimes.get(rt.id) === rt) handleEvents(rt, rt.parser.flush(), live);
  }, IDLE_FLUSH_MS);
  if (rt.flushTimer.unref) rt.flushTimer.unref();
  if (live && watchedSource === rt.id) {
    const q = rawQueue.get(rt.id) || [];
    q.push(...lines);
    if (q.length > 2000) q.splice(0, q.length - 2000);
    rawQueue.set(rt.id, q);
  }
  dirty.add(rt.id);
}

function handleEvents(rt, events, live) {
  for (const ev of events) {
    if (ev.type === 'entry') {
      const r = rt.store.addEntry(ev.entry, { live });
      if (r && r.isNew && live && (ev.entry.kind === 'exception' || ev.entry.kind === 'crash')) queueNotify(rt, r.group);
    } else if (ev.type === 'compile') rt.store.addCompile(ev.item, { live });
    else if (ev.type === 'compile-start') rt.store.compileStart();
    else if (ev.type === 'compile-end') {
      const s = rt.store.compileEnd(ev.ok, { live });
      if (live) compileFinished(rt, s);
    } else if (ev.type === 'version') rt.version = ev.version;
    else if (ev.type === 'project') rt.project = ev.path;
    else if (ev.type === 'redirect' && live) setTimeout(refresh, 500);
  }
  if (events.length) dirty.add(rt.id);
}

// --------------------------------------------------------------------------------- notify / cards

const pendingNotes = [];
let notifyTimer = null;
let lastNotifyAt = 0;

function queueNotify(rt, group) {
  if (!settings().notifyExceptions) return;
  pendingNotes.push({ rt, group });
  if (notifyTimer) return;
  const wait = Math.max(NOTIFY_GATHER_MS, lastNotifyAt + NOTIFY_MIN_GAP_MS - Date.now());
  notifyTimer = setTimeout(() => {
    notifyTimer = null;
    const notes = pendingNotes.splice(0);
    if (!notes.length) return;
    lastNotifyAt = Date.now();
    const { rt: first, group } = notes[0];
    const meta = metas.get(first.id);
    const proj = meta && projects.get(meta.projectId);
    const where = [proj && proj.title, meta && meta.label].filter(Boolean).join(' · ');
    const title = notes.length === 1 ? `Unity: ${group.exceptionType || (group.kind === 'crash' ? 'crash' : 'exception')}` : `Unity: ${notes.length} new exceptions`;
    const loc = F.locationText(group, proj && proj.path, null);
    const body = `${group.message.slice(0, 160)}${loc ? `\n${loc}` : ''}${where ? `\n${where}` : ''}`;
    vice.notify(title, body).catch(() => {});
  }, wait);
  if (notifyTimer.unref) notifyTimer.unref();
}

const cards = new Map(); // card id -> { sourceId, closeTimer }

async function compileFinished(rt, summary) {
  if (!activityAvailable()) return;
  const meta = metas.get(rt.id);
  if (!meta) return;
  const proj = projects.get(meta.projectId);
  const cardId = `compile-${meta.projectId}`;
  const existing = cards.get(cardId);
  try {
    if (summary.errors > 0) {
      if (!settings().compileCard) return;
      if (existing) clearTimeout(existing.closeTimer);
      cards.set(cardId, { sourceId: rt.id, closeTimer: null });
      const items = summary.errorItems.slice(0, 8).map((g, i) => ({
        id: `${g.id}-${i}`,
        label: `${path.basename(String(g.location.file).replace(/\\/g, '/'))}:${g.location.line}`,
        detail: `${g.code} ${g.message}`,
        status: 'error',
      }));
      await vice.activity.show({
        id: cardId,
        title: 'Unity Logs',
        subtitle: `${proj ? proj.title : 'Unity'} · ${summary.errors} compile error${summary.errors === 1 ? '' : 's'}`,
        iconModuleId: vice.moduleId,
        status: 'error',
        items,
        actions: [{ id: 'open', label: 'Show in Unity Logs', kind: 'primary' }],
        autoCollapseMs: 20000,
      });
    } else if (existing) {
      await vice.activity.update(cardId, {
        status: 'done',
        subtitle: `${proj ? proj.title : 'Unity'} · compiles again`,
        items: [{ id: 'ok', label: 'Compiled', detail: summary.warnings ? `${summary.warnings} warnings` : 'no errors', status: 'done' }],
        actions: [],
        autoCollapseMs: 4000,
      });
      existing.closeTimer = setTimeout(() => {
        cards.delete(cardId);
        vice.activity.close(cardId).catch(() => {});
      }, CARD_DONE_CLOSE_MS);
    }
  } catch (err) {
    vice.log('activity card failed:', err && err.message);
  }
}

vice.on('activity-action', ({ cardId, actionId }) => {
  const c = cards.get(cardId);
  if (actionId === 'vice:dismiss') {
    if (c) clearTimeout(c.closeTimer);
    cards.delete(cardId);
    return;
  }
  if (actionId === 'open' && c) {
    selectRequest = c.sourceId;
    vice.ui.open().catch(() => {});
    vice.ui.send('select', c.sourceId);
  }
});

// --------------------------------------------------------------------------------- push to the tab

function markAllDirty() {
  for (const id of runtimes.keys()) dirty.add(id);
  dirty.add('*');
}

function pushTimer() {
  if (!dirty.size && !rawQueue.size) return;
  if (!vice.ui.isOpen()) {
    rawQueue.clear();
    return;
  }
  const changed = [...dirty];
  dirty.clear();
  vice.ui.send('state', publicState());
  vice.ui.send('changed', changed);
  for (const [id, lines] of rawQueue) vice.ui.send('lines', { sourceId: id, lines });
  rawQueue.clear();
}

function sourceSummary(meta) {
  const rt = runtimes.get(meta.id);
  return {
    id: meta.id,
    kind: meta.kind,
    label: meta.label,
    projectId: meta.projectId,
    file: meta.file,
    exists: meta.exists,
    mtime: meta.mtime,
    size: meta.size,
    loaded: !!rt,
    live: !!(rt && Date.now() - rt.lastLineAt < 4000),
    counts: rt ? rt.store.counts() : null,
    lastCompile: rt ? rt.store.lastCompile : null,
    version: rt ? rt.version : '',
  };
}

function publicState() {
  return {
    projects: [...projects.values()].map((p) => ({
      id: p.id,
      title: p.title,
      path: p.path,
      source: p.source,
      lastActivity: p.lastActivity || 0,
      unknown: !!p.unknown,
    })),
    sources: [...metas.values()].sort((a, b) => KIND_ORDER[a.kind] - KIND_ORDER[b.kind]).map(sourceSummary),
    settings: settings(),
    features: { unity: avail('unity'), agentTools: avail('agent-tools'), activity: activityAvailable() },
  };
}

// --------------------------------------------------------------------------------- issue views

function resolverFor(projectPath) {
  const cache = new Map();
  return (file) => {
    if (!file) return null;
    if (cache.has(file)) return cache.get(file);
    const r = D.resolveLogPath(projectPath, file);
    cache.set(file, r);
    return r;
  };
}

function sourceAndProject(sourceId) {
  const meta = metas.get(String(sourceId || ''));
  if (!meta) throw new Error('This log is not available any more.');
  const proj = projects.get(meta.projectId) || null;
  return { meta, proj };
}

function loadedRuntime(sourceId) {
  wanted.add(sourceId);
  const rt = ensureRuntime(sourceId);
  if (!rt) throw new Error('This log is not available any more.');
  return rt;
}

function uiLocation(group, projectPath, resolve) {
  const loc = group.location;
  if (!loc || !loc.file) return null;
  const r = resolve(loc.file);
  return {
    file: loc.file,
    line: loc.line || 0,
    text: F.locationText(group, projectPath, resolve),
    openable: !!(r && r.exists),
  };
}

function uiGroup(g, projectPath, resolve, { frames = false } = {}) {
  const o = {
    id: g.id,
    kind: g.kind,
    severity: g.severity,
    code: g.code || '',
    message: g.message,
    detail: g.detail,
    exceptionType: g.exceptionType || '',
    count: g.count,
    firstSeen: g.firstSeen,
    lastSeen: g.lastSeen,
    live: !!g.live,
    location: uiLocation(g, projectPath, resolve),
    frameCount: (g.frames || []).length + (g.moreFrames || 0),
  };
  if (frames) {
    o.frames = (g.frames || []).map((f) => {
      const r = f.file ? resolve(f.file) : null;
      return {
        text: f.text,
        method: f.method,
        file: f.file || '',
        line: f.line || 0,
        engine: !!f.engine,
        logging: !!f.logging,
        openable: !!(r && r.exists),
        rel: r && r.exists ? F.relTo(projectPath, r.abs) : f.file || '',
      };
    });
    o.moreFrames = g.moreFrames || 0;
    if (g.trailer) o.trailer = g.trailer;
  }
  return o;
}

function groupOf(sourceId, id) {
  const rt = loadedRuntime(sourceId);
  const g = rt.store.get(String(id || ''));
  if (!g) throw new Error('This issue is gone (the log was cleared or restarted).');
  return { rt, g };
}

// --------------------------------------------------------------------------------- tab API

const METHODS = {
  state: () => {
    const s = publicState();
    s.selectRequest = selectRequest;
    selectRequest = null;
    return s;
  },
  refresh: () => {
    refresh();
    return publicState();
  },
  select: ({ sourceId }) => {
    watchedSource = sourceId || null;
    if (sourceId && metas.has(sourceId)) loadedRuntime(sourceId);
    markAllDirty();
    return { ok: true };
  },
  issues: ({ sourceId, limit }) => {
    const { meta, proj } = sourceAndProject(sourceId);
    const rt = loadedRuntime(sourceId);
    const resolve = resolverFor(proj && proj.path);
    const list = rt.store.list();
    const max = Math.min(Number(limit) || 800, 2000);
    return {
      source: sourceSummary(meta),
      total: list.length,
      issues: list.slice(0, max).map((g) => uiGroup(g, proj && proj.path, resolve)),
    };
  },
  issue: ({ sourceId, id }) => {
    const { proj } = sourceAndProject(sourceId);
    const { g } = groupOf(sourceId, id);
    return uiGroup(g, proj && proj.path, resolverFor(proj && proj.path), { frames: true });
  },
  tail: ({ sourceId, lines }) => {
    const rt = loadedRuntime(sourceId);
    return { lines: rt.store.tail(Math.min(Number(lines) || 1500, 3000)) };
  },
  clear: ({ sourceId }) => {
    const rt = loadedRuntime(sourceId);
    rt.store.clear();
    dirty.add(sourceId);
    return { ok: true };
  },
  openFile: async ({ sourceId, file, line }) => {
    const { proj } = sourceAndProject(sourceId);
    const r = D.resolveLogPath(proj && proj.path, file);
    if (!r || !r.exists) throw new Error(`File not found: ${file}`);
    await vice.workspace.openPreview(r.abs, Number(line) > 0 ? Number(line) : undefined);
    return { ok: true };
  },
  copyForAgent: ({ sourceId, id }) => {
    const { meta, proj } = sourceAndProject(sourceId);
    const { g } = groupOf(sourceId, id);
    const text = F.issueMarkdown(g, { projectTitle: proj && proj.title, sourceLabel: meta.label, projectPath: proj && proj.path, resolve: resolverFor(proj && proj.path) });
    clipboard.writeText(text);
    return { text };
  },
  askAgent: async ({ sourceId, id, tool }) => {
    const { meta, proj } = sourceAndProject(sourceId);
    if (!proj || !proj.path) throw new Error("This log's project folder is unknown, so there is nowhere to start an agent. Use Copy for agent.");
    const { g } = groupOf(sourceId, id);
    const md = F.issueMarkdown(g, { projectTitle: proj.title, sourceLabel: meta.label, projectPath: proj.path, resolve: resolverFor(proj.path) });
    clipboard.writeText(F.fixPrompt(md));
    const t = ['claude', 'codex', 'agy'].includes(tool) ? tool : 'claude';
    await vice.terminal.open({ tool: t, cwd: proj.path });
    return { opened: true, tool: t };
  },
  saveSettings: (patch) => {
    const s = saveSettings(patch || {});
    markAllDirty();
    return s;
  },
  addProject: async () => {
    const r = await dialog.showOpenDialog({ title: 'Add a Unity project folder', properties: ['openDirectory'] });
    if (r.canceled || !r.filePaths.length) return { added: false };
    const dir = r.filePaths[0];
    if (!D.isUnityProject(dir)) throw new Error(`${dir} is not a Unity project (it needs Assets/ and ProjectSettings/ProjectVersion.txt).`);
    const s = settings();
    if (!s.extraProjects.some((p) => D.pathKey(p) === D.pathKey(dir))) saveSettings({ extraProjects: [...s.extraProjects, dir] });
    refresh();
    return { added: true, id: D.shortId(D.pathKey(dir)) };
  },
  removeProject: ({ id }) => {
    const p = projects.get(id);
    if (!p) return { removed: false };
    const s = settings();
    saveSettings({ extraProjects: s.extraProjects.filter((x) => D.pathKey(x) !== p.key) });
    refresh();
    return { removed: true };
  },
  reveal: ({ sourceId }) => {
    const { meta } = sourceAndProject(sourceId);
    if (meta.exists) shell.showItemInFolder(meta.file);
    else shell.openPath(path.dirname(meta.file));
    return { ok: true };
  },
  openUnity: async () => {
    await vice.modules.open('unity');
    return { ok: true };
  },
};

ipcMain.handle('api', async (_e, method, body) => {
  if (!Object.prototype.hasOwnProperty.call(METHODS, method)) return { error: 'Unknown action.' };
  try {
    return { data: await METHODS[method](body || {}) };
  } catch (err) {
    return { error: (err && err.message) || String(err) };
  }
});

// --------------------------------------------------------------------------------- agents + modules

const KIND_ENUM = ['compile', 'exception', 'error', 'warning', 'crash'];
const SOURCE_ENUM = ['editor', 'player', 'editor-prev', 'player-prev'];
const PROJECT_ARG = { type: 'string', description: "Unity project name or folder. Default: the agent's folder, else the newest log." };

const TOOLS = [
  {
    name: 'errors',
    description:
      'Unity Console issues from the Editor or Player log, grouped: compile errors, exceptions with stack, errors, crashes (warnings only if asked). File paths are project-relative.',
    inputSchema: {
      type: 'object',
      properties: {
        project: PROJECT_ARG,
        source: { type: 'string', enum: SOURCE_ENUM, description: 'Default editor.' },
        kinds: { type: 'array', items: { type: 'string', enum: KIND_ENUM } },
        limit: { type: 'integer', minimum: 1, maximum: 100, description: 'Default 20.' },
      },
    },
    when: { files: ['ProjectSettings/ProjectVersion.txt'] },
  },
  {
    name: 'tail',
    description: 'Last raw lines of a Unity Editor or Player log.',
    inputSchema: {
      type: 'object',
      properties: {
        project: PROJECT_ARG,
        source: { type: 'string', enum: SOURCE_ENUM, description: 'Default editor.' },
        lines: { type: 'integer', minimum: 1, maximum: 400, description: 'Default 100.' },
      },
    },
    when: { files: ['ProjectSettings/ProjectVersion.txt'] },
  },
];

function knownProjectNames() {
  return [...projects.values()]
    .filter((p) => !p.unknown && p.lastActivity)
    .slice(0, 15)
    .map((p) => p.title)
    .join(', ');
}

async function findProject(query, sessionId) {
  const q = typeof query === 'string' ? query.trim() : '';
  const list = [...projects.values()].filter((p) => !p.unknown);
  if (q) {
    if (/^[A-Za-z]:[\\/]/.test(q)) {
      const key = D.pathKey(q);
      const hit = list.find((p) => key === p.key || key.startsWith(p.key + '\\'));
      if (hit) return hit;
      if (D.isUnityProject(q)) {
        const s = settings();
        saveSettings({ extraProjects: [...s.extraProjects, q] });
        refresh();
        const added = projects.get(D.shortId(D.pathKey(q)));
        if (added) return added;
      }
      throw new Error(`"${q}" is not a known Unity project folder. Known: ${knownProjectNames() || '(none)'}.`);
    }
    const lower = q.toLowerCase();
    let hits = list.filter((p) => p.title.toLowerCase() === lower);
    if (!hits.length) hits = list.filter((p) => p.title.toLowerCase().includes(lower) || path.basename(p.path).toLowerCase().includes(lower));
    if (hits.length === 1) return hits[0];
    if (hits.length > 1) {
      // several Hub entries with the same name: the one with the newest logs
      return hits.sort((a, b) => (b.lastActivity || 0) - (a.lastActivity || 0))[0];
    }
    throw new Error(`Unknown Unity project "${q}". Known: ${knownProjectNames() || '(none)'}.`);
  }
  if (sessionId && vice.sessions && typeof vice.sessions.get === 'function') {
    try {
      const s = await vice.sessions.get(sessionId);
      if (s && s.cwd) {
        const key = D.pathKey(s.cwd);
        const hit = list.filter((p) => key === p.key || key.startsWith(p.key + '\\')).sort((a, b) => b.key.length - a.key.length)[0];
        if (hit) return hit;
      }
    } catch {
      /* unknown session */
    }
  }
  const newest = list.filter((p) => p.lastActivity).sort((a, b) => b.lastActivity - a.lastActivity)[0];
  if (newest) return newest;
  if (projects.has('global')) return projects.get('global');
  throw new Error('No Unity logs found. Open a project in Unity (or run a build) first.');
}

async function pickSource(args, meta) {
  const proj = await findProject(args.project, meta && meta.sessionId);
  const kind = SOURCE_ENUM.includes(args.source) ? args.source : 'editor';
  const src = metas.get(`${kind}:${proj.id}`);
  if (!src) throw new Error(`No ${kind} log is known for ${proj.title}.`);
  return { proj, src };
}

function flushNow(rt) {
  rt.tailer.poll();
  clearTimeout(rt.flushTimer);
  handleEvents(rt, rt.parser.flush(), false);
}

async function issuesResult(args = {}, meta = {}) {
  const { proj, src } = await pickSource(args, meta);
  if (!src.exists) {
    return { project: proj.title, log: src.label, file: src.file, issues: [], note: `There is no ${src.label} log yet (expected at ${src.file}).` };
  }
  const rt = loadedRuntime(src.id);
  flushNow(rt);
  const kinds = Array.isArray(args.kinds) && args.kinds.length ? args.kinds.filter((k) => KIND_ENUM.includes(k)) : ['compile', 'exception', 'error', 'crash'];
  const limit = Math.max(1, Math.min(Number(args.limit) || 20, 100));
  const want = (g) => {
    if (g.kind === 'compile') return kinds.includes('compile') && (g.severity === 'error' || kinds.includes('warning'));
    if (g.kind === 'assert') return kinds.includes('error');
    return kinds.includes(g.kind);
  };
  const all = rt.store.list().filter(want);
  const resolve = resolverFor(proj.path);
  const out = {
    project: proj.title,
    projectPath: proj.path || undefined,
    log: src.label,
    file: src.file,
    counts: rt.store.counts(),
    issues: all.slice(0, limit).map((g) => F.issueForAgent(g, { projectPath: proj.path, resolve })),
  };
  if (rt.store.lastCompile) out.lastCompile = { ok: rt.store.lastCompile.ok, errors: rt.store.lastCompile.errors, warnings: rt.store.lastCompile.warnings };
  if (all.length > limit) out.more = all.length - limit;
  if (!all.length) out.note = 'No matching issues in this log.';
  return out;
}

async function tailResult(args = {}, meta = {}) {
  const { proj, src } = await pickSource(args, meta);
  if (!src.exists) return { project: proj.title, log: src.label, file: src.file, lines: '', note: `There is no ${src.label} log yet.` };
  const rt = loadedRuntime(src.id);
  rt.tailer.poll();
  const n = Math.max(1, Math.min(Number(args.lines) || 100, 400));
  const lines = rt.store.tail(n).map((l) => (l.length > 500 ? l.slice(0, 497) + '...' : l));
  return { project: proj.title, log: src.label, file: src.file, lines: lines.join('\n') };
}

const fromAgentTools = (ctx, name) => {
  if (!ctx || ctx.from !== 'agent-tools') throw new Error(`${name} is only for Agent Tools.`);
};
vice.exports.handle('tool:errors', async (ctx, args, meta) => {
  fromAgentTools(ctx, 'tool:errors');
  return issuesResult(args && typeof args === 'object' ? args : {}, meta && typeof meta === 'object' ? meta : {});
});
vice.exports.handle('tool:tail', async (ctx, args, meta) => {
  fromAgentTools(ctx, 'tool:tail');
  return tailResult(args && typeof args === 'object' ? args : {}, meta && typeof meta === 'object' ? meta : {});
});
// For other modules (e.g. a build pipeline or crash inbox): same as the errors tool.
vice.exports.handle('issues', (_ctx, args) => issuesResult(args && typeof args === 'object' ? args : {}, {}));
vice.exports.handle('tail', (_ctx, args) => tailResult(args && typeof args === 'object' ? args : {}, {}));

async function registerTools() {
  if (!avail('agent-tools')) return;
  try {
    const r = await vice.modules.call('agent-tools', 'registerTools', [TOOLS]);
    if (r && r.rejected && r.rejected.length) vice.log('agent-tools rejected tools:', JSON.stringify(r.rejected));
  } catch (err) {
    vice.log('agent-tools registration skipped:', err && (err.code || err.message));
  }
}

vice.on('modules-change', () => {
  registerTools();
  markAllDirty();
});
vice.on('ui-open', () => markAllDirty());

// --------------------------------------------------------------------------------- lifecycle

refresh();
registerTools();
const pollTimer = setInterval(() => {
  for (const rt of runtimes.values()) pollOne(rt);
}, POLL_MS);
const discoverTimer = setInterval(refresh, DISCOVER_MS);
const pushInterval = setInterval(pushTimer, PUSH_MS);

function shutdown() {
  stopped = true;
  clearInterval(pollTimer);
  clearInterval(discoverTimer);
  clearInterval(pushInterval);
  for (const w of watchers.values()) {
    try {
      w.close();
    } catch {
      /* ignore */
    }
  }
  watchers.clear();
}
app.on('before-quit', shutdown);

module.exports = {
  TOOLS,
  METHODS,
  issuesResult,
  tailResult,
  _internals: {
    refresh,
    runtimes,
    metas,
    projects,
    pushTimer,
    shutdown,
    setEnv: (e) => {
      env = e;
    },
  },
};
