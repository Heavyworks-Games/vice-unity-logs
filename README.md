# Unity Logs for Vice

A [Vice Terminal](https://github.com/Heavyworks-Games/vice) module that follows the Unity
**Editor.log** and **Player.log** of your projects and shows what goes wrong the way the Unity
Console does, without the Editor having to be open, and hands it to your AI agents.

- **Every project, automatically**: your Unity Hub projects, projects found through the Editor's
  log, and any folder you add. Each one has its **Editor** log, its **Player** log (the
  `Player.log` of builds you run) and the **previous session** of both.
- **Grouped like the Console's Collapse**: compile errors, exceptions, errors, assertions,
  warnings and native **crashes**. Identical issues are merged into one row with a ×count; numbers,
  GUIDs and addresses in the message don't split them.
- **Clickable stacks**: every frame with a file opens it at that line in a Vice preview tab.
  `Assets/…`, `Packages/…` (embedded or from `Library/PackageCache`) and absolute paths are
  resolved; Unity / .NET frames are folded away.
- **Filters and search**: Exceptions, Errors, Warnings, Compile errors, Compile warnings (Ctrl+click
  a chip to show only that one), and a text filter (**/**).
- **Raw view** (**R**): the live tail of the log, colour-coded. **Pause** (**P**) freezes the list
  while you read; **Clear** empties it (the log file is never touched).
- **Scripts don't compile?** A small Vice activity card shows the errors as soon as Unity reports
  them (Show in Unity Logs opens the tab) and turns green when the next compilation succeeds. You
  can switch it off.
- **Notifications** for new exception types (off by default).
- **Copy for agent** puts the issue on the clipboard as Markdown (message, location, top frames);
  **Ask Claude to fix** does the same with a short fix prompt and starts Claude Code in the project
  folder.
- **Agent Tools** (optional): two AI tools so Claude Code / Codex / agy can read the Console
  themselves, see below.

No npm dependencies. Windows (like Vice). The module only ever **reads** Unity's files.

## Where the logs are

| Log | File |
| --- | --- |
| Editor, Unity 6.6+ | `<project>\Logs\Editor.log` (and `Editor-prev.log`) |
| Editor, older Unity | `%LOCALAPPDATA%\Unity\Editor\Editor.log`: the project comes from `-projectPath` in its header |
| Player | `%USERPROFILE%\AppData\LocalLow\<companyName>\<productName>\Player.log` (and `Player-prev.log`) |

Unity 6.6 leaves a short header in the global `Editor.log` ("Logs moved to project-relative
Editor.log file"); the module follows that pointer, which also finds projects that are not in
Unity Hub. `companyName` / `productName` come from `ProjectSettings/ProjectSettings.asset`.

Logs written in the last week are read when Vice starts (the last 4 MB of each); older ones are read
when you open them. Unity restarting the Editor (a new `Editor.log`, the old one renamed) is detected
and the list starts over.

## How issues are recognised

Unity writes no log level into these files. The module reads it from the stack: an entry whose
stack has `UnityEngine.Debug:LogError` is an error, `LogWarning` a warning, `LogException` or an
`…Exception:` header an exception, `LogAssertion` an assertion. `Debug.Log` lines are not issues.
Messages from Unity itself without a logging call (they end with `[…\File.cpp line N]`) are warnings
unless they say they failed / are missing / are invalid.

Compile errors are the `Assets\X.cs(12,5): error CS0103: …` lines (analyzer codes like `UAC0009`
or `RCS1242` too). They are the state of the **last** compilation: a successful compilation
(`*** Tundra build success`) clears the errors. Unity prints warnings only for the assemblies it
recompiled, so a compilation without warnings keeps the earlier ones.

Crashes are the native stack between `OUTPUTTING STACK TRACE` and `END OF STACKTRACE`, named after
the first frame that isn't Windows or Unity's own crash handling.

## Agent Tools

If [Agent Tools](https://github.com/Heavyworks-Games/vice-agent-tools) is installed, agents get:

| Tool | What it does |
| --- | --- |
| `unity-logs_errors` | `{ project?, source?, kinds?, limit? }`: grouped issues of a log (default: the Editor log, compile errors + exceptions + errors + crashes, 20 issues) with project-relative `at` and the top frames. |
| `unity-logs_tail` | `{ project?, source?, lines? }`: the last raw lines (max 400). |

`project` is a project name (or part of it) or folder; by default it is the project the agent is
working in (its terminal's folder), else the one with the newest log. `source` is `editor`,
`player`, `editor-prev` or `player-prev`. Both cost about 200 tokens per session together.

## For other modules

```js
// any module: the same result as the errors tool
const r = await vice.modules.call('unity-logs', 'issues', [{ project: 'Food Cart', source: 'player', kinds: ['exception', 'crash'] }]);
const t = await vice.modules.call('unity-logs', 'tail', [{ project: 'Food Cart', lines: 50 }]);
```

## Development

```
npm test          # node --test: parser, store, tailer, discovery, backend with a fake Vice
npm run real      # runs the backend against the real logs on this computer (read-only) and prints them
```

`test/fixtures` are trimmed real Editor / Player logs (paths and names changed).
`testkit/fake-vice.js` stands in for `require('vice')` / `require('electron')`.

Load it in Vice with **Modules → Load unpacked** and pick this folder; **Reload** after changes.
