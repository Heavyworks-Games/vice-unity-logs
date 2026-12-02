'use strict';
// Which Unity projects exist and where their logs are. Only READS files.
//
// Editor log:  Unity <= 6.5 writes %LOCALAPPDATA%\Unity\Editor\Editor.log (the project is in its
//              command line header). Unity 6.6+ writes <project>\Logs\Editor.log and leaves only a
//              short header in the global file ("Logs moved to project-relative Editor.log file").
// Player log:  %USERPROFILE%\AppData\LocalLow\<companyName>\<productName>\Player.log
// Both keep the previous session as *-prev.log.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { scanHeader } = require('./parse');

function readText(file, maxBytes) {
  try {
    if (maxBytes) {
      const fd = fs.openSync(file, 'r');
      try {
        const buf = Buffer.alloc(maxBytes);
        const n = fs.readSync(fd, buf, 0, maxBytes, 0);
        return buf.subarray(0, n).toString('utf8').replace(/^\uFEFF/, '');
      } finally {
        fs.closeSync(fd);
      }
    }
    return fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
  } catch {
    return null;
  }
}

function readJson(file) {
  const t = readText(file);
  if (t == null) return null;
  try {
    return JSON.parse(t);
  } catch {
    return null;
  }
}

function statOf(p) {
  try {
    return fs.statSync(p);
  } catch {
    return null;
  }
}

const isDir = (p) => !!(statOf(p) && statOf(p).isDirectory());
const isFile = (p) => {
  const s = statOf(p);
  return !!(s && s.isFile());
};

/** Case-insensitive key for Windows paths. */
function pathKey(p) {
  return path.resolve(String(p)).replace(/[\\/]+$/, '').toLowerCase();
}

function shortId(s) {
  return crypto.createHash('sha1').update(String(s)).digest('hex').slice(0, 10);
}

function defaultEnv(env = process.env) {
  const home = env.USERPROFILE || env.HOME || '';
  return {
    appData: env.APPDATA || path.join(home, 'AppData', 'Roaming'),
    localAppData: env.LOCALAPPDATA || path.join(home, 'AppData', 'Local'),
    localLow: path.join(home, 'AppData', 'LocalLow'),
  };
}

/** Projects from Unity Hub's projects-v1.json ({ data: { "<path>": { title, path, ... } } }). */
function readHubProjects(appData) {
  const j = readJson(path.join(appData, 'UnityHub', 'projects-v1.json'));
  if (!j) return [];
  const data = j.data !== undefined ? j.data : j;
  const entries = Array.isArray(data)
    ? data
    : data && typeof data === 'object'
      ? Object.entries(data).map(([k, v]) => ({ ...(v || {}), path: (v && v.path) || k }))
      : [];
  const out = [];
  for (const e of entries) {
    if (!e || typeof e.path !== 'string' || !e.path) continue;
    out.push({ path: path.resolve(e.path), title: typeof e.title === 'string' && e.title ? e.title : path.basename(e.path), source: 'hub' });
  }
  return out;
}

function yamlScalar(text, key) {
  const m = new RegExp('^\\s*' + key + ':[ \\t]*(.*)$', 'm').exec(text);
  if (!m) return '';
  let v = m[1].trim();
  if ((v.startsWith("'") && v.endsWith("'")) || (v.startsWith('"') && v.endsWith('"'))) v = v.slice(1, -1);
  return v;
}

/** companyName / productName (Player.log folder) from ProjectSettings/ProjectSettings.asset. */
function readPlayerSettings(projectPath) {
  const t = readText(path.join(projectPath, 'ProjectSettings', 'ProjectSettings.asset'));
  if (!t) return { companyName: '', productName: '' };
  return { companyName: yamlScalar(t, 'companyName'), productName: yamlScalar(t, 'productName') };
}

function isUnityProject(dir) {
  return isDir(path.join(dir, 'Assets')) && isFile(path.join(dir, 'ProjectSettings', 'ProjectVersion.txt'));
}

/** Folder names can't contain these; Unity replaces them in the Player.log path. */
function safeFolderName(s) {
  return String(s).replace(/[<>:"/\\|?*]/g, '_').trim();
}

function playerLogDir(envPaths, settings, projectPath) {
  const company = safeFolderName(settings.companyName || 'DefaultCompany');
  const product = safeFolderName(settings.productName || path.basename(projectPath));
  return path.join(envPaths.localLow, company, product);
}

/** Header of the global Editor.log: { project, redirect, version } (cached by mtime + size). */
const headerCache = new Map();
function globalLogInfo(file) {
  const st = statOf(file);
  if (!st) return null;
  const key = `${st.mtimeMs}|${st.size}`;
  const hit = headerCache.get(file);
  if (hit && hit.key === key) return hit.info;
  const head = readText(file, 256 * 1024) || '';
  const info = scanHeader(head);
  // the redirect notice is written at the end of the (short) global file
  if (!info.redirect && st.size > 256 * 1024) {
    const tail = readTail(file, 64 * 1024);
    if (tail) {
      const t = scanHeader(tail);
      if (t.redirect) info.redirect = t.redirect;
    }
  }
  info.mtime = st.mtimeMs;
  headerCache.set(file, { key, info });
  return info;
}

function readTail(file, bytes) {
  try {
    const fd = fs.openSync(file, 'r');
    try {
      const size = fs.fstatSync(fd).size;
      const n = Math.min(size, bytes);
      const buf = Buffer.alloc(n);
      fs.readSync(fd, buf, 0, n, size - n);
      return buf.toString('utf8');
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return null;
  }
}

const KINDS = ['editor', 'player', 'editor-prev', 'player-prev'];
const KIND_LABELS = { editor: 'Editor', player: 'Player', 'editor-prev': 'Editor · previous', 'player-prev': 'Player · previous' };

/**
 * Projects (Hub + added + found through logs) and every log source of them.
 * @param {{ env?: object, extraProjects?: string[] }} opts
 * @returns {{ projects: object[], sources: object[] }}
 */
function discover({ env = defaultEnv(), extraProjects = [] } = {}) {
  const projects = new Map(); // key -> project
  const add = (p, title, source) => {
    if (!p) return null;
    const abs = path.resolve(p);
    const key = pathKey(abs);
    if (projects.has(key)) return projects.get(key);
    if (!isDir(abs)) return null;
    const proj = { key, id: shortId(key), path: abs, title: title || path.basename(abs), source };
    projects.set(key, proj);
    return proj;
  };
  for (const p of readHubProjects(env.appData)) add(p.path, p.title, 'hub');
  for (const p of extraProjects) add(p, null, 'added');

  const globalDir = path.join(env.localAppData, 'Unity', 'Editor');
  const globalLog = path.join(globalDir, 'Editor.log');
  const globalPrev = path.join(globalDir, 'Editor-prev.log');
  const gInfo = globalLogInfo(globalLog);
  const gPrevInfo = globalLogInfo(globalPrev);

  // a project found only through the Editor's log (not in the Hub list)
  for (const info of [gInfo, gPrevInfo]) {
    if (!info) continue;
    const projectPath = info.project || (info.redirect ? path.dirname(path.dirname(path.resolve(info.redirect))) : '');
    if (projectPath && isUnityProject(projectPath)) add(projectPath, null, 'log');
  }

  const sources = [];
  const pushSource = (proj, kind, file, extra = {}) => {
    const st = statOf(file);
    sources.push({
      id: `${kind}:${proj ? proj.id : 'global'}`,
      kind,
      label: KIND_LABELS[kind],
      projectId: proj ? proj.id : 'global',
      file,
      exists: !!(st && st.isFile()),
      size: st ? st.size : 0,
      mtime: st ? st.mtimeMs : 0,
      ...extra,
    });
  };

  const globalOwner = (info) => {
    if (!info || info.redirect) return null; // redirected: the real log is in the project
    return info.project ? projects.get(pathKey(info.project)) || null : null;
  };
  const gOwner = globalOwner(gInfo);
  const gPrevOwner = globalOwner(gPrevInfo);

  for (const proj of projects.values()) {
    const settings = readPlayerSettings(proj.path);
    proj.companyName = settings.companyName;
    proj.productName = settings.productName;
    // Editor: the project's own Logs/Editor.log (6.6+) or the global one if it belongs to this project
    const own = path.join(proj.path, 'Logs', 'Editor.log');
    const ownPrev = path.join(proj.path, 'Logs', 'Editor-prev.log');
    const ownSt = statOf(own);
    const gSt = gOwner === proj ? statOf(globalLog) : null;
    const editorFile = gSt && (!ownSt || gSt.mtimeMs > ownSt.mtimeMs) ? globalLog : own;
    pushSource(proj, 'editor', editorFile);
    const ownPrevSt = statOf(ownPrev);
    const gpSt = gPrevOwner === proj ? statOf(globalPrev) : null;
    pushSource(proj, 'editor-prev', gpSt && (!ownPrevSt || gpSt.mtimeMs > ownPrevSt.mtimeMs) ? globalPrev : ownPrev);
    const pdir = playerLogDir(env, settings, proj.path);
    pushSource(proj, 'player', path.join(pdir, 'Player.log'));
    pushSource(proj, 'player-prev', path.join(pdir, 'Player-prev.log'));
  }

  // the global log of an Editor whose project we don't know
  if (gInfo && !gInfo.redirect && !gOwner) pushSource(null, 'editor', globalLog, { unknownProject: gInfo.project || '' });

  const list = [...projects.values()];
  for (const p of list) {
    const mine = sources.filter((s) => s.projectId === p.id && s.exists);
    p.lastActivity = mine.reduce((m, s) => Math.max(m, s.mtime), 0);
  }
  list.sort((a, b) => b.lastActivity - a.lastActivity || a.title.localeCompare(b.title));
  return { projects: list, sources, global: { file: globalLog, info: gInfo } };
}

// ------------------------------------------------------------------------------- frame paths

const pkgCache = new Map(); // project -> { at, dirs: Map(name -> folder) }

function packageCacheDirs(projectPath) {
  const hit = pkgCache.get(projectPath);
  if (hit && Date.now() - hit.at < 30000) return hit.dirs;
  const dirs = new Map();
  try {
    for (const name of fs.readdirSync(path.join(projectPath, 'Library', 'PackageCache'))) {
      const at = name.lastIndexOf('@');
      dirs.set((at > 0 ? name.slice(0, at) : name).toLowerCase(), path.join(projectPath, 'Library', 'PackageCache', name));
    }
  } catch {
    /* no cache */
  }
  pkgCache.set(projectPath, { at: Date.now(), dirs });
  return dirs;
}

/**
 * Absolute path of a file named in a log (Assets/..., Packages/<name>/..., ./Library/PackageCache/...,
 * C:/...). Returns { abs, exists } or null.
 */
function resolveLogPath(projectPath, file) {
  if (!file) return null;
  let f = String(file).trim().replace(/^\.[\\/]/, '');
  if (/^[A-Za-z]:[\\/]/.test(f)) {
    const abs = path.normalize(f);
    return { abs, exists: isFile(abs) };
  }
  if (!projectPath) return null;
  f = f.replace(/\\/g, '/');
  let abs = path.join(projectPath, f);
  if (isFile(abs)) return { abs, exists: true };
  const m = /^Packages\/([^/]+)\/(.+)$/.exec(f);
  if (m) {
    const dir = packageCacheDirs(projectPath).get(m[1].toLowerCase());
    if (dir) {
      const p = path.join(dir, m[2]);
      if (isFile(p)) return { abs: p, exists: true };
    }
  }
  return { abs, exists: false };
}

module.exports = {
  discover,
  defaultEnv,
  readHubProjects,
  readPlayerSettings,
  isUnityProject,
  playerLogDir,
  resolveLogPath,
  pathKey,
  shortId,
  KINDS,
  KIND_LABELS,
};
