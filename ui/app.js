'use strict';
/* global window, document */
(() => {
  const vice = window.vice;
  const $ = (id) => document.getElementById(id);

  const CATS = [
    { id: 'exception', label: 'Exceptions', on: true },
    { id: 'error', label: 'Errors', on: true },
    { id: 'warning', label: 'Warnings', on: true },
    { id: 'compileError', label: 'Compile errors', on: true },
    { id: 'compileWarning', label: 'Compile warnings', on: false },
  ];
  const KIND_LABEL = { exception: 'Exception', error: 'Error', assert: 'Assertion', warning: 'Warning', crash: 'Crash', compile: 'Compiler' };
  const SOURCE_ORDER = ['editor', 'player', 'editor-prev', 'player-prev'];
  const SOURCE_SHORT = { editor: 'Editor', player: 'Player', 'editor-prev': 'Editor · prev', 'player-prev': 'Player · prev' };

  const ui = {
    state: null,
    projectId: null,
    kind: 'editor',
    filters: new Set(CATS.filter((c) => c.on).map((c) => c.id)),
    search: '',
    paused: false,
    pausedUpdates: 0,
    view: 'issues',
    issues: [],
    total: 0,
    source: null,
    open: new Set(),
    details: new Map(),
    rawSourceId: null,
    loading: false,
  };

  // ------------------------------------------------------------------------------ helpers

  async function call(method, body) {
    const r = await vice.invoke('api', method, body || {});
    if (r && r.error) throw new Error(r.error);
    return r ? r.data : null;
  }

  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

  function ago(ts) {
    if (!ts) return 'earlier';
    const s = Math.max(0, Math.round((Date.now() - ts) / 1000));
    if (s < 5) return 'just now';
    if (s < 60) return `${s}s ago`;
    const m = Math.round(s / 60);
    if (m < 60) return `${m}m ago`;
    const h = Math.round(m / 60);
    if (h < 24) return `${h}h ago`;
    return `${Math.round(h / 24)}d ago`;
  }

  function bytes(n) {
    if (!n) return '';
    if (n < 1024) return `${n} B`;
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(0)} KB`;
    return `${(n / 1024 / 1024).toFixed(1)} MB`;
  }

  let toastTimer = null;
  function toast(text, kind) {
    const t = $('toast');
    t.textContent = text;
    t.className = `toast ${kind || ''}`;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => t.classList.add('hidden'), 3600);
  }

  const catOf = (g) => {
    if (g.kind === 'compile') return g.severity === 'error' ? 'compileError' : 'compileWarning';
    if (g.kind === 'exception') return 'exception';
    if (g.kind === 'warning') return 'warning';
    return 'error'; // error, assert, crash
  };

  const project = () => (ui.state ? ui.state.projects.find((p) => p.id === ui.projectId) : null);
  const sourcesOf = (pid) => (ui.state ? ui.state.sources.filter((s) => s.projectId === pid) : []);
  const currentSource = () => (ui.state ? ui.state.sources.find((s) => s.id === `${ui.kind}:${ui.projectId}`) : null);
  const sourceId = () => `${ui.kind}:${ui.projectId}`;

  function totalIssues(c) {
    return c ? c.exception + c.error + c.compileError : 0;
  }

  // ------------------------------------------------------------------------------ rail

  function renderProjects() {
    const box = $('projects');
    if (!ui.state) return;
    const withLogs = [];
    const without = [];
    for (const p of ui.state.projects) {
      const srcs = sourcesOf(p.id);
      (srcs.some((s) => s.exists) ? withLogs : without).push({ p, srcs });
    }
    const row = ({ p, srcs }) => {
      const ed = srcs.find((s) => s.kind === 'editor');
      const pl = srcs.find((s) => s.kind === 'player');
      const live = srcs.some((s) => s.live);
      const badge = (s, letter, title) => {
        if (!s || !s.exists) return '';
        const n = s.counts ? totalIssues(s.counts) : null;
        const cls = n ? (s.counts.compileError ? 'bad compile' : 'bad') : n === 0 ? 'ok' : 'idle';
        return `<span class="pbadge ${cls}" title="${esc(title)}${n == null ? ' (not loaded)' : ''}">${letter}${n ? ` ${n}` : ''}</span>`;
      };
      return `<button class="proj ${p.id === ui.projectId ? 'sel' : ''} ${live ? 'is-live' : ''}" data-pid="${esc(p.id)}" title="${esc(p.path || p.title)}">
        <span class="proj-dot"></span>
        <span class="proj-name">${esc(p.title)}</span>
        <span class="proj-badges">${badge(ed, 'E', 'Editor log: errors + exceptions')}${badge(pl, 'P', 'Player log: errors + exceptions')}</span>
      </button>`;
    };
    let html = withLogs.map(row).join('');
    if (!withLogs.length) html += '<div class="rail-empty">No Unity logs yet. Open a project in Unity and it shows up here.</div>';
    if (without.length) {
      html += `<details class="nologs"><summary>No logs yet (${without.length})</summary>${without.map(row).join('')}</details>`;
    }
    box.innerHTML = html;
  }

  // ------------------------------------------------------------------------------ header

  function renderHeader() {
    const p = project();
    $('projTitle').textContent = p ? p.title : 'Unity Logs';
    const src = currentSource();
    const bits = [];
    if (src) {
      if (src.version) bits.push(`Unity ${src.version}`);
      if (src.exists) bits.push(`${bytes(src.size)} · written ${ago(src.mtime)}`);
      else bits.push('no log yet');
    }
    $('projSub').textContent = bits.join(' · ');
    $('live').classList.toggle('on', !!(src && src.live));

    const srcs = sourcesOf(ui.projectId).sort((a, b) => SOURCE_ORDER.indexOf(a.kind) - SOURCE_ORDER.indexOf(b.kind));
    $('sources').innerHTML = srcs
      .filter((s) => s.exists || s.kind === 'editor' || s.kind === 'player')
      .map((s) => {
        const n = s.counts ? totalIssues(s.counts) : 0;
        return `<button class="seg ${s.kind === ui.kind ? 'sel' : ''} ${s.exists ? '' : 'missing'}" data-kind="${s.kind}" title="${esc(s.file)}">
          ${SOURCE_SHORT[s.kind]}${n ? `<span class="segn">${n}</span>` : ''}</button>`;
      })
      .join('');

    $('pause').classList.toggle('active', ui.paused);
    $('pausedCount').classList.toggle('hidden', !(ui.paused && ui.pausedUpdates));
    $('pausedCount').textContent = ui.pausedUpdates > 99 ? '99+' : String(ui.pausedUpdates);
    $('rawToggle').classList.toggle('active', ui.view === 'raw');
  }

  function renderChips() {
    const c = (ui.source && ui.source.counts) || {};
    const n = { exception: c.exception || 0, error: c.error || 0, warning: c.warning || 0, compileError: c.compileError || 0, compileWarning: c.compileWarning || 0 };
    $('chips').innerHTML = CATS.map(
      (cat) => `<button class="chip c-${cat.id} ${ui.filters.has(cat.id) ? 'on' : ''} ${n[cat.id] ? '' : 'zero'}" data-cat="${cat.id}">
        <i></i>${cat.label}<b>${n[cat.id]}</b></button>`
    ).join('');
  }

  function renderBanner() {
    const b = $('banner');
    const lc = ui.source && ui.source.lastCompile;
    const c = (ui.source && ui.source.counts) || {};
    if (c.compileError) {
      b.className = 'banner bad';
      b.innerHTML = `<b>Scripts don't compile</b> · ${c.compileError} error${c.compileError === 1 ? '' : 's'}. Play mode and builds are blocked until they are fixed.`;
    } else if (lc && lc.ok && lc.live && Date.now() - lc.at < 15000) {
      b.className = 'banner good';
      b.innerHTML = `<b>Compiled</b> · ${lc.warnings ? `${lc.warnings} warnings` : 'no errors'}`;
    } else b.className = 'banner hidden';
  }

  // ------------------------------------------------------------------------------ issues

  function visibleIssues() {
    const q = ui.search.trim().toLowerCase();
    return ui.issues.filter((g) => {
      if (!ui.filters.has(catOf(g))) return false;
      if (!q) return true;
      return `${g.message}\n${g.detail}\n${g.location ? g.location.text : ''}\n${g.code}`.toLowerCase().includes(q);
    });
  }

  const ICONS = {
    exception: '<svg viewBox="0 0 16 16"><path d="M9 1.5 3.5 9H8l-1 5.5L12.5 7H8z" /></svg>',
    error: '<svg viewBox="0 0 16 16"><circle cx="8" cy="8" r="6.2" /><path d="M5.6 5.6l4.8 4.8M10.4 5.6l-4.8 4.8" class="cut" /></svg>',
    assert: '<svg viewBox="0 0 16 16"><path d="M8 1.8 14.6 13.6H1.4z" /><path d="M8 6v3.6M8 11.4v.2" class="cut" /></svg>',
    warning: '<svg viewBox="0 0 16 16"><path d="M8 1.8 14.6 13.6H1.4z" /><path d="M8 6v3.6M8 11.4v.2" class="cut" /></svg>',
    crash: '<svg viewBox="0 0 16 16"><path d="M8 1.5c3.3 0 5.5 2.2 5.5 5.2 0 1.9-1 3.2-2.3 3.9V13H5v-2.4C3.6 9.9 2.5 8.6 2.5 6.7 2.5 3.7 4.7 1.5 8 1.5z" /><circle cx="5.9" cy="6.9" r="1.1" class="hole" /><circle cx="10.1" cy="6.9" r="1.1" class="hole" /></svg>',
    compile: '<svg viewBox="0 0 16 16"><path d="M5.5 4 1.8 8l3.7 4M10.5 4l3.7 4-3.7 4" class="line" /></svg>',
  };

  function issueRow(g) {
    const isOpen = ui.open.has(g.id);
    const kindCls = g.kind === 'compile' ? `compile ${g.severity}` : g.kind;
    const loc = g.location
      ? g.location.openable
        ? `<a class="loc" data-file="${esc(g.location.file)}" data-line="${g.location.line}" title="Open in Vice">${esc(g.location.text)}</a>`
        : `<span class="loc dead" title="Not on this computer">${esc(g.location.text)}</span>`
      : g.where
        ? `<span class="loc dead">${esc(g.where)}</span>`
        : '';
    const label = g.kind === 'compile' ? `${g.code}` : g.exceptionType || KIND_LABEL[g.kind] || g.kind;
    const when = g.lastSeen || g.firstSeen;
    return `<article class="issue k-${kindCls} ${isOpen ? 'open' : ''} ${g.lastSeen && Date.now() - g.lastSeen < 6000 ? 'fresh' : ''}" data-id="${esc(g.id)}">
      <div class="row">
        <span class="ico">${ICONS[g.kind] || ICONS.error}</span>
        <div class="txt">
          <div class="msg">${esc(g.kind === 'compile' ? g.message : g.message || g.detail)}</div>
          <div class="meta"><span class="tag">${esc(label)}</span>${loc}${when ? `<span class="when">${ago(when)}</span>` : ''}</div>
        </div>
        ${g.count > 1 ? `<span class="count" title="${g.count} times">×${g.count > 9999 ? '9999+' : g.count}</span>` : ''}
      </div>
      ${isOpen ? detailHtml(g) : ''}
    </article>`;
  }

  function detailHtml(g) {
    const d = ui.details.get(g.id);
    const full = (d && d.detail) || g.detail || g.message;
    let frames = '';
    if (d && d.frames && d.frames.length) {
      const shown = d.frames.filter((f) => !f.logging);
      const user = shown.filter((f) => !f.engine);
      const engineCount = shown.length - user.length;
      frames = `<ol class="frames ${ui.showEngine && ui.showEngine.has(g.id) ? 'all' : ''}">${shown
        .map(
          (f) => `<li class="${f.engine ? 'engine' : 'user'}">
          <span class="fm">${esc(f.method || f.text)}</span>
          ${f.file ? (f.openable ? `<a class="loc" data-file="${esc(f.file)}" data-line="${f.line}">${esc(f.rel)}:${f.line}</a>` : `<span class="loc dead">${esc(f.rel || f.file)}:${f.line}</span>`) : ''}
        </li>`
        )
        .join('')}</ol>
        ${engineCount ? `<button class="link toggle-engine" data-id="${esc(g.id)}">${ui.showEngine && ui.showEngine.has(g.id) ? 'Hide' : 'Show'} ${engineCount} Unity / .NET frame${engineCount === 1 ? '' : 's'}</button>` : ''}
        ${d.moreFrames ? `<div class="more">+${d.moreFrames} more frames in the log</div>` : ''}`;
    } else if (!d && g.kind !== 'compile') frames = '<div class="more">Loading stack…</div>';
    const trailer = d && d.trailer ? `<div class="more">${d.trailer.native ? 'Native' : 'Logged at'}: ${esc(d.trailer.file)}:${d.trailer.line}</div>` : '';
    const canOpen = g.location && g.location.openable;
    return `<div class="detail">
      <pre class="full">${esc(full)}</pre>
      ${frames}${trailer}
      <div class="btns">
        ${canOpen ? `<button class="btn" data-act="open">Open file</button>` : ''}
        <button class="btn" data-act="copy">Copy for agent</button>
        ${project() && project().path ? `<button class="btn primary" data-act="ask">Ask Claude to fix</button>` : ''}
      </div>
    </div>`;
  }

  function renderList() {
    const list = $('list');
    const items = visibleIssues();
    const src = currentSource();
    if (!ui.state) {
      list.innerHTML = '';
      return;
    }
    if (!ui.projectId) {
      list.innerHTML = emptyHtml('Pick a project', 'Projects come from Unity Hub, from the Editor log, and from folders you add.');
      return;
    }
    if (src && !src.exists) {
      const what = ui.kind.startsWith('player') ? 'Run a build of this game (or press Play in a development build) and its Player.log appears here.' : 'Open this project in the Unity Editor.';
      list.innerHTML = emptyHtml('No log yet', `${what}<br><code>${esc(src.file)}</code>`);
      return;
    }
    if (!items.length) {
      const hidden = ui.issues.length - items.length;
      list.innerHTML = emptyHtml(
        ui.issues.length ? 'Nothing matches' : 'All quiet',
        ui.issues.length ? `${hidden} issue${hidden === 1 ? ' is' : 's are'} hidden by the filters.` : 'No errors, exceptions or warnings in this log.'
      );
      return;
    }
    const scroll = list.scrollTop;
    list.innerHTML = items.map(issueRow).join('') + (ui.total > ui.issues.length ? `<div class="more pad">+${ui.total - ui.issues.length} older issues not shown</div>` : '');
    list.scrollTop = scroll;
  }

  function emptyHtml(title, body) {
    return `<div class="empty"><div class="empty-art"><svg viewBox="0 0 48 48"><rect x="7" y="9" width="34" height="30" rx="5" /><path d="M14 19h14M14 25h20M14 31h10" /></svg></div><h2>${esc(title)}</h2><p>${body}</p></div>`;
  }

  // ------------------------------------------------------------------------------ data flow

  let reloadTimer = null;
  function scheduleReload(delay = 80) {
    clearTimeout(reloadTimer);
    reloadTimer = setTimeout(reload, delay);
  }

  async function reload() {
    if (!ui.projectId) {
      renderAll();
      return;
    }
    const id = sourceId();
    try {
      const r = await call('issues', { sourceId: id });
      if (id !== sourceId()) return;
      ui.issues = r.issues;
      ui.total = r.total;
      ui.source = r.source;
      // refresh details of open issues
      for (const gid of [...ui.open]) {
        if (!ui.issues.some((g) => g.id === gid)) {
          ui.open.delete(gid);
          ui.details.delete(gid);
        } else loadDetail(gid, true);
      }
    } catch (err) {
      ui.issues = [];
      ui.source = null;
      if (!/not available/.test(err.message)) toast(err.message, 'bad');
    }
    renderAll();
  }

  async function loadDetail(id, silent) {
    try {
      const d = await call('issue', { sourceId: sourceId(), id });
      ui.details.set(id, d);
      renderList();
    } catch (err) {
      if (!silent) toast(err.message, 'bad');
    }
  }

  function renderAll() {
    renderProjects();
    renderHeader();
    renderChips();
    renderBanner();
    if (ui.view === 'issues') renderList();
  }

  async function selectSource(pid, kind) {
    ui.projectId = pid;
    ui.kind = kind || ui.kind;
    const srcs = sourcesOf(pid);
    if (!srcs.some((s) => s.kind === ui.kind)) ui.kind = 'editor';
    // prefer a log that exists
    const cur = srcs.find((s) => s.kind === ui.kind);
    if (cur && !cur.exists) {
      const other = srcs.find((s) => s.exists && (s.kind === 'editor' || s.kind === 'player'));
      if (other && !kind) ui.kind = other.kind;
    }
    ui.open.clear();
    ui.details.clear();
    ui.issues = [];
    ui.source = null;
    await call('select', { sourceId: sourceId() }).catch(() => {});
    renderAll();
    await reload();
    if (ui.view === 'raw') loadRaw();
  }

  // ------------------------------------------------------------------------------ raw view

  const RAW_MAX = 3000;
  function rawClass(line) {
    if (/^\s*$/.test(line)) return 'blank';
    if (/\b(error CS|error [A-Z]+\d)|Exception\b|^Crash!!!|Error\b/.test(line)) return 'r-err';
    if (/warning [A-Z]+\d|Warning\b/.test(line)) return 'r-warn';
    if (/^(UnityEngine|UnityEditor|System)\.|^\s+at |^\(Filename:|^\[.* line \d+\]$/.test(line)) return 'r-frame';
    if (/^\*\*\* Tundra build success|successfully reloaded/.test(line)) return 'r-good';
    return '';
  }
  function appendRaw(lines) {
    const box = $('rawLines');
    const raw = $('raw');
    const atBottom = raw.scrollHeight - raw.scrollTop - raw.clientHeight < 40;
    const frag = document.createDocumentFragment();
    for (const l of lines) {
      const div = document.createElement('div');
      div.className = rawClass(l);
      div.textContent = l || ' ';
      frag.appendChild(div);
    }
    box.appendChild(frag);
    while (box.childElementCount > RAW_MAX) box.removeChild(box.firstChild);
    if (atBottom) raw.scrollTop = raw.scrollHeight;
  }
  async function loadRaw() {
    $('rawLines').innerHTML = '';
    ui.rawSourceId = sourceId();
    try {
      const r = await call('tail', { sourceId: ui.rawSourceId, lines: 1500 });
      appendRaw(r.lines);
      $('raw').scrollTop = $('raw').scrollHeight;
    } catch (err) {
      appendRaw([`(${err.message})`]);
    }
  }

  function setView(v) {
    ui.view = v;
    $('raw').classList.toggle('hidden', v !== 'raw');
    $('list').classList.toggle('hidden', v !== 'issues');
    $('chips').classList.toggle('dim', v === 'raw');
    if (v === 'raw') loadRaw();
    else renderList();
    renderHeader();
  }

  // ------------------------------------------------------------------------------ events

  $('projects').addEventListener('click', (e) => {
    const b = e.target.closest('.proj');
    if (b) selectSource(b.dataset.pid);
  });
  $('sources').addEventListener('click', (e) => {
    const b = e.target.closest('.seg');
    if (b) selectSource(ui.projectId, b.dataset.kind);
  });
  $('chips').addEventListener('click', (e) => {
    const b = e.target.closest('.chip');
    if (!b) return;
    const id = b.dataset.cat;
    if (e.ctrlKey || e.metaKey) {
      // Ctrl+click: only this one
      ui.filters = new Set([id]);
    } else if (ui.filters.has(id)) ui.filters.delete(id);
    else ui.filters.add(id);
    renderChips();
    renderList();
  });
  $('search').addEventListener('input', (e) => {
    ui.search = e.target.value;
    renderList();
  });

  $('list').addEventListener('click', async (e) => {
    const loc = e.target.closest('a.loc');
    if (loc) {
      e.stopPropagation();
      try {
        await call('openFile', { sourceId: sourceId(), file: loc.dataset.file, line: Number(loc.dataset.line) });
      } catch (err) {
        toast(err.message, 'bad');
      }
      return;
    }
    const tog = e.target.closest('.toggle-engine');
    if (tog) {
      ui.showEngine = ui.showEngine || new Set();
      const id = tog.dataset.id;
      if (ui.showEngine.has(id)) ui.showEngine.delete(id);
      else ui.showEngine.add(id);
      renderList();
      return;
    }
    const btn = e.target.closest('[data-act]');
    const art = e.target.closest('.issue');
    if (!art) return;
    const id = art.dataset.id;
    const g = ui.issues.find((x) => x.id === id);
    if (btn && g) {
      e.stopPropagation();
      try {
        if (btn.dataset.act === 'open') await call('openFile', { sourceId: sourceId(), file: g.location.file, line: g.location.line });
        else if (btn.dataset.act === 'copy') {
          await call('copyForAgent', { sourceId: sourceId(), id });
          toast('Copied as Markdown, ready to paste into an agent.');
        } else if (btn.dataset.act === 'ask') {
          await call('askAgent', { sourceId: sourceId(), id });
          toast('Claude is starting in the project folder. The prompt is on your clipboard: paste it with Ctrl+V.', 'good');
        }
      } catch (err) {
        toast(err.message, 'bad');
      }
      return;
    }
    if (e.target.closest('.detail')) return; // selecting text in the detail
    if (ui.open.has(id)) ui.open.delete(id);
    else {
      ui.open.add(id);
      if (!ui.details.has(id)) loadDetail(id);
    }
    renderList();
  });

  $('pause').addEventListener('click', () => {
    ui.paused = !ui.paused;
    if (!ui.paused) {
      ui.pausedUpdates = 0;
      reload();
    }
    renderHeader();
  });
  $('rawToggle').addEventListener('click', () => setView(ui.view === 'raw' ? 'issues' : 'raw'));
  $('clear').addEventListener('click', async () => {
    if (!ui.projectId) return;
    await call('clear', { sourceId: sourceId() }).catch((err) => toast(err.message, 'bad'));
    ui.open.clear();
    ui.details.clear();
    reload();
  });
  $('addProject').addEventListener('click', async () => {
    try {
      const r = await call('addProject');
      if (r.added) {
        ui.state = await call('state');
        selectSource(r.id);
      }
    } catch (err) {
      toast(err.message, 'bad');
    }
  });

  // settings menu
  const menu = $('menu');
  $('menuBtn').addEventListener('click', (e) => {
    e.stopPropagation();
    const r = $('menuBtn').getBoundingClientRect();
    menu.style.top = `${r.bottom + 6}px`;
    menu.style.right = `${window.innerWidth - r.right}px`;
    const s = ui.state ? ui.state.settings : {};
    $('setNotify').checked = !!s.notifyExceptions;
    $('setCard').checked = s.compileCard !== false;
    $('setCard').disabled = !(ui.state && ui.state.features.activity);
    $('openUnity').classList.toggle('hidden', !(ui.state && ui.state.features.unity));
    const p = project();
    $('removeProject').classList.toggle('hidden', !(p && p.source === 'added'));
    const src = currentSource();
    $('menuPath').textContent = src ? src.file : '';
    menu.classList.toggle('hidden');
  });
  document.addEventListener('click', (e) => {
    if (!menu.contains(e.target)) menu.classList.add('hidden');
  });
  $('setNotify').addEventListener('change', (e) => call('saveSettings', { notifyExceptions: e.target.checked }));
  $('setCard').addEventListener('change', (e) => call('saveSettings', { compileCard: e.target.checked }));
  $('reveal').addEventListener('click', () => call('reveal', { sourceId: sourceId() }).catch((err) => toast(err.message, 'bad')));
  $('refresh').addEventListener('click', async () => {
    ui.state = await call('refresh');
    menu.classList.add('hidden');
    renderAll();
  });
  $('openUnity').addEventListener('click', () => call('openUnity').catch((err) => toast(err.message, 'bad')));
  $('removeProject').addEventListener('click', async () => {
    await call('removeProject', { id: ui.projectId });
    menu.classList.add('hidden');
    ui.state = await call('state');
    ui.projectId = null;
    pickDefault();
  });

  document.addEventListener('keydown', (e) => {
    if (e.target.tagName === 'INPUT') {
      if (e.key === 'Escape') {
        e.target.value = '';
        ui.search = '';
        e.target.blur();
        renderList();
      }
      return;
    }
    if (e.key === '/') {
      e.preventDefault();
      $('search').focus();
    } else if (e.key === 'r' || e.key === 'R') setView(ui.view === 'raw' ? 'issues' : 'raw');
    else if (e.key === 'p' || e.key === 'P') $('pause').click();
    else if (e.key === 'Escape') {
      ui.open.clear();
      renderList();
    }
  });

  // pushed by the backend
  vice.on('state', (s) => {
    const before = ui.state;
    ui.state = s;
    if (!ui.projectId || !s.projects.some((p) => p.id === ui.projectId)) {
      if (!before || !ui.projectId) pickDefault();
    }
    renderProjects();
    renderHeader();
  });
  vice.on('changed', (ids) => {
    if (!ids.includes(sourceId())) return;
    if (ui.paused) {
      ui.pausedUpdates++;
      renderHeader();
      return;
    }
    scheduleReload();
  });
  vice.on('lines', ({ sourceId: id, lines }) => {
    if (ui.view === 'raw' && id === ui.rawSourceId && !ui.paused) appendRaw(lines);
  });
  vice.on('reset', (id) => {
    if (id !== sourceId()) return;
    ui.open.clear();
    ui.details.clear();
    if (ui.view === 'raw') loadRaw();
    scheduleReload(10);
  });
  vice.on('select', (id) => {
    const i = id.indexOf(':');
    selectSource(id.slice(i + 1), id.slice(0, i));
  });

  function pickDefault() {
    if (!ui.state) return;
    const withIssues = ui.state.projects.find((p) => sourcesOf(p.id).some((s) => s.exists));
    const p = withIssues || ui.state.projects[0];
    if (p) selectSource(p.id);
    else renderAll();
  }

  // tick relative times / the compile banner
  setInterval(() => {
    if (ui.view === 'issues' && !ui.paused && document.visibilityState === 'visible') {
      renderHeader();
      renderBanner();
    }
  }, 15000);

  (async function start() {
    try {
      ui.state = await call('state');
    } catch (err) {
      toast(err.message, 'bad');
      return;
    }
    if (ui.state.selectRequest) {
      const id = ui.state.selectRequest;
      const i = id.indexOf(':');
      selectSource(id.slice(i + 1), id.slice(0, i));
    } else pickDefault();
  })();
})();
