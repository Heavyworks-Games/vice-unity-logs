'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const D = require('../lib/discovery');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'unity-logs-disc-'));
const env = { appData: path.join(root, 'Roaming'), localAppData: path.join(root, 'Local'), localLow: path.join(root, 'LocalLow') };
const write = (f, c) => {
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, c);
};
function project(name, { company = 'HeavyWorks', product = name } = {}) {
  const p = path.join(root, 'Projects', name);
  fs.mkdirSync(path.join(p, 'Assets'), { recursive: true });
  write(path.join(p, 'ProjectSettings', 'ProjectVersion.txt'), 'm_EditorVersion: 6000.6.7f1\n');
  write(path.join(p, 'ProjectSettings', 'ProjectSettings.asset'), `PlayerSettings:\n  companyName: ${company}\n  productName: ${product}\n`);
  return p;
}
const truck = project('Food Truck', { product: 'Food Truck: Deluxe' });
const old = project('Old Game', { company: '' });
const loose = project('Loose');
write(path.join(env.appData, 'UnityHub', 'projects-v1.json'), JSON.stringify({ schema_version: 'v1', data: { [truck]: { title: 'Food Truck', path: truck }, [old]: { title: 'Old Game', path: old }, 'Z:\\gone': { title: 'Gone', path: 'Z:\\gone' } } }));

test('Unity 6.6: the global log redirects, the editor source is <project>/Logs/Editor.log', () => {
  write(path.join(env.localAppData, 'Unity', 'Editor', 'Editor.log'), fs.readFileSync(path.join(__dirname, 'fixtures', 'editor-global-66.log'), 'utf8').replace(/D:[\\/]Games[\\/]Food Truck[\\/]Food Truck/g, (m) => (m.includes('/') ? truck.replace(/\\/g, '/') : truck)));
  write(path.join(truck, 'Logs', 'Editor.log'), 'x\n');
  const r = D.discover({ env });
  const p = r.projects.find((x) => x.title === 'Food Truck');
  assert.ok(p);
  assert.equal(r.projects.some((x) => x.title === 'Gone'), false);
  const ed = r.sources.find((s) => s.id === `editor:${p.id}`);
  assert.equal(ed.file, path.join(truck, 'Logs', 'Editor.log'));
  assert.equal(ed.exists, true);
  // ':' is not allowed in a folder name; Unity's Player.log folder uses '_'
  const pl = r.sources.find((s) => s.id === `player:${p.id}`);
  assert.equal(pl.file, path.join(env.localLow, 'HeavyWorks', 'Food Truck_ Deluxe', 'Player.log'));
  assert.equal(r.sources.some((s) => s.projectId === 'global'), false);
  assert.equal(r.projects[0].title, 'Food Truck'); // most recent log activity first
});

test('older Unity: the global log belongs to the project in its command line', () => {
  write(path.join(env.localAppData, 'Unity', 'Editor', 'Editor.log'), `COMMAND LINE ARGUMENTS:\nC:\\Unity.exe\n-projectpath\n${old}\nsomething\n`);
  const r = D.discover({ env });
  const p = r.projects.find((x) => x.title === 'Old Game');
  const ed = r.sources.find((s) => s.id === `editor:${p.id}`);
  assert.equal(ed.file, path.join(env.localAppData, 'Unity', 'Editor', 'Editor.log'));
  // empty companyName -> DefaultCompany
  assert.equal(r.sources.find((s) => s.id === `player:${p.id}`).file, path.join(env.localLow, 'DefaultCompany', 'Old Game', 'Player.log'));
});

test('a global log of an unknown project gets its own source; added folders are projects', () => {
  write(path.join(env.localAppData, 'Unity', 'Editor', 'Editor.log'), 'COMMAND LINE ARGUMENTS:\nC:\\Unity.exe\n-projectPath\nX:\\Elsewhere\\Thing\n');
  const r = D.discover({ env, extraProjects: [loose] });
  const g = r.sources.find((s) => s.projectId === 'global');
  assert.equal(g.kind, 'editor');
  assert.equal(g.unknownProject, 'X:\\Elsewhere\\Thing');
  assert.equal(r.projects.find((x) => x.title === 'Loose').source, 'added');
});

test('a project known only from the log is found', () => {
  const hidden = project('Hidden');
  write(path.join(env.localAppData, 'Unity', 'Editor', 'Editor.log'), `Logs moved to project-relative Editor.log file, and subsequent logs will only be written to this file. See:\n${hidden.replace(/\\/g, '/')}/Logs/Editor.log\n`);
  const r = D.discover({ env });
  assert.equal(r.projects.find((x) => x.title === 'Hidden').source, 'log');
});

test('resolveLogPath: Assets, Packages from the PackageCache, ./Library, absolute', () => {
  write(path.join(truck, 'Assets', 'Scripts', 'Player.cs'), '//');
  write(path.join(truck, 'Library', 'PackageCache', 'com.unity.addressables@42676f2a154e', 'Editor', 'Build.cs'), '//');
  assert.deepEqual(D.resolveLogPath(truck, 'Assets/Scripts/Player.cs'), { abs: path.join(truck, 'Assets', 'Scripts', 'Player.cs'), exists: true });
  assert.equal(D.resolveLogPath(truck, 'Assets\\Scripts\\Player.cs').exists, true);
  assert.equal(D.resolveLogPath(truck, 'Packages/com.unity.addressables/Editor/Build.cs').abs, path.join(truck, 'Library', 'PackageCache', 'com.unity.addressables@42676f2a154e', 'Editor', 'Build.cs'));
  assert.equal(D.resolveLogPath(truck, './Library/PackageCache/com.unity.addressables@42676f2a154e/Editor/Build.cs').exists, true);
  assert.equal(D.resolveLogPath(truck, 'C:/Sirenix/Sirenix Solution/X.cs').exists, false);
  assert.equal(D.resolveLogPath(truck, 'Assets/Missing.cs').exists, false);
  assert.equal(D.resolveLogPath('', 'Assets/X.cs'), null);
});
