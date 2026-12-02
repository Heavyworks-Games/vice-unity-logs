'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Tailer } = require('../lib/tailer');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'unity-logs-tailer-'));
let n = 0;
const tmp = () => path.join(dir, `log${++n}.log`);

function collect(t) {
  const got = { lines: [], initial: [], resets: [] };
  t.on('lines', (lines, info) => {
    got.lines.push(...lines);
    got.initial.push(info.initial);
  });
  t.on('reset', (r) => got.resets.push(r.reason));
  return got;
}

test('reads the whole small file first (initial), then only appended lines', () => {
  const f = tmp();
  fs.writeFileSync(f, 'a\nb\n');
  const t = new Tailer(f);
  const got = collect(t);
  t.poll();
  assert.deepEqual(got.lines, ['a', 'b']);
  assert.deepEqual(got.initial, [true]);
  fs.appendFileSync(f, 'c\nd\n');
  t.poll();
  assert.deepEqual(got.lines, ['a', 'b', 'c', 'd']);
  assert.deepEqual(got.initial, [true, false]);
  assert.equal(t.poll(), 0); // nothing new
});

test('a big file starts at the last initialBytes and drops the cut-off line', () => {
  const f = tmp();
  const lines = Array.from({ length: 1000 }, (_, i) => `line ${String(i).padStart(4, '0')}`); // 10 bytes + \n
  fs.writeFileSync(f, lines.join('\n') + '\n');
  const t = new Tailer(f, { initialBytes: 105 });
  const got = collect(t);
  t.poll();
  assert.ok(got.lines.length <= 10 && got.lines.length >= 8);
  assert.equal(got.lines[got.lines.length - 1], 'line 0999');
  assert.ok(got.lines.every((l) => /^line \d{4}$/.test(l)), 'no partial first line');
});

test('keeps a partial line until it is complete (or the file is quiet long enough)', () => {
  const f = tmp();
  fs.writeFileSync(f, 'one\ntw');
  let clock = 1000;
  const t = new Tailer(f, { partialFlushMs: 500, now: () => clock });
  const got = collect(t);
  t.poll();
  assert.deepEqual(got.lines, ['one']);
  fs.appendFileSync(f, 'o\nthr');
  t.poll();
  assert.deepEqual(got.lines, ['one', 'two']);
  clock += 600;
  t.poll();
  assert.deepEqual(got.lines, ['one', 'two', 'thr']);
});

test('truncation (smaller file) resets and reads the new content', () => {
  const f = tmp();
  fs.writeFileSync(f, 'old 1\nold 2\nold 3\n');
  const t = new Tailer(f);
  const got = collect(t);
  t.poll();
  fs.writeFileSync(f, 'new\n');
  t.poll();
  assert.deepEqual(got.resets, ['truncated']);
  assert.deepEqual(got.lines.slice(-1), ['new']);
  assert.equal(got.initial[got.initial.length - 1], false);
});

test('a replaced file that is already larger is detected by its first bytes', () => {
  const f = tmp();
  fs.writeFileSync(f, 'Session A header\nx\n');
  const t = new Tailer(f);
  const got = collect(t);
  t.poll();
  // Unity restarts: Editor.log -> Editor-prev.log, a new Editor.log grows past our position before the next poll
  fs.renameSync(f, f + '.prev');
  fs.writeFileSync(f, 'Session B header\n' + 'y\n'.repeat(50));
  t.poll();
  assert.deepEqual(got.resets, ['replaced']);
  assert.equal(got.lines.filter((l) => l === 'y').length, 50);
  assert.ok(got.lines.includes('Session B header'));
});

test('a file that appears later is live, and reads are chunked by maxRead', () => {
  const f = tmp();
  const t = new Tailer(f, { maxRead: 8 });
  const got = collect(t);
  t.poll(); // missing
  fs.writeFileSync(f, 'abc\ndef\nghi\n');
  t.poll();
  t.poll();
  assert.deepEqual(got.lines, ['abc', 'def', 'ghi']);
  assert.ok(got.initial.every((x) => x === false));
});

test('reads while another handle keeps the file open for writing', () => {
  const f = tmp();
  const fd = fs.openSync(f, 'w');
  fs.writeSync(fd, 'held\n');
  const t = new Tailer(f);
  const got = collect(t);
  t.poll();
  fs.writeSync(fd, 'more\n');
  t.poll();
  fs.closeSync(fd);
  assert.deepEqual(got.lines, ['held', 'more']);
});

test('UTF-8 split across reads stays intact', () => {
  const f = tmp();
  const t = new Tailer(f, { maxRead: 3 });
  const got = collect(t);
  fs.writeFileSync(f, '');
  t.poll();
  fs.writeFileSync(f, 'şğü\n');
  for (let i = 0; i < 5; i++) t.poll();
  assert.deepEqual(got.lines, ['şğü']);
});
