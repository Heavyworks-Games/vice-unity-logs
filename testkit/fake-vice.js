'use strict';
// A stand-in for Vice's `vice` and `electron` modules, for tests and for testkit/run-real.js.
// install() makes require('vice') / require('electron') return them.

const path = require('path');
const Module = require('module');

function createFakeVice({ dataDir, moduleDir = path.join(__dirname, '..'), available = { 'agent-tools': true } } = {}) {
  const rec = {
    handlers: {},
    sent: [],
    cards: new Map(),
    cardLog: [],
    notifications: [],
    exports: {},
    listeners: {},
    calls: [],
    opened: [],
    terminals: [],
    clipboard: '',
    storage: {},
    uiOpen: false,
    sessions: {},
  };
  const vice = {
    moduleId: 'unity-logs',
    moduleDir,
    dataDir,
    viceVersion: '0.0.0-test',
    ui: {
      send: (ch, payload) => rec.sent.push([ch, payload]),
      open: async () => rec.opened.push('self'),
      isOpen: () => rec.uiOpen,
    },
    notify: async (title, body, opts) => rec.notifications.push({ title, body, opts }),
    storage: {
      get: (k, f) => (k in rec.storage ? JSON.parse(JSON.stringify(rec.storage[k])) : f),
      set: (k, v) => (rec.storage[k] = JSON.parse(JSON.stringify(v))),
      delete: (k) => delete rec.storage[k],
      all: () => JSON.parse(JSON.stringify(rec.storage)),
    },
    terminal: {
      open: async (o) => rec.terminals.push(o),
      run: async (o) => rec.terminals.push(o),
    },
    theme: { get: () => ({ id: 'test', dark: true, colors: {} }) },
    activity: {
      show: async (card) => {
        rec.cards.set(card.id, card);
        rec.cardLog.push(['show', card]);
        return card.id;
      },
      update: async (id, patch) => {
        if (rec.cards.has(id)) rec.cards.set(id, { ...rec.cards.get(id), ...patch });
        rec.cardLog.push(['update', id, patch]);
      },
      close: async (id) => {
        rec.cards.delete(id);
        rec.cardLog.push(['close', id]);
      },
    },
    workspace: {
      openPreview: async (p, line) => rec.opened.push(['preview', p, line]),
      openDiff: async (p) => rec.opened.push(['diff', p]),
    },
    sessions: {
      get: async (id) => rec.sessions[id] || null,
      focus: async () => {},
    },
    exports: { handle: (name, fn) => (rec.exports[name] = fn), remove: (name) => delete rec.exports[name] },
    modules: {
      isAvailable: (id) => !!available[id],
      call: async (...a) => {
        rec.calls.push(a);
        return { registered: [], rejected: [] };
      },
      open: async (id) => rec.opened.push(['module', id]),
      list: () => [],
      on: () => () => {},
    },
    agents: { claudeConfigDirs: async () => [''], viceExecutable: process.execPath },
    on: (ev, cb) => {
      (rec.listeners[ev] = rec.listeners[ev] || []).push(cb);
      return () => {};
    },
    off: () => {},
    log: (...a) => rec.logs && rec.logs.push(a),
  };
  const appListeners = {};
  const electron = {
    ipcMain: { handle: (ch, fn) => (rec.handlers[ch] = fn), on: () => {} },
    dialog: { showOpenDialog: async () => ({ canceled: true, filePaths: [] }) },
    shell: { openPath: async () => '', showItemInFolder: () => {}, openExternal: async () => {} },
    clipboard: { writeText: (t) => (rec.clipboard = t), readText: () => rec.clipboard },
    app: { on: (ev, cb) => ((appListeners[ev] = appListeners[ev] || []).push(cb)), getVersion: () => '0.1.0' },
  };
  rec.emit = (ev, ...args) => (rec.listeners[ev] || []).forEach((cb) => cb(...args));
  rec.quit = () => (appListeners['before-quit'] || []).forEach((cb) => cb());
  return { vice, electron, rec };
}

function install(fake) {
  const orig = Module._load;
  Module._load = function (request, parent, isMain) {
    if (request === 'vice') return fake.vice;
    if (request === 'electron') return fake.electron;
    return orig.call(this, request, parent, isMain);
  };
  return () => {
    Module._load = orig;
  };
}

module.exports = { createFakeVice, install };
