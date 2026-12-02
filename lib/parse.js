'use strict';
// Incremental parser for Unity's Editor.log and Player.log.
//
// Unity writes no log level into these files. An entry with a stack trace looks like this
// (Editor, managed code):
//
//   NullReferenceException: Object reference not set to an instance of an object
//   Game.Player:Update () (at Assets/Scripts/Player.cs:42)
//   <blank>
//   (Filename: Assets/Scripts/Player.cs Line: 42)
//   <blank>
//
// Debug.Log* entries carry the logging call in their stack (UnityEngine.Debug:LogError (object)),
// which is how the level is recovered. Player builds print frames without "(at ...)" and without the
// space before "(" ; Mono exceptions use "  at X () [0x00009] in <file>:<line>" frames. Native
// messages end with "[C:\build\...\File.cpp line 194]" instead of "(Filename: ...)".
//
// Feed lines with push(lines); call flush() when the file has been idle for a moment (an entry is
// only complete when the next one starts). Every call returns the events it produced:
//   { type: 'entry', entry }                    a log entry (kind: exception|error|assert|warning|log|crash)
//   { type: 'compile', item }                   a C# compiler message
//   { type: 'compile-start', reason }           Unity started compiling scripts
//   { type: 'compile-end', ok }                 the compilation finished (success / failed)
//   { type: 'project', path }                   -projectPath from the Editor's command line
//   { type: 'redirect', path }                  Unity 6.6+: "Logs moved to project-relative Editor.log"
//   { type: 'version', version }                Unity version of the log

// Assets\Scripts\Player.cs(12,5): error CS0103: The name 'foo' does not exist in the current context
// Codes are not only CS: analyzers print UAC0009, RCS1242, ... Paths may contain spaces.
const COMPILE_RE = /^((?:[A-Za-z]:[\\/])?[^():\r\n]*?\.cs)\((\d+),(\d+)\):\s*(error|warning)\s+([A-Z]{1,8}\d{2,6}):\s*(.*?)\s*$/;

// Namespace.Class:Method (args) (at path:line)      Editor
// Namespace.Class:Method(Args)                      Player (release)
// Generic class / method names may contain ", " (Task`1<Result`2<A, B>>:TrySetResult (...),
// Interfaces:InvokePair<IPreprocessBuild, IPreprocessBuildWithReport> (...)); a plain sentence can't
// match because nothing but a name may follow the ':' directly.
const FRAME_RE = /^([A-Za-z_<$][^\s:()\\]*(?:, [^\s:()\\]+)*):((?:[^\s(<]|<[^()]*?>)+) ?\((.*?)\)(?: \(at (.+):(\d+)\))?\s*$/;
// "  at Game.Player.Update () [0x00001] in E:\Game\Assets\Player.cs:42"
const MONO_FRAME_RE = /^\s+at (.+?)(?: \[0x[0-9a-fA-F]+\])?(?: in (.+?):(\d+))?\s*$/;
const WRAPPER_RE = /^\s*\(wrapper [^)]*\)\s/;
const CHAIN_RE = /^\s*(?:--- End of (?:inner exception )?stack trace|---> |Rethrow as )/;

const FILENAME_TRAILER_RE = /^\(Filename: (.*?) Line: (-?\d+)\)\s*$/;
const NATIVE_TRAILER_RE = /^\[(.+?) line (\d+)\]\s*$/;

// Exception header: "ArgumentOutOfRangeException: Index was out of range." / "UnityException: ..."
const EXCEPTION_RE = /^([A-Za-z_][\w.`+]*Exception)(?::\s(.*)|\s*$)/;

const COMPILE_START_RE = /^\[ScriptCompilation\] Requested script compilation because:\s*(.*)$/;
const COMPILE_END_RE = /^\*\*\* Tundra build (success|failed)\b/;
const COMPILE_FAILED_RE = /^Scripts have compiler errors\.?\s*$/;

const CMDLINE_RE = /^COMMAND LINE ARGUMENTS:\s*$/;
const PROJECT_CHANGED_RE = /^Successfully changed project path to:\s*(.+?)\s*$/;
const INLINE_PROJECT_RE = /(?:^|\s)-projectpath\s+(?:"([^"]+)"|(\S.*?))(?=\s+-\w|\s*$)/i;
const REDIRECT_RE = /^Logs moved to project-relative Editor\.log file/;
const VERSION_RE = /Version is '([0-9][\w.]+)|^Initialize engine version:\s*([0-9][\w.]+)/;

const CRASH_START_RE = /^(?:Crash!!!|=+ OUTPUTTING STACK TRACE =+|Received signal SIG\w+|Native Crash Reporting)/;
const CRASH_END_RE = /^=+ END OF STACKTRACE =+/;
const NATIVE_FRAME_RE = /^(?:0x)?[0-9A-Fa-f]{8,16} \((.+?)\) (.+?)\s*$/;
const SYSTEM_MODULES = /^(kernelbase|ntdll|kernel32|ucrtbase|vcruntime\d*|msvcrt|user32|win32u)$/i;
// Unity's own crash / logging path: not where it went wrong
const CRASH_PLUMBING = /LogToConsole|DebugStringToFile|PrintStackTrace|CrashHandler|CrashReport|LogAssert|ErrorAbort|\babort\b|RaiseException|HandleSignal|mono_handle_native_crash/i;

const CONTINUATION_RE = /^(?:\s|Parameter name:|Object name:|Actual value was|Details:|Reason:|at\s|[a-z]|[-*•|}\])])/;
const RICH_TEXT_RE = /<\/?(?:b|i|u|s|color|size|material|quad|mark|noparse)(?:=[^>]*)?>/gi;
const stripRichText = (s) => s.replace(RICH_TEXT_RE, '');

const MAX_LINE = 8000;
const MAX_FRAMES = 60;
const MAX_MESSAGE_LINES = 12;

/** Frames of Unity / .NET itself (not the game's or a third-party package's code). */
const ENGINE_NS = /^(UnityEngine|UnityEditor|UnityEditorInternal|Unity|System|Mono|Microsoft|Bee|NiceIO|JetBrains)\b[.:]/;
/** Frames that are the logging machinery, not the place that logged. */
const LOGGING_FRAME = /^UnityEngine\.(Debug|Logger|DebugLogHandler|StackTraceUtility|Assertions\.Assert(ionException)?)[:.]/;

function parseFrame(line) {
  let m = FRAME_RE.exec(line);
  if (m) {
    const frame = { text: line.trim(), method: `${m[1]}:${m[2]}` };
    if (m[4]) {
      frame.file = m[4];
      frame.line = Number(m[5]);
    }
    frame.engine = ENGINE_NS.test(m[1]);
    frame.logging = LOGGING_FRAME.test(line);
    return frame;
  }
  if (WRAPPER_RE.test(line) || CHAIN_RE.test(line)) return { text: line.trim(), method: '', engine: true, logging: false };
  m = MONO_FRAME_RE.exec(line);
  if (m) {
    const method = m[1].replace(/\s*\(.*$/, '');
    const frame = { text: line.trim(), method };
    // "<a8858c8db8794c73aac95c6a07c9f981>:0" = no symbols
    if (m[2] && !/^<[0-9a-f]+>$/i.test(m[2]) && Number(m[3]) > 0) {
      frame.file = m[2];
      frame.line = Number(m[3]);
    }
    frame.engine = ENGINE_NS.test(method);
    frame.logging = LOGGING_FRAME.test(method);
    return frame;
  }
  return null;
}

/** Level of an entry from the logging call in its stack (null when there is none). */
function levelFromFrames(frames) {
  for (const f of frames) {
    const m = /^UnityEngine\.Debug:(Log\w*|Assert\w*)/.exec(f.text);
    if (m) {
      const call = m[1];
      if (/^LogException/.test(call)) return 'exception';
      if (/^LogError/.test(call)) return 'error';
      if (/^LogWarning/.test(call)) return 'warning';
      if (/^(LogAssertion|Assert)/.test(call)) return 'assert';
      if (/^Log(Format)?$/.test(call)) return 'log';
    }
    if (/^UnityEngine\.Assertions\.Assert[:.]/.test(f.text)) return 'assert';
  }
  return null;
}

const ERRORISH = /\b(error|errors|failed|failure|fatal|exception|invalid|cannot|can't|could not|couldn't|unable to|not found|missing)\b/i;

function finishKind(entry) {
  const fromFrames = levelFromFrames(entry.frames);
  let kind;
  if (EXCEPTION_RE.test(entry.messageLines[0] || '')) kind = 'exception';
  else if (fromFrames) kind = fromFrames;
  else if (entry.frames.some((f) => /^\s*at /.test(f.text))) kind = 'exception';
  else kind = ERRORISH.test(entry.messageLines.join(' ')) ? 'error' : 'warning';
  if (kind === 'exception' && fromFrames === 'log') kind = 'log'; // Debug.Log("... Exception: ...") is a log line
  return kind;
}

function severityOf(kind) {
  if (kind === 'warning') return 'warning';
  if (kind === 'log') return 'info';
  return 'error';
}

class LogParser {
  constructor() {
    this.pending = []; // non-blank, non-frame lines since the last blank line / entry (message candidates)
    this.open = null; // entry whose stack is being read
    this.state = 'idle'; // idle | stack | closing | crash
    this.crash = null;
    this.compiling = false;
    this.cmdline = 0; // > 0 while inside the COMMAND LINE ARGUMENTS block (lines left)
    this.expectProjectArg = false;
    this.expectRedirect = 0;
    this.version = '';
  }

  /** @param {string[]} lines */
  push(lines) {
    const out = [];
    for (let line of lines) {
      if (line.length > MAX_LINE) line = line.slice(0, MAX_LINE);
      this._line(line, out);
    }
    return out;
  }

  /** Emit the entry that is still open (call when the file has been quiet for a moment). */
  flush() {
    const out = [];
    this._emitOpen(out);
    this._emitCrash(out);
    return out;
  }

  /** Forget everything (the log file was replaced). */
  reset() {
    Object.assign(this, new LogParser());
  }

  _line(line, out) {
    const trimmed = line.trim();

    if (this.state === 'crash') {
      if (this._crashLine(line, trimmed, out)) return;
    }

    if (this.state === 'stack') {
      if (!trimmed) {
        this.state = 'closing';
        return;
      }
      const f = parseFrame(line);
      if (f) {
        if (this.open.frames.length < MAX_FRAMES) this.open.frames.push(f);
        else this.open.moreFrames++;
        return;
      }
      this._emitOpen(out);
    } else if (this.state === 'closing') {
      if (!trimmed) return;
      let m = FILENAME_TRAILER_RE.exec(trimmed);
      if (m) {
        if (m[1] && !/not available/i.test(m[1]) && Number(m[2]) > 0) this.open.trailer = { file: m[1], line: Number(m[2]) };
        return;
      }
      m = NATIVE_TRAILER_RE.exec(trimmed);
      if (m) {
        this.open.trailer = { file: m[1], line: Number(m[2]), native: /\.(cpp|h|c|mm)$/i.test(m[1]) };
        return;
      }
      this._emitOpen(out);
    }

    // ---- idle
    if (!trimmed) {
      this.pending.length = 0;
      return;
    }

    this._header(line, trimmed, out);

    let m = COMPILE_RE.exec(trimmed);
    if (m) {
      out.push({
        type: 'compile',
        item: {
          kind: 'compile',
          severity: m[4],
          file: m[1],
          line: Number(m[2]),
          col: Number(m[3]),
          code: m[5],
          message: m[6],
        },
      });
      this.pending.length = 0;
      return;
    }
    m = COMPILE_START_RE.exec(trimmed);
    if (m) {
      this.compiling = true;
      out.push({ type: 'compile-start', reason: m[1] });
      this.pending.length = 0;
      return;
    }
    m = COMPILE_END_RE.exec(trimmed);
    if (m) {
      out.push({ type: 'compile-end', ok: m[1] === 'success' });
      this.compiling = false;
      this.pending.length = 0;
      return;
    }
    if (COMPILE_FAILED_RE.test(trimmed)) {
      out.push({ type: 'compile-end', ok: false });
      this.compiling = false;
      this.pending.length = 0;
      return;
    }

    if (CRASH_START_RE.test(trimmed)) {
      // the lines just before the crash usually say why ("Aborting batchmode due to fatal error: ...")
      if (!this.crash) this.crash = { frames: [], header: trimmed, collecting: false, context: this.pending.slice(-3) };
      if (/OUTPUTTING STACK TRACE/.test(trimmed)) this.crash.collecting = true;
      if (/^Received signal|^Native Crash Reporting/.test(trimmed)) this.crash.signal = trimmed;
      this.state = 'crash';
      return;
    }

    const f = parseFrame(line);
    if (f && this.pending.length) {
      this._openEntry(f);
      return;
    }
    if (f) return; // a stray frame without a message (e.g. after a cut-off at the start of a tail)

    this.pending.push(trimmed);
    if (this.pending.length > 40) this.pending.shift();
  }

  _crashLine(line, trimmed, out) {
    const c = this.crash;
    if (CRASH_END_RE.test(trimmed)) {
      this._emitCrash(out);
      return true;
    }
    if (/OUTPUTTING STACK TRACE/.test(trimmed)) {
      c.collecting = true;
      return true;
    }
    // Unity prints a few raw frames, then SymInit + the module list, then the resolved frames, then
    // "END OF STACKTRACE". Everything up to that marker belongs to the crash.
    c.lines = (c.lines || 0) + 1;
    if (c.collecting) {
      const nf = NATIVE_FRAME_RE.exec(trimmed);
      if (nf && !c.frames.some((f) => f.text === trimmed) && c.frames.length < MAX_FRAMES) {
        c.frames.push({ text: trimmed, module: nf[1], symbol: nf[2], engine: SYSTEM_MODULES.test(nf[1]) });
      }
      if (c.lines > 2000) {
        this._emitCrash(out);
        return false;
      }
      return true;
    }
    // between "Crash!!!" and the stack (or a crash report without one)
    if (c.lines > 400) {
      this._emitCrash(out);
      return false;
    }
    return true;
  }

  _emitCrash(out) {
    const c = this.crash;
    if (!c) return;
    this.crash = null;
    if (this.state === 'crash') this.state = 'idle';
    const top = c.frames.find((f) => !f.engine && !CRASH_PLUMBING.test(f.symbol)) || c.frames.find((f) => !f.engine) || c.frames[0];
    const message = top ? `Native crash in ${top.module}!${top.symbol}` : c.signal || 'Unity crashed';
    out.push({
      type: 'entry',
      entry: {
        kind: 'crash',
        severity: 'error',
        message,
        detail: [message, ...(c.context || []), c.signal].filter(Boolean).join('\n'),
        frames: c.frames.map((f) => ({ text: f.text, method: `${f.module}!${f.symbol}`, engine: f.engine, logging: CRASH_PLUMBING.test(f.symbol) })),
        moreFrames: 0,
      },
    });
  }

  _openEntry(firstFrame) {
    // Message: from the last exception header in the pending lines; else the last line plus the
    // lines above it as long as it reads like a continuation ("Object name: 'X'.", indented, ...).
    // Plain one-line messages without a stack sit right above with no blank line in between, so
    // "everything since the last blank line" would swallow them.
    let start = this.pending.length - 1;
    let found = false;
    for (let i = this.pending.length - 1; i >= Math.max(0, this.pending.length - MAX_MESSAGE_LINES); i--) {
      if (EXCEPTION_RE.test(this.pending[i])) {
        start = i;
        found = true;
        break;
      }
    }
    if (!found) {
      while (start > 0 && this.pending.length - start < MAX_MESSAGE_LINES && CONTINUATION_RE.test(this.pending[start])) start--;
    }
    const messageLines = this.pending.slice(start).map(stripRichText);
    this.pending.length = 0;
    this.open = { messageLines, frames: [firstFrame], moreFrames: 0, trailer: null };
    this.state = 'stack';
  }

  _emitOpen(out) {
    const e = this.open;
    this.open = null;
    if (this.state === 'stack' || this.state === 'closing') this.state = 'idle';
    this.pending.length = 0;
    if (!e) return;
    const kind = finishKind(e);
    const entry = {
      kind,
      severity: severityOf(kind),
      message: e.messageLines[0] || '',
      detail: e.messageLines.join('\n'),
      frames: e.frames,
      moreFrames: e.moreFrames,
    };
    const ex = EXCEPTION_RE.exec(entry.message);
    if (ex) entry.exceptionType = ex[1];
    if (e.trailer) entry.trailer = e.trailer;
    out.push({ type: 'entry', entry });
  }

  _header(line, trimmed, out) {
    if (!this.version) {
      const v = VERSION_RE.exec(trimmed);
      if (v) {
        this.version = v[1] || v[2];
        out.push({ type: 'version', version: this.version });
      }
    }
    if (CMDLINE_RE.test(trimmed)) {
      this.cmdline = 60;
      return;
    }
    if (this.cmdline > 0) {
      this.cmdline--;
      if (this.expectProjectArg) {
        this.expectProjectArg = false;
        if (!trimmed.startsWith('-')) out.push({ type: 'project', path: trimmed.replace(/^"|"$/g, '') });
      } else if (/^-projectpath$/i.test(trimmed)) {
        this.expectProjectArg = true;
      } else {
        const m = INLINE_PROJECT_RE.exec(trimmed);
        if (m) out.push({ type: 'project', path: (m[1] || m[2]).trim() });
      }
    }
    const pc = PROJECT_CHANGED_RE.exec(trimmed);
    if (pc) out.push({ type: 'project', path: pc[1] });
    if (REDIRECT_RE.test(trimmed)) {
      this.expectRedirect = 4;
      const inline = /See:\s*(\S.*Editor\.log)\s*$/i.exec(trimmed);
      if (inline) {
        out.push({ type: 'redirect', path: inline[1] });
        this.expectRedirect = 0;
      }
      return;
    }
    if (this.expectRedirect > 0) {
      this.expectRedirect--;
      if (/Editor\.log\s*$/i.test(trimmed)) {
        out.push({ type: 'redirect', path: trimmed.replace(/^See:\s*/i, '') });
        this.expectRedirect = 0;
      }
    }
  }
}

/** Header facts (project, redirect, version) from the start of a log, without keeping entries. */
function scanHeader(text) {
  const p = new LogParser();
  const info = { project: '', redirect: '', version: '' };
  for (const ev of p.push(String(text || '').split(/\r?\n/)).concat(p.flush())) {
    if (ev.type === 'project' && !info.project) info.project = ev.path;
    else if (ev.type === 'redirect') info.redirect = ev.path;
    else if (ev.type === 'version' && !info.version) info.version = ev.version;
  }
  return info;
}

module.exports = { LogParser, parseFrame, scanHeader, COMPILE_RE, EXCEPTION_RE, levelFromFrames };
