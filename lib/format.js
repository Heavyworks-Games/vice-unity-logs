'use strict';
// Text for agents: compact issue summaries (tool results) and Markdown (Copy for agent / Ask agent).

const path = require('path');

const KIND_TITLE = {
  compile: 'Compiler error',
  exception: 'Exception',
  error: 'Error',
  assert: 'Assertion',
  warning: 'Warning',
  crash: 'Crash',
};

function relTo(projectPath, abs) {
  if (!abs) return '';
  if (!projectPath) return abs;
  const rel = path.relative(projectPath, abs);
  return rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? rel.replace(/\\/g, '/') : abs;
}

/** "Assets/Scripts/Player.cs:42" (project-relative when possible). */
function locationText(group, projectPath, resolve) {
  const loc = group.location;
  if (!loc || !loc.file) return '';
  const r = resolve ? resolve(loc.file) : null;
  const shown = r && r.exists ? relTo(projectPath, r.abs) : String(loc.file).replace(/\\/g, '/');
  return `${shown}:${loc.line || 0}`;
}

/** Frames worth showing: the game's frames first; engine frames only if there is nothing else. */
function interestingFrames(group, max = 6) {
  const frames = (group.frames || []).filter((f) => !f.logging);
  const user = frames.filter((f) => !f.engine);
  return (user.length ? user : frames).slice(0, max);
}

function frameText(f) {
  let t = f.text.replace(/^at\s+/, '').replace(/\s+\[0x[0-9a-f]+\]/i, '');
  if (t.length > 220) t = t.slice(0, 217) + '...';
  return t;
}

function clip(s, n) {
  s = String(s || '');
  return s.length > n ? s.slice(0, n - 3) + '...' : s;
}

/** One issue as a small JSON object for an agent. */
function issueForAgent(group, { projectPath, resolve } = {}) {
  const o = { kind: group.kind === 'compile' ? `compile-${group.severity}` : group.kind, message: clip(group.kind === 'compile' ? group.message : group.detail || group.message, 600) };
  if (group.code) o.code = group.code;
  const at = locationText(group, projectPath, resolve);
  if (at) o.at = at;
  if (group.count > 1) o.count = group.count;
  if (group.kind !== 'compile') {
    const frames = interestingFrames(group, 6).map(frameText);
    if (frames.length) o.stack = frames;
  }
  return o;
}

/** Markdown for pasting into an agent chat. */
function issueMarkdown(group, { projectTitle, sourceLabel, projectPath, resolve } = {}) {
  const title = KIND_TITLE[group.kind] || 'Issue';
  const where = [projectTitle, sourceLabel ? `${sourceLabel} log` : ''].filter(Boolean).join(', ');
  const seen = group.count > 1 ? `, seen ${group.count}×` : '';
  const lines = [`**Unity ${title.toLowerCase()}**${where ? ` in ${where}` : ''}${seen}`, ''];
  lines.push('```');
  lines.push(group.kind === 'compile' ? group.detail : clip(group.detail || group.message, 4000));
  lines.push('```');
  const at = locationText(group, projectPath, resolve);
  if (at) lines.push('', `Location: \`${at}\``);
  if (group.kind !== 'compile') {
    const frames = interestingFrames(group, 12);
    if (frames.length) {
      lines.push('', 'Stack (top frames):');
      for (const f of frames) {
        const r = f.file && resolve ? resolve(f.file) : null;
        const file = f.file ? (r && r.exists ? relTo(projectPath, r.abs) : f.file.replace(/\\/g, '/')) : '';
        const method = f.method || frameText(f);
        lines.push(`- \`${method}\`${file ? ` (${file}:${f.line})` : ''}`);
      }
    }
  }
  return lines.join('\n');
}

function fixPrompt(markdown) {
  return (
    'Fix this Unity issue in this project. Find the root cause first (read the code around the location ' +
    'and the stack), don\'t just hide it with a null check or try/catch unless that is really the right fix. ' +
    'Then tell me what was wrong and how to verify the fix in the Editor.\n\n' +
    markdown
  );
}

module.exports = { issueForAgent, issueMarkdown, fixPrompt, locationText, interestingFrames, relTo, KIND_TITLE };
