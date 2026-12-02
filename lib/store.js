'use strict';
// Issues of one log source: identical issues grouped by signature, the current compiler messages,
// and a ring of recent raw lines.

const crypto = require('crypto');

const MAX_GROUPS = 800;
const MAX_LINES = 3000;

/** Message with the parts that change between occurrences removed (numbers, ids, addresses). */
function normalizeMessage(text) {
  return String(text || '')
    .replace(/0x[0-9a-fA-F]+/g, '<addr>')
    .replace(/\b[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}\b/g, '<guid>')
    .replace(/\b[0-9a-fA-F]{24,64}\b/g, '<hash>')
    .replace(/\d+(?:[.,]\d+)*/g, '#')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 300);
}

/** The first frame that is the game's (or a package's) code, not Unity/.NET or the logging calls. */
function topUserFrame(frames) {
  if (!Array.isArray(frames)) return null;
  return frames.find((f) => !f.engine && !f.logging && f.method) || null;
}

/** Where an issue happened: the top user frame with a file, else the trailer, else the first frame with a file. */
function locationOf(entry) {
  if (entry.kind === 'compile') return { file: entry.file, line: entry.line, col: entry.col };
  const frames = entry.frames || [];
  const user = frames.find((f) => !f.engine && !f.logging && f.file);
  if (user) return { file: user.file, line: user.line };
  if (entry.trailer && !entry.trailer.native) return { file: entry.trailer.file, line: entry.trailer.line };
  const any = frames.find((f) => f.file && !f.logging);
  if (any) return { file: any.file, line: any.line };
  return null;
}

function hash(s) {
  return crypto.createHash('sha1').update(s).digest('hex').slice(0, 12);
}

function signatureOf(entry) {
  if (entry.kind === 'compile') {
    return `compile|${entry.severity}|${entry.code}|${String(entry.file).replace(/\\/g, '/').toLowerCase()}|${entry.line}|${entry.col}|${normalizeMessage(entry.message)}`;
  }
  const top = topUserFrame(entry.frames);
  return `${entry.kind}|${normalizeMessage(entry.detail || entry.message)}|${top ? top.method : ''}`;
}

class SourceStore {
  constructor({ maxGroups = MAX_GROUPS, maxLines = MAX_LINES } = {}) {
    this.maxGroups = maxGroups;
    this.maxLines = maxLines;
    this.groups = new Map(); // id -> group (runtime entries)
    this.compile = new Map(); // id -> compiler message (current state)
    this.incoming = null; // Map while a compilation runs
    this.lastCompile = null; // { ok, at, errors, warnings }
    this.lines = [];
    this.lineSeq = 0; // total lines ever added (for "new since")
    this.revision = 0;
  }

  clear() {
    this.groups.clear();
    this.compile.clear();
    this.incoming = null;
    this.revision++;
  }

  /** New log file (Unity restarted): drop everything, raw lines included. */
  reset() {
    this.clear();
    this.lines = [];
    this.lastCompile = null;
  }

  addLines(lines) {
    if (!lines.length) return;
    for (const l of lines) this.lines.push(l);
    this.lineSeq += lines.length;
    if (this.lines.length > this.maxLines) this.lines.splice(0, this.lines.length - this.maxLines);
  }

  /** @returns {{ group: object, isNew: boolean } | null} */
  addEntry(entry, { live = false, now = Date.now() } = {}) {
    if (!entry || entry.kind === 'log') return null;
    const sig = signatureOf(entry);
    const id = hash(sig);
    let g = this.groups.get(id);
    const isNew = !g;
    if (!g) {
      if (this.groups.size >= this.maxGroups) this._evict();
      g = {
        id,
        kind: entry.kind,
        severity: entry.severity,
        message: entry.message,
        detail: entry.detail,
        exceptionType: entry.exceptionType || '',
        frames: entry.frames || [],
        moreFrames: entry.moreFrames || 0,
        trailer: entry.trailer || null,
        location: locationOf(entry),
        where: (topUserFrame(entry.frames) || {}).method || '',
        count: 0,
        firstSeen: live ? now : null,
        lastSeen: null,
        live: false,
      };
      this.groups.set(id, g);
    } else {
      // keep the latest text (numbers in it may differ) but the first stack
      g.message = entry.message;
      g.detail = entry.detail;
      // re-insert so the Map's order is "last seen"
      this.groups.delete(id);
      this.groups.set(id, g);
    }
    g.count++;
    if (live) {
      g.lastSeen = now;
      if (!g.firstSeen) g.firstSeen = now;
      g.live = true;
    }
    this.revision++;
    return { group: g, isNew };
  }

  compileStart() {
    this.incoming = new Map();
  }

  addCompile(item, { live = false, now = Date.now() } = {}) {
    const sig = signatureOf(item);
    const id = hash(sig);
    const target = this.incoming || this.compile;
    if (target.has(id)) return { group: target.get(id), isNew: false };
    const g = {
      id,
      kind: 'compile',
      severity: item.severity,
      code: item.code,
      message: item.message,
      detail: `${item.file}(${item.line},${item.col}): ${item.severity} ${item.code}: ${item.message}`,
      frames: [],
      location: { file: item.file, line: item.line, col: item.col },
      count: 1,
      firstSeen: live ? now : null,
      lastSeen: live ? now : null,
      live,
    };
    target.set(id, g);
    if (target === this.compile) this.revision++;
    return { group: g, isNew: true };
  }

  /** A compilation finished: its messages become the current state. Returns the new state summary. */
  compileEnd(ok, { now = Date.now(), live = false } = {}) {
    if (this.incoming) {
      // Errors: exactly what this compilation reported. Warnings: Unity prints them only for the
      // assemblies it recompiled, so a compilation without any keeps the earlier ones.
      const next = this.incoming;
      if (![...next.values()].some((g) => g.severity === 'warning')) {
        for (const [id, g] of this.compile) if (g.severity === 'warning') next.set(id, g);
      }
      this.compile = next;
      this.incoming = null;
    } else if (ok) {
      // success without a start marker: whatever was there is fixed (warnings stay unknown)
      for (const [id, g] of this.compile) if (g.severity === 'error') this.compile.delete(id);
    }
    const errors = [...this.compile.values()].filter((g) => g.severity === 'error');
    this.lastCompile = { ok: ok && !errors.length, at: now, live, errors: errors.length, warnings: this.compile.size - errors.length };
    this.revision++;
    return { ...this.lastCompile, errorItems: errors };
  }

  counts() {
    const c = { exception: 0, error: 0, warning: 0, compileError: 0, compileWarning: 0, crash: 0 };
    for (const g of this.groups.values()) {
      if (g.kind === 'exception') c.exception++;
      else if (g.kind === 'warning') c.warning++;
      else if (g.kind === 'crash') {
        c.crash++;
        c.error++;
      } else c.error++;
    }
    for (const g of this.compile.values()) {
      if (g.severity === 'error') c.compileError++;
      else c.compileWarning++;
    }
    return c;
  }

  /** All issues, compile errors first, then runtime issues by last seen (newest first). */
  list() {
    const compile = [...this.compile.values()].sort((a, b) => (a.severity === b.severity ? 0 : a.severity === 'error' ? -1 : 1));
    const runtime = [...this.groups.values()].reverse();
    return compile.concat(runtime);
  }

  get(id) {
    return this.groups.get(id) || this.compile.get(id) || null;
  }

  tail(n = 200) {
    return this.lines.slice(-Math.max(1, Math.min(n, this.maxLines)));
  }

  _evict() {
    // drop the oldest warnings first, then the oldest anything
    for (const [id, g] of this.groups) {
      if (g.kind === 'warning') {
        this.groups.delete(id);
        return;
      }
    }
    const first = this.groups.keys().next();
    if (!first.done) this.groups.delete(first.value);
  }
}

module.exports = { SourceStore, normalizeMessage, signatureOf, topUserFrame, locationOf };
