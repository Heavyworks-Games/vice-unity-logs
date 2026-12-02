'use strict';
// backend.js with a fake `vice` / `electron`, a fake Unity Hub, a project with a Unity 6.6
// project-relative Editor.log, and a Player.log in a fake LocalLow.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createFakeVice, install } = require('../testkit/fake-vice');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'unity-logs-backend-'));
process.env.APPDATA = path.join(root, 'Roaming');
process.env.LOCALAPPDATA = path.join(root, 'Local');
process.env.USERPROFILE = root;
process.env.VICE_UNITY_LOGS_FAST = '1';

const write = (f, c) => {
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, c);
};
const fixture = (n) => fs.readFileSync(path.join(__dirname, 'fixtures', n), 'utf8');

const project = path.join(root, 'Projects', 'Food Truck');
fs.mkdirSync(path.join(project, 'Assets', 'Scripts'), { recursive: true });
write(path.join(project, 'ProjectSettings', 'ProjectVersion.txt'), 'm_EditorVersion: 6000.6.7f1\n');
write(path.join(project, 'ProjectSettings', 'ProjectSettings.asset'), 'PlayerSettings:\n  companyName: HeavyWorks\n  productName: Food Truck\n');
write(path.join(project, 'Assets', 'Scripts', 'Player.cs'), 'class Player {}\n');
write(path.join(process.env.APPDATA, 'UnityHub', 'projects-v1.json'), JSON.stringify({ data: { [project]: { title: 'Food Truck', path: project } } }));
const editorLog = path.join(project, 'Logs', 'Editor.log');
write(editorLog, fixture('editor-project.log'));
const playerLog = path.join(root, 'AppData', 'LocalLow', 'HeavyWorks', 'Food Truck', 'Player.log');
write(playerLog, fixture('player.log'));

const fake = createFakeVice({ dataDir: path.join(root, 'data') });
const { rec } = fake;
install(fake);
const backend = require('../backend');

const api = async (method, body) => {
  const r = await rec.handlers.api({}, method, body);
  if (r.error) throw new Error(r.error);
  return r.data;
};
const agent = (name, args = {}, meta = {}) => rec.exports[`tool:${name}`]({ from: 'agent-tools' }, args, meta);
const waitFor = async (fn, ms = 5000) => {
  const t0 = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - t0 > ms) throw new Error('timeout');
    await new Promise((r) => setTimeout(r, 20));
  }
};

test.after(() => rec.quit());

test('registers two tools with Agent Tools', async () => {
  await waitFor(() => rec.calls.find((c) => c[1] === 'registerTools'));
  const [id, name, [specs]] = rec.calls.find((c) => c[1] === 'registerTools');
  assert.equal(id, 'agent-tools');
  assert.equal(name, 'registerTools');
  assert.deepEqual(specs.map((s) => s.name), ['errors', 'tail']);
  for (const s of specs) assert.ok(s.description.length < 220, 'short descriptions (token cost)');
});

test('state lists the project and its sources, loaded from the start of recent logs', async () => {
  const s = await api('state');
  const p = s.projects.find((x) => x.title === 'Food Truck');
  assert.ok(p);
  const ed = s.sources.find((x) => x.id === `editor:${p.id}`);
  assert.equal(ed.loaded, true);
  assert.equal(ed.counts.exception, 2);
  assert.equal(ed.counts.compileError, 0);
  // reading what is already in the file is not "Unity is writing now"
  assert.equal(ed.live, false);
  assert.equal(ed.lastCompile.live, false);
  assert.equal(rec.cards.size, 0);
  const pl = s.sources.find((x) => x.id === `player:${p.id}`);
  assert.equal(pl.counts.crash, 1);
  assert.equal(s.settings.notifyExceptions, false);
  assert.equal(s.features.agentTools, true);
});

test('errors tool: grouped issues with project-relative locations; warnings only when asked', async () => {
  const r = await agent('errors', { project: 'food' });
  assert.equal(r.project, 'Food Truck');
  assert.equal(r.log, 'Editor');
  const nre = r.issues.find((i) => i.message.startsWith('NullReferenceException'));
  assert.equal(nre.at, 'Assets/Scripts/Player.cs:42');
  assert.equal(nre.count, 2);
  assert.ok(!r.issues.some((i) => i.kind === 'warning' || i.kind === 'compile-warning'));
  const w = await agent('errors', { project: 'Food Truck', kinds: ['warning', 'compile'] });
  assert.ok(w.issues.some((i) => i.kind === 'compile-warning'));
  assert.ok(w.issues.some((i) => i.kind === 'warning'));
  const pl = await agent('errors', { project: 'Food Truck', source: 'player' });
  assert.ok(pl.issues.some((i) => i.kind === 'crash'));
  await assert.rejects(agent('errors', { project: 'Nope' }), /Unknown Unity project "Nope"/);
});

test("errors tool defaults to the project of the agent's folder", async () => {
  rec.sessions.s1 = { id: 's1', cwd: path.join(project, 'Assets'), title: 'claude', tool: 'claude', status: 'running' };
  const r = await agent('errors', {}, { sessionId: 's1' });
  assert.equal(r.project, 'Food Truck');
});

test('tools are only for Agent Tools; the issues export is for any module', async () => {
  await assert.rejects(rec.exports['tool:errors']({ from: 'evil' }, {}, {}), /only for Agent Tools/);
  const r = await rec.exports.issues({ from: 'build-pipeline' }, { project: 'Food Truck' });
  assert.ok(r.issues.length > 0);
  const t = await agent('tail', { project: 'Food Truck', lines: 3 });
  assert.equal(t.lines.split('\n').length, 3);
});

test('tab API: issues, details with openable frames, open file, copy and ask agent', async () => {
  const s = await api('state');
  const p = s.projects.find((x) => x.title === 'Food Truck');
  const sourceId = `editor:${p.id}`;
  await api('select', { sourceId });
  const list = await api('issues', { sourceId });
  const nre = list.issues.find((i) => i.exceptionType === 'NullReferenceException');
  assert.equal(nre.location.openable, true);
  assert.equal(nre.location.text, 'Assets/Scripts/Player.cs:42');
  const detail = await api('issue', { sourceId, id: nre.id });
  assert.equal(detail.frames[0].openable, true);
  await api('openFile', { sourceId, file: nre.location.file, line: 42 });
  assert.deepEqual(rec.opened.at(-1), ['preview', path.join(project, 'Assets', 'Scripts', 'Player.cs'), 42]);
  const md = await api('copyForAgent', { sourceId, id: nre.id });
  assert.match(md.text, /\*\*Unity exception\*\* in Food Truck, Editor log, seen 2×/);
  assert.equal(rec.clipboard, md.text);
  await api('askAgent', { sourceId, id: nre.id });
  assert.deepEqual(rec.terminals.at(-1), { tool: 'claude', cwd: project });
  assert.match(rec.clipboard, /^Fix this Unity issue/);
  await assert.rejects(api('openFile', { sourceId, file: 'Assets/Nope.cs', line: 1 }), /File not found/);
});

test('live: a failed compilation shows an activity card, the next good one closes it', async () => {
  fs.appendFileSync(
    editorLog,
    '[ScriptCompilation] Requested script compilation because: AssetDatabase observed changes in script compilation related files\n' +
      "Assets\\Scripts\\Player.cs(3,9): error CS0246: The type or namespace name 'Foo' could not be found\n" +
      '*** Tundra build failed (1.00 seconds), 1 items updated, 10 evaluated\n'
  );
  const card = await waitFor(() => [...rec.cards.values()].find((c) => c.id.startsWith('compile-')));
  assert.equal(card.status, 'error');
  assert.match(card.subtitle, /Food Truck · 1 compile error$/);
  assert.equal(card.items[0].label, 'Player.cs:3');
  assert.deepEqual(card.actions.map((a) => a.id), ['open']);
  // "Show in Unity Logs" opens the tab and selects the log
  rec.emit('activity-action', { cardId: card.id, actionId: 'open' });
  assert.equal(rec.opened.at(-1), 'self');
  assert.equal(rec.sent.filter(([ch]) => ch === 'select').length, 1);

  fs.appendFileSync(editorLog, '[ScriptCompilation] Requested script compilation because: x\n*** Tundra build success (1.00 seconds), 1 items updated, 10 evaluated\n');
  await waitFor(() => rec.cardLog.some(([op, , patch]) => op === 'update' && patch && patch.status === 'done'));
  await waitFor(() => rec.cardLog.some(([op]) => op === 'close'));
});

test('live: new exceptions notify only when switched on', async () => {
  const s = await api('state');
  const p = s.projects.find((x) => x.title === 'Food Truck');
  fs.appendFileSync(editorLog, 'ArgumentException: first\nFoodTruck.A:B () (at Assets/Scripts/Player.cs:1)\n\n');
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(rec.notifications.length, 0);
  await api('saveSettings', { notifyExceptions: true });
  fs.appendFileSync(editorLog, 'KeyNotFoundException: The given key was not present\nFoodTruck.Shop:Buy () (at Assets/Scripts/Player.cs:2)\n\n');
  const n = await waitFor(() => rec.notifications[0]);
  assert.equal(n.title, 'Unity: KeyNotFoundException');
  assert.match(n.body, /Assets\/Scripts\/Player\.cs:2/);
  // the same exception again is not new
  fs.appendFileSync(editorLog, 'KeyNotFoundException: The given key was not present\nFoodTruck.Shop:Buy () (at Assets/Scripts/Player.cs:2)\n\n');
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(rec.notifications.length, 1);
  const list = await api('issues', { sourceId: `editor:${p.id}` });
  assert.equal(list.issues.find((i) => i.exceptionType === 'KeyNotFoundException').count, 2);
});

test('Unity restarts: the log is replaced and the old issues go away', async () => {
  const s = await api('state');
  const p = s.projects.find((x) => x.title === 'Food Truck');
  const sourceId = `editor:${p.id}`;
  fs.renameSync(editorLog, editorLog.replace('Editor.log', 'Editor-prev.log'));
  write(editorLog, 'Fresh session header\n' + 'NullReferenceException: new session\nFoodTruck.X:Y () (at Assets/Scripts/Player.cs:9)\n\n');
  await waitFor(async () => {
    const l = await api('issues', { sourceId });
    return l.issues.length === 1 && l.issues[0].message === 'NullReferenceException: new session';
  });
  // the previous session is still readable
  await waitFor(async () => (await api('refresh')).sources.find((x) => x.id === `editor-prev:${p.id}` && x.exists));
  const prev = await api('issues', { sourceId: `editor-prev:${p.id}` });
  assert.ok(prev.issues.some((i) => i.exceptionType === 'KeyNotFoundException'));
});

test('the tab gets pushed state and live raw lines of the selected log', async () => {
  const s = await api('state');
  const p = s.projects.find((x) => x.title === 'Food Truck');
  rec.uiOpen = true;
  await api('select', { sourceId: `editor:${p.id}` });
  rec.sent.length = 0;
  fs.appendFileSync(editorLog, 'hello from unity\n');
  const lines = await waitFor(() => rec.sent.find(([ch, d]) => ch === 'lines' && d.lines.includes('hello from unity')));
  assert.ok(lines);
  assert.ok(rec.sent.some(([ch]) => ch === 'state'));
  rec.uiOpen = false;
  assert.ok(backend.TOOLS.length === 2);
});
