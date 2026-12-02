'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { LogParser } = require('../lib/parse');
const { SourceStore, normalizeMessage, signatureOf } = require('../lib/store');

function feed(store, text, live = false) {
  const p = new LogParser();
  const ev = p.push(text.split(/\r?\n/)).concat(p.flush());
  for (const e of ev) {
    if (e.type === 'entry') store.addEntry(e.entry, { live });
    else if (e.type === 'compile') store.addCompile(e.item, { live });
    else if (e.type === 'compile-start') store.compileStart();
    else if (e.type === 'compile-end') store.compileEnd(e.ok);
  }
  return store;
}

const nre = (msg, file = 'Assets/A.cs', method = 'Game.A:Update') => ({
  kind: 'exception',
  severity: 'error',
  message: msg,
  detail: msg,
  frames: [{ text: `${method} () (at ${file}:10)`, method, file, line: 10, engine: false, logging: false }],
});

test('normalizeMessage strips numbers, guids, hashes and addresses', () => {
  assert.equal(normalizeMessage('Index 12 out of range 0x00007FFC at 3.5s'), 'Index # out of range <addr> at #s');
  assert.equal(normalizeMessage('GUID 0dcc4773-f6f5-4aca-b1c0-3f3ab4db6b32 x'), 'GUID <guid> x');
});

test('identical issues group; different top frames do not', () => {
  const s = new SourceStore();
  s.addEntry(nre('NullReferenceException: Object reference not set (id 4)'));
  const r = s.addEntry(nre('NullReferenceException: Object reference not set (id 9)'));
  assert.equal(r.isNew, false);
  assert.equal(r.group.count, 2);
  const other = s.addEntry(nre('NullReferenceException: Object reference not set (id 4)', 'Assets/B.cs', 'Game.B:Update'));
  assert.equal(other.isNew, true);
  assert.equal(s.counts().exception, 2);
  assert.equal(signatureOf(nre('x 1')), signatureOf(nre('x 2')));
});

test('log lines are not issues; live entries get timestamps', () => {
  const s = new SourceStore();
  assert.equal(s.addEntry({ kind: 'log', message: 'hi', frames: [] }), null);
  const r = s.addEntry(nre('Boom'), { live: true, now: 1234 });
  assert.equal(r.group.firstSeen, 1234);
  assert.equal(r.group.live, true);
  assert.equal(s.addEntry(nre('Other')).group.firstSeen, null);
});

test('fixture: compile errors of a failed build are cleared by the next successful one; warnings stay', () => {
  const text = fs.readFileSync(path.join(__dirname, 'fixtures', 'editor-project.log'), 'utf8');
  const s = feed(new SourceStore(), text);
  const c = s.counts();
  assert.equal(c.compileError, 0);
  assert.equal(c.compileWarning, 2);
  assert.equal(s.lastCompile.ok, true);
  assert.equal(c.exception, 2); // NRE (x2 grouped) + InvalidOperationException
  assert.equal(c.warning, 2); // GameAssetID (grouped by guid) + LODGroup
  assert.equal(c.error, 3); // Odin, MCP, assertion
  const nreGroup = s.list().find((g) => g.exceptionType === 'NullReferenceException');
  assert.equal(nreGroup.count, 2);
  assert.deepEqual(nreGroup.location, { file: 'Assets/Scripts/Player.cs', line: 42 });
});

test('compile cycles', () => {
  const s = new SourceStore();
  const item = (sev, code, line) => ({ kind: 'compile', severity: sev, file: 'Assets\\A.cs', line, col: 1, code, message: 'm' });
  // failed compilation: errors show up when it ends, not before
  s.compileStart();
  s.addCompile(item('error', 'CS0103', 5));
  s.addCompile(item('warning', 'CS0618', 6));
  assert.equal(s.counts().compileError, 0);
  let r = s.compileEnd(false);
  assert.equal(r.errors, 1);
  assert.equal(r.errorItems[0].code, 'CS0103');
  assert.equal(s.counts().compileWarning, 1);
  // success with no output: error gone, warning kept
  s.compileStart();
  r = s.compileEnd(true);
  assert.deepEqual([r.ok, r.errors, r.warnings], [true, 0, 1]);
  // success with new warnings: they replace the old ones
  s.compileStart();
  s.addCompile(item('warning', 'CS0414', 9));
  s.compileEnd(true);
  assert.deepEqual(
    s.list().map((g) => g.code),
    ['CS0414']
  );
  // messages without a start marker (batch logs) are current at once
  const b = new SourceStore();
  b.addCompile(item('error', 'CS1002', 1));
  assert.equal(b.counts().compileError, 1);
  b.compileEnd(true);
  assert.equal(b.counts().compileError, 0);
});

test('list order: compile errors first, then newest runtime issue first', () => {
  const s = new SourceStore();
  s.addEntry(nre('first'));
  s.addEntry(nre('second', 'Assets/B.cs', 'B:X'));
  s.addCompile({ kind: 'compile', severity: 'error', file: 'A.cs', line: 1, col: 1, code: 'CS1', message: 'x' });
  s.addEntry(nre('first')); // seen again -> newest
  assert.deepEqual(
    s.list().map((g) => g.kind === 'compile' ? 'compile' : g.message),
    ['compile', 'first', 'second']
  );
});

test('full store evicts warnings first and caps raw lines', () => {
  const s = new SourceStore({ maxGroups: 3, maxLines: 5 });
  s.addEntry({ kind: 'warning', severity: 'warning', message: 'w', detail: 'w', frames: [] });
  s.addEntry(nre('a'));
  s.addEntry(nre('b', 'Assets/B.cs', 'B:X'));
  s.addEntry(nre('c', 'Assets/C.cs', 'C:X'));
  assert.equal(s.counts().warning, 0);
  assert.equal(s.groups.size, 3);
  s.addLines(['1', '2', '3', '4', '5', '6', '7']);
  assert.deepEqual(s.tail(10), ['3', '4', '5', '6', '7']);
  assert.equal(s.lineSeq, 7);
});
