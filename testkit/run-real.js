'use strict';
// Runs the backend against the REAL logs on this computer (Unity Hub projects, Editor.log,
// Player.log) with a fake Vice, and prints what it finds. Read-only. `npm run real [project]`.

const os = require('os');
const path = require('path');
const fs = require('fs');
const { createFakeVice, install } = require('./fake-vice');

const fake = createFakeVice({ dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'unity-logs-real-')) });
install(fake);
const t0 = Date.now();
const backend = require('../backend');
const { projects, metas, runtimes } = backend._internals;

(async () => {
  console.log(`discovered ${projects.size} projects, ${metas.size} log sources, ${runtimes.size} loaded in ${Date.now() - t0} ms\n`);
  for (const p of [...projects.values()].filter((x) => x.lastActivity).slice(0, 10)) {
    const srcs = [...metas.values()].filter((s) => s.projectId === p.id && s.exists);
    console.log(`${p.title}  (${p.source})  ${p.path}`);
    for (const s of srcs) {
      const rt = runtimes.get(s.id);
      const c = rt ? rt.store.counts() : null;
      console.log(`   ${s.label.padEnd(18)} ${(s.size / 1024).toFixed(0).padStart(7)} KB  ${c ? JSON.stringify(c) : '(not loaded: older than a week)'}  ${s.file}`);
    }
  }
  const query = process.argv[2];
  const r = await fake.rec.exports['tool:errors']({ from: 'agent-tools' }, query ? { project: query, limit: 8 } : { limit: 8 }, {});
  console.log('\n--- errors tool:', r.project, '·', r.log);
  console.log(JSON.stringify(r, null, 1).slice(0, 4000));
  const pl = await fake.rec.exports['tool:errors']({ from: 'agent-tools' }, { project: r.project, source: 'player', limit: 4 }, {});
  console.log('\n--- errors tool (player):');
  console.log(JSON.stringify(pl, null, 1).slice(0, 2500));
  fake.rec.quit();
})().catch((err) => {
  console.error(err);
  fake.rec.quit();
  process.exitCode = 1;
});
