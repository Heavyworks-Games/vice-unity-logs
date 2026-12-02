'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { LogParser, parseFrame, scanHeader, COMPILE_RE } = require('../lib/parse');

const fixture = (name) => fs.readFileSync(path.join(__dirname, 'fixtures', name), 'utf8');

function parseAll(text, chunk = 0) {
  const p = new LogParser();
  const lines = text.split(/\r?\n/);
  const events = [];
  if (!chunk) events.push(...p.push(lines));
  else for (let i = 0; i < lines.length; i += chunk) events.push(...p.push(lines.slice(i, i + chunk)));
  events.push(...p.flush());
  return events;
}
const entries = (events) => events.filter((e) => e.type === 'entry').map((e) => e.entry);

test('compiler messages: CS and analyzer codes, paths with spaces, absolute paths', () => {
  const m = COMPILE_RE.exec("Assets\\_Project\\Scenes\\NPC Test\\Scripts\\AI\\NavMesh Utility\\NavMeshUtility.cs(20,68): warning CS0618: 'NNConstraint' is obsolete");
  assert.equal(m[1], 'Assets\\_Project\\Scenes\\NPC Test\\Scripts\\AI\\NavMesh Utility\\NavMeshUtility.cs');
  assert.equal(m[5], 'CS0618');
  const a = COMPILE_RE.exec('Assets\\X.cs(4,21): warning UAC0009: DEVELOPMENT_BUILD is deprecated.');
  assert.equal(a[5], 'UAC0009');
  const abs = COMPILE_RE.exec('D:\\Games\\X Y\\Assets\\Z.cs(1,2): error CS1002: ; expected');
  assert.equal(abs[1], 'D:\\Games\\X Y\\Assets\\Z.cs');
  assert.equal(abs[4], 'error');
});

test('frames: editor, player, generics with spaces, mono, and not ordinary sentences', () => {
  const e = parseFrame('FoodTruck.Player:Update () (at Assets/Scripts/Player.cs:42)');
  assert.deepEqual([e.method, e.file, e.line, e.engine], ['FoodTruck.Player:Update', 'Assets/Scripts/Player.cs', 42, false]);
  const p = parseFrame('UnityEngine.Logger:Log(LogType, Object)');
  assert.ok(p && p.engine && p.logging);
  assert.ok(parseFrame('UnityEditor.Build.BuildPipelineInterfaces:InvokeCallbackInterfacesPair<UnityEditor.Build.IPreprocessBuild, UnityEditor.Build.IPreprocessBuildWithReport> (System.Collections.Generic.List`1<X>,bool)'));
  assert.ok(parseFrame('System.Threading.Tasks.Task`1<A.Result`2<B.C, D.E>>:TrySetResult (A.Result`2<B.C, D.E>)'));
  const m = parseFrame('  at FoodTruck.Orders.Tick () [0x0002a] in D:\\Games\\Orders.cs:77 ');
  assert.deepEqual([m.method, m.file, m.line], ['FoodTruck.Orders.Tick', 'D:\\Games\\Orders.cs', 77]);
  const noSym = parseFrame('  at JetTech.UI.Menu.MenuCameraRig.Cut (System.Int32 index) [0x00007] in <43f90f8f15674115ad7c5ecb9851bb75>:0 ');
  assert.equal(noSym.file, undefined);
  for (const line of [
    'GfxDevice: creating device client; kGfxThreadingModeSplitJobs',
    'd3d12: failed to query info queue interface (0x80004002).',
    "OS: 'Windows 11  (10.0.26300) Professional' Language: 'en'",
    'Total: 12.605500 ms (FindLiveObjects: 3.964600 ms CreateObjectMapping: 0.642900 ms)',
    "C:\\Windows\\System32\\msdmo.dll:msdmo.dll (00007FFCB5B20000), size: 57344 (result: 0), SymType: '-deferred-'",
    '[Physics::Module] Id: 0xdecafbad',
    'Quorum shell: menu city grown in 0.5 s (was: X)',
  ]) {
    assert.equal(parseFrame(line), null, line);
  }
});

test('editor log fixture: kinds, messages, locations, trailers', () => {
  const ev = parseAll(fixture('editor-project.log'));
  const list = entries(ev);
  const byMsg = (s) => list.filter((e) => e.message.includes(s));

  const odin = byMsg('[Odin]')[0];
  assert.equal(odin.kind, 'error');
  assert.equal(odin.message, '[Odin] UnityEngine.EntityId.MagicVersion was not found in the current version, but it is expected.'); // not "Native extension ..."
  assert.equal(odin.trailer.line, 105);

  const mcp = byMsg('MCP-FOR-UNITY')[0];
  assert.equal(mcp.kind, 'error');
  assert.equal(mcp.message, 'MCP-FOR-UNITY: Client handler error: Cannot access a disposed object.'); // rich text removed
  assert.match(mcp.detail, /Object name: 'System\.Net\.Sockets\.NetworkStream'\./); // continuation line kept
  assert.equal(mcp.frames.length, 9); // generic frames with spaces stayed in the stack

  const warn = byMsg('Duplicate GameAssetID');
  assert.equal(warn.length, 2);
  assert.ok(warn.every((w) => w.kind === 'warning'));
  assert.equal(warn[0].trailer.file, 'Assets/_Project/Scripts/Foundation/O2/Initialization Context/InitializationContext.cs');
  assert.equal(warn[0].trailer.native, false);

  const lod = byMsg('LODGroup')[0];
  assert.equal(lod.kind, 'warning');
  assert.equal(lod.trailer.native, true);

  const info = byMsg('menu grown')[0];
  assert.equal(info.kind, 'log'); // Debug.Log that mentions an exception is still a log line

  const nre = byMsg('NullReferenceException');
  assert.equal(nre.length, 2);
  assert.equal(nre[0].kind, 'exception');
  assert.equal(nre[0].exceptionType, 'NullReferenceException');
  assert.equal(nre[0].frames[0].file, 'Assets/Scripts/Player.cs');

  const mono = byMsg('Collection was modified')[0];
  assert.equal(mono.kind, 'exception');
  assert.equal(mono.frames.length, 3);
  assert.equal(mono.frames[1].line, 77);

  const assertion = byMsg('Assertion failed')[0];
  assert.equal(assertion.kind, 'assert');
  assert.equal(assertion.severity, 'error');
});

test('editor log fixture: compile cycle, project, version', () => {
  const ev = parseAll(fixture('editor-project.log'));
  const types = ev.map((e) => e.type);
  assert.deepEqual(
    types.filter((t) => t.startsWith('compile')),
    ['compile-start', 'compile', 'compile', 'compile', 'compile', 'compile-end', 'compile-start', 'compile-end']
  );
  const ends = ev.filter((e) => e.type === 'compile-end').map((e) => e.ok);
  assert.deepEqual(ends, [false, true]);
  const err = ev.find((e) => e.type === 'compile' && e.item.severity === 'error').item;
  assert.deepEqual([err.code, err.line, err.col], ['CS0103', 31, 13]);
  assert.equal(ev.find((e) => e.type === 'project').path, 'D:\\Games\\Food Truck\\Food Truck');
  assert.equal(ev.find((e) => e.type === 'version').version, '6000.6.7f1');
});

test('player log fixture: release frames, multi-line exception message, crash', () => {
  const list = entries(parseAll(fixture('player.log')));
  const shader = list.find((e) => e.message.startsWith("Shader 'Hidden/Universal Render Pipeline/Bloom'"));
  assert.equal(shader.kind, 'warning');
  const ex = list.filter((e) => e.kind === 'exception');
  assert.equal(ex.length, 2);
  assert.equal(ex[0].message, 'ArgumentOutOfRangeException: Index was out of range. Must be non-negative and less than the size of the collection.');
  assert.match(ex[0].detail, /Parameter name: index$/); // not the PhysX lines above it
  const crash = list.find((e) => e.kind === 'crash');
  assert.equal(crash.message, 'Native crash in dxgi!ApplyCompatResolutionQuirking');
  assert.equal(crash.frames.length, 4); // duplicates of the resolved stack are merged
  assert.equal(list.filter((e) => e.kind === 'log').length, 1);
});

test('feeding the log in small chunks gives the same result', () => {
  const text = fixture('editor-project.log') + fixture('player.log');
  const strip = (ev) => JSON.stringify(ev);
  const whole = parseAll(text);
  for (const chunk of [1, 3, 7, 50]) assert.equal(strip(parseAll(text, chunk)), strip(whole), `chunk ${chunk}`);
});

test('an entry stays open until the next line or flush()', () => {
  const p = new LogParser();
  const ev = p.push(['NullReferenceException: boom', 'Game.A:B () (at Assets/A.cs:1)']);
  assert.equal(ev.filter((e) => e.type === 'entry').length, 0);
  const done = p.flush();
  assert.equal(done.filter((e) => e.type === 'entry').length, 1);
});

test('scanHeader: Unity 6.6 global log points to the project log', () => {
  const info = scanHeader(fixture('editor-global-66.log'));
  assert.equal(info.project, 'D:\\Games\\Food Truck\\Food Truck');
  assert.equal(info.redirect, 'D:/Games/Food Truck/Food Truck/Logs/Editor.log');
  assert.equal(info.version, '6000.6.7f1');
  const inline = scanHeader('COMMAND LINE ARGUMENTS:\nC:\\Unity.exe -batchmode -projectPath "D:\\My Game" -quit\n');
  assert.equal(inline.project, 'D:\\My Game');
});
