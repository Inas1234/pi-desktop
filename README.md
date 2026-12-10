# Pi Desktop

Pi Desktop is a minimal, Windows-first desktop client for the
[Pi coding agent](https://pi.dev). It provides a focused graphical chat interface while keeping Pi
itself as the agent runtime.

Pi still owns model access, tools, extensions, provider integrations, queues, and JSONL session
files. The desktop app owns process lifecycle, protocol transport, credentials, and presentation.
There is no embedded Node backend and no second conversation database.

> Pi Desktop 0.2.0 is a preview release. The core desktop workflow is usable, but the Windows
> installer is not yet Authenticode-signed and may trigger an unknown-publisher warning.

## What works today

### Projects and sessions

- Open multiple local projects and switch between them from the sidebar.
- Choose whether each project is trusted before Pi loads project-local settings, extensions,
  prompts, skills, or packages.
- Run one lazily started Pi RPC process for the selected chat, with up to three bounded detached
  processes only while other chats in that project are still working.
- Browse, search, create, open, rename, and recycle Pi's existing JSONL sessions.
- Pin and archive chats from each row's actions menu; pinned chats stay at the top and archived
  chats hide behind a **Show archived** toggle. Marks are non-secret app state; Pi's files are not
  changed.
- Press Enter in the sidebar search to search message text across the project's chats. Rust scans
  session files newest first in bounded pages and keeps no permanent index.
- Open or create another chat immediately without aborting the current run; active background chats
  remain visible through compact sidebar activity markers and can be reopened in place.
- Select settled sessions immediately while their bounded transcript and live Pi state reconcile in
  the background.
- Load long transcripts in pages instead of copying the entire session into the WebView.
- Restore bounded session summaries and command metadata immediately, then revalidate them against
  Pi and the session directory in the background.
- Keep background projects running and stop settled, inactive processes after the configured idle
  timeout.

### Chat and agent activity

- Stream assistant text and reasoning into the conversation.
- Render completed messages as safe Markdown with raw HTML disabled.
- Display adaptive tool cards with summaries, streaming text, safe completed Markdown, structured
  trees, compact object tables, and detected subagent fleets with per-agent activity details.
- Accumulate bounded tool-output tails and structured details without flooding the frontend.
- Show queue state, context usage, active model, thinking level, and connection state.
- Send prompts, steer an active run, queue a follow-up, attach files, or abort work.
- Recover once from an unexpected Pi process exit and request a frontend resync when needed.
- Hover a message to copy it, edit and resend a prompt, retry the latest reply, or fork the chat
  from that point. Edit, retry, and fork use Pi's own `fork`/`clone` RPC, so they create a new Pi
  session file and keep the original chat intact.
- Export a chat to Markdown from its row menu or `/export`.
- Attach any file with the paperclip, by dropping it on the window, or (for images) by pasting.
  Up to 10 files per message, from anywhere on disk. Rust turns them into the prompt the way Pi's
  CLI does for `@file`: images are sent as images, text documents (up to 256 KB each, 1 MB per
  message) are inlined as `<file name="…">…</file>`, and other files (PDF, Word, …) are named so
  the agent knows their path. Pi cannot read PDF or Word files by itself. Sent messages show the
  attachments as chips; the inlined text is stripped in Rust before it reaches the WebView.
  Type `@` to fuzzy-complete project file paths (bounded walk in Rust).
- File paths in chat open in the Files tab at their line: Markdown links (`[x](src/a.ts#L12)`),
  inline code such as `src/app.tsx:42`, and the paths of read/write/edit tool cards. Ctrl+click
  opens the file in VS Code or the default app instead.
- Recall earlier prompts with Up on an empty composer; unsent drafts are kept per chat.

### Side dock

- Changes, Files, the built-in browser, and artifacts share one dock on the right. Its tab strip shows
  one of them at a time, at one width that you set by dragging the dock's left edge (or with the
  arrow keys while the edge has focus). The width is remembered between launches.
- `Ctrl+Shift+G`, `Ctrl+Shift+E`, `Ctrl+Shift+B`, and `Ctrl+Shift+A`, like the header buttons, open the dock
  on their tab or close it when that tab is already showing. `Esc` closes it while focus is inside,
  and the arrow keys move along the tab strip.
- Only the showing tab is mounted. A tab that is not showing does no work: no requests, no
  observers, and the browser's native page is hidden. Browser pages stay loaded while you look at
  another tab and are destroyed when the dock closes.

### Files

- Open a project file with `Ctrl+P` (fuzzy search over the same bounded walk as `@` mentions),
  from the Files tab, or by clicking a path in chat. Up to 8 files stay open as tabs.
- Files open read-only with line numbers and the same syntax-light colouring as diffs. Images
  are shown as images; binary files and files over 2 MB offer **Open externally**.
- **Edit** (or double-click) switches to a plain text editor; `Ctrl+S` saves, `Esc` stops
  editing. Rust validates the path (inside the project, never under `.git`), keeps the file's
  line endings and byte-order mark, and writes atomically.
- A save is refused if the file changed on disk since it was opened. When Pi edits a file you
  have unsaved changes in, a bar offers **Reload** (discard yours) or **Overwrite**. A clean file
  simply reloads.
- Only the showing file's text is kept in memory, plus unsaved drafts (capped at 4 MB).

### Artifacts and plans

- Detect previewable output once it is complete: `html`, `svg`, `mermaid`, and `markdown` fenced
  blocks in finished assistant replies, and `.html`, `.svg`, `.md`, and `.mmd` files that Pi writes
  or edits. Streaming text is never parsed. Messages and tool cards with a preview show an
  **Open preview** button.
- Open the dock's Artifacts tab with the header **Artifacts** button or `Ctrl+Shift+A`. A new
  artifact opens it automatically during a live turn. Repeated writes to one file, or blocks that share a
  title, become versions of one artifact that you can step through.
- Render HTML and Mermaid in a sandboxed iframe (`sandbox="allow-scripts"`, no
  `allow-same-origin`), served from a private `pi-artifact:` protocol with its own strict CSP:
  inline scripts only, no network, forms, nested frames, or `<base>`. Previews can't reach Tauri
  IPC, the app origin, or the internet, so external CDN scripts, styles, and images don't load.
  SVG is shown as an image, so its scripts never run. Markdown uses the app's safe Markdown
  renderer.
- Load Mermaid only for Mermaid previews, inside the sandbox, from the bundled
  `@mermaid-js/tiny` runtime (one 3 MB file, never parsed by the main window).
- Copy the source, **Save as** through the native dialog, or open a copy in the default browser.
  For Mermaid, the rendered SVG is opened.
- Show the agent's plan as a live checklist in the **Plan** tab. Pi Desktop recognizes common todo
  tools (`todo_write`, `todo`, `update_plan`, `write_todos`, and similar). It also ships a small Pi
  package, [`pi-extensions/pi-desktop-plan`](pi-extensions/pi-desktop-plan/index.ts), that adds a
  `todo_write` tool. Install it from the empty Plan tab (user scope), or with
  `pi install <repo>/pi-extensions/pi-desktop-plan`.
- Retained data is bounded: up to 32 artifacts with 12 versions each, 8 blocks per message,
  1 MB of inline content per version, 2 MB per file read from disk (project files only), and
  8 staged preview documents in Rust.

### Commands and Pi extensions

- Type `/` in the composer to open slash-command autocomplete.
- Use desktop commands: `/new`, `/model`, `/settings`, `/login`, `/packages`, `/export`,
  `/instructions`, and `/shortcuts`.
- Retrieve Pi's complete command catalog when supported, preserving CLI order and metadata, and
  merge extension commands, prompt templates, skills, and Desktop actions into one autocomplete.
- Label terminal-only Pi commands and prevent unsupported slash syntax from being sent as a model
  prompt.
- Navigate suggestions with Up/Down, complete with Tab or Enter, and dismiss with Escape.
- Support queued Pi extension UI requests for select, confirm, input, editor, notifications,
  status, above/below-composer widgets, titles, and editor-text updates.
- Remember dismissed extension notifications across projects, reconnects, and app restarts.
- Render displayable extension custom messages and bounded extension failures live and after session
  reloads.

### Pi packages

- Open package management from Settings, the command palette, or `/packages`.
- List installed user and project packages, including filtered entries and installed paths.
- Install npm, Git/SSH/HTTPS, and local-path packages through Pi at user or trusted-project scope.
- Remove or update one package, manually update all packages, cancel long operations, and inspect
  bounded progress output.
- Check for Pi updates on demand (one request to the npm registry, never in the background), update
  Pi to npm's latest release, and refresh Pi's model catalogs (`pi update --models`). A release
  newer than the ones this build was validated with (see
  [Supported Pi versions](#supported-pi-versions)) is still offered, with a note that it has not
  been validated, and a move to a new major version is flagged. Pi is reinstalled through the
  installed Pi's own installer logic (npm or pnpm on Windows, or the `selfUpdateCommand` /
  `PI_SELF_UPDATE_COMMAND` you configured for Pi 1.5+), pinned to the version shown. An older Pi
  whose installer cannot pin a version is told the exact `npm install -g` command to run instead.
- Browse Pi packages in the app, search and filter them by type on demand, and install a catalog
  entry through Pi in one step. The catalog is the same set the [pi.dev gallery](https://pi.dev/packages)
  shows (npm packages tagged `pi-package`), read from the public npm registry search API because
  pi.dev rejects non-browser clients. Results are ranked by npm; search text ranks rather than
  filters, and package types are inferred from conventional keywords.
- Launch native `pi config` in a visible terminal for advanced resource filtering, then explicitly
  reload affected Pi processes.
- Quiesce only settled runtimes during mutations and restore exactly the previously running set,
  including after failure or cancellation. No package checks or updates run in the background.

### Connectors (MCP servers)

- Add, edit, enable or disable, and remove Model Context Protocol servers in Settings → Connectors:
  a command with arguments and environment variables (stdio), or a streamable HTTP URL with headers.
- Paste an existing `mcpServers` document from Claude Desktop, Cursor, or Claude Code, or a VS Code
  `servers` document, to import every entry at once. Re-importing a name updates that connector.
- Every environment and header value is stored in Windows Credential Manager, never in the app
  configuration or on disk.
- See each server's live state, error, and tool list for the active project. The agent calls the
  tools as `mcp__<server>__<tool>`, the same names Pi's own MCP support uses.
- Changes reload only settled Pi processes, like package changes; busy projects keep working and
  pick up the change after Reload or their next start.

### Changes panel

- Open the dock's Changes tab with the **Changes** button in the workspace header or
  `Ctrl+Shift+G`.
- In git projects, list working-tree changes against `HEAD` (staged, unstaged, and untracked) with
  per-file `+`/`-` counts, computed by the user's installed `git` with fixed arguments.
- Mark files that Pi edited or wrote in the current chat, and filter the list to just those files.
- Show a unified or split diff with light, monochrome syntax emphasis. Diffs load one file at a
  time; files over 512 KB or 20,000 diff lines, and lists over 1,000 files, show a "too large"
  state instead of rendering.
- Open a file in VS Code (when installed) or its default app, copy its absolute path, or discard a
  git file's changes after confirmation. Discarding moves the current content to the Windows
  Recycle Bin before restoring the committed version; it never hard-resets.
- Outside git, list the files Pi's `edit` and `write` tools changed in this chat with the
  before/after content those tools reported.
- Refresh when the panel opens, when a file-changing tool finishes, when the run settles, or on
  demand. Nothing polls or watches files, and nothing runs while the panel is closed.

### Built-in browser

- Open the dock's Browser tab with the **Browser** button, `Ctrl+Shift+B`, or `/browser`. Plain clicks on
  links in chat open there; `Ctrl`/`Shift`-click opens your system browser instead.
- The pane has tabs (up to six), back/forward/reload/stop, an address bar that accepts URLs,
  `localhost:5173`-style dev servers, or a search, and an "open in your browser" button.
- Pages run in a native WebView2 child webview, not an iframe, so arbitrary sites work without
  loosening the app's Content Security Policy. Webviews are created on first navigation and
  destroyed when the dock closes, so a closed dock holds no browser memory. While another dock
  tab is showing, the pages stay loaded but hidden.
- Pi can drive the same pane through the bundled `desktop-browser` Pi extension, which adds
  `browser_navigate`, `browser_read`, `browser_screenshot`, `browser_click`, `browser_type`, and
  `browser_tabs` tools. When Pi acts, the dock opens on the Browser tab and shows which project is
  driving it. These
  are ordinary Pi tools, so Pi's normal tool behaviour and any approval extensions still apply.
- Downloads are disabled in the pane; open the page in your browser to download files.

### Models, credentials, and settings

- Select any model reported by Pi and change the active thinking level.
- Keep several accounts, including more than one per provider: API keys (Anthropic, OpenAI, and
  the other key providers) and subscription logins Pi supports (Anthropic Claude Pro/Max, OpenAI
  ChatGPT Plus/Pro, GitHub Copilot, xAI). Each account has its own name.
- Switch account and model per chat from the composer (`Ctrl+L`). The transcript stays; Pi restarts
  on the same session file once the current run has settled.
- Manage accounts in **Settings → Accounts**: add, rename, remove, set the default, replace a key,
  or sign in again. Status shows signed in, sign-in expired, or not signed in.
- Store supported API keys in Windows Credential Manager.
- Detect credentials already managed by Pi and report which source takes precedence.
- Sign in to subscriptions through Pi's own login without a console window: the provider's page
  opens in your browser, and any code or choice Pi asks for appears in Settings.
- Configure theme, reasoning visibility, Pi executable override, and idle timeout.
- View and edit the project's `AGENTS.md`/`CLAUDE.md`, `.pi/SYSTEM.md`, parent context files, and
  the global `~/.pi/agent/AGENTS.md` from **Settings → Project instructions** or `/instructions`,
  then reload Pi to apply them.
- Get a native Windows notification when a run finishes or Pi needs input while the window is in
  the background (can be turned off in Settings).
- Use the tray icon and a configurable global quick-entry hotkey (default `Ctrl+Alt+P`) to send
  a prompt from anywhere. Optionally close or minimise to the tray instead of quitting.
- Restore window state and respect the operating system's reduced-motion preference.

### Terminal

- Toggle a bottom terminal panel with `` Ctrl+` ``, open one from a project's terminal button in the
  sidebar ("Open terminal here"), or run **New terminal** from the command palette.
- Each tab is a real Windows pseudoconsole (ConPTY) session started in the project folder. Choose
  Windows PowerShell (default), PowerShell 7, Command Prompt, or Git Bash per tab from the panel's
  shell menu, and set the default shell there.
- Copy with `Ctrl+C` while text is selected (or `Ctrl+Shift+C`), paste with `Ctrl+V`, or right-click
  to copy a selection or paste. Drag the panel's top edge (or focus it and use the arrow keys) to
  resize it.
- Completed chat code blocks in shell, PowerShell, cmd, Python, or JavaScript have a
  **Run in terminal** button. It places the code at a terminal prompt for you to review and press
  Enter; it never executes anything by itself. Python and JavaScript are wrapped so the shell feeds
  them to `python -` or `node -`. Multi-line code is bracket-pasted when the shell supports it
  (Git Bash); otherwise it is held in a review strip above the terminal until you choose **Run**.
- Hiding the panel keeps shells running. Closing a tab kills its whole process tree. Closing the last
  tab unloads the terminal UI, and quitting the app kills every terminal.

### Runtime and safety

- Discover `pi.cmd`, validate that it is a [supported Pi version](#supported-pi-versions), and allow
  a manual path override.
- Detect an oh-my-pi (`omp`) install and explain in Settings why it cannot be used yet.
- Communicate through Pi's strict line-delimited JSON RPC mode.
- Correlate responses by request ID and tolerate unknown future fields and events.
- Coalesce streaming deltas at a maximum cadence of roughly 33 ms.
- Keep bounded RPC records, image attachments, and stderr diagnostics.
- Assign Pi and its child processes to a Windows Job Object for reliable cleanup.
- Start terminal shells suspended, place them in their own Job Object, and only then resume them, so
  no process a terminal starts can outlive it.
- Use a restrictive Tauri capability set and Content Security Policy.
- Serve app commands and capabilities to the main webview only; browser-pane pages get no IPC.
- Include no telemetry, analytics, or automatic updater.

## Deliberately out of scope for v1

Pi Desktop does not currently include an embedded editor, file explorer, in-place
session-tree navigator, or automatic Pi installer.
Those features should not be added at the expense of the chat-first workflow or idle resource use.

## Technology

- [Tauri 2](https://v2.tauri.app/) and Rust 2024
- React 19 and strict TypeScript
- Vite 8
- Tailwind CSS 4 with small shadcn/Radix primitives
- Motion for React loaded through `LazyMotion`
- `useSyncExternalStore` for the frontend state boundary
- Vitest, Testing Library, Biome, Cargo test, and Clippy

## Requirements

- Windows 10 or Windows 11 x64
- Node.js 22 or newer
- pnpm 10
- Rust 1.88 or newer with a working Windows linker toolchain
- WebView2 Runtime, included with supported Windows installations
- `@earendil-works/pi-coding-agent` 0.16 or newer; 0.80.x and 1.0–1.8 are validated (see
  [Supported Pi versions](#supported-pi-versions))

For an MSVC Rust host, install Visual Studio's **Desktop development with C++** workload and a
Windows SDK. A complete MinGW/GNU Rust host also works for local development.

Install Pi with pnpm:

```powershell
pnpm add -g @earendil-works/pi-coding-agent
pi --version
```

Pi Desktop prefers `pi.cmd` on Windows. If Pi is not on `PATH`, select the executable manually in
Settings.

### Supported Pi versions

Pi Desktop runs every Pi release that speaks its JSON RPC protocol. Releases it was validated
with run as before; any other release also runs, with a non-blocking notice at launch and in
Settings → Pi runtime, and Pi Desktop adapts to what that release supports.

| Pi version | Status |
| --- | --- |
| 1.9 and newer | Runs; not validated yet. Anything Pi changed shows up as a warning in the chat |
| 1.0–1.8 | Validated against 1.8.0, the newest release when this build was made |
| 0.81–0.99 | Runs; not validated (interim releases) |
| 0.80.x | Validated (the series Pi Desktop was first built for) |
| 0.16–0.79 | Runs; not validated, with the fallbacks below |
| Before 0.16 | Cannot run: it predates the JSON RPC protocol. Update Pi |

Pi Desktop reads the release from Pi's `package.json` (or `pi --version`) and falls back where an
older Pi lacks a feature:

| Missing before | Feature | Fallback |
| --- | --- | --- |
| 0.80.4 | `agent_settled` | After `agent_end`, an idle `get_state` with nothing queued settles the run. A real `agent_settled` always wins |
| 0.79 | `--approve` / `--no-approve` | The flags are left out. Such a Pi always loads project-local files, so only trusted projects open; an untrusted one is refused with that reason |
| 0.57 | LF-only stdin framing | U+2028 and U+2029 are always sent escaped, so a line reader cannot split a command |
| 0.50.2 | `get_commands` | No Pi commands are listed; desktop slash commands still work |
| 0.35 | `--extension` | MCP connectors and the browser tool are not loaded |
| 0.99 | `prompt` disposition | A prompt response without one is checked against `get_state` |

A Pi with an unreadable version is treated as current. A release newer than the validated ones is
assumed to keep today's protocol: unknown events and fields are ignored, and an unknown command
fails only the action that needs it. The Pi 1.x differences Pi Desktop handles:

- Every run starts with the system prompt as a `role: "system"` message, also stored in the session
  file. Rust drops it before IPC; transcripts, chat summaries, search, and exports leave it out.
- `message_update` carries only deltas (Pi Desktop already used only deltas), and `agent_end` and
  tool results repeat data (`messages`, `structuredContent`) that is stripped before IPC.
- `prompt` responses say whether the prompt started a run, was queued, or was handled at once;
  a started or queued prompt waits for `agent_settled` instead of trusting an early `get_state`.
- `agent_settled` reports `aborted`; a run you stopped does not raise a "finished" notification.
- New session entries (`usage`, `context_edit`) are tolerated and, as in Pi, not shown.
- Sign-in passes Pi's own device ID, which "Sign in with ChatGPT" requires.
- The updater honours a configured `selfUpdateCommand` or `PI_SELF_UPDATE_COMMAND`.
- Account folders share Pi's `mcp.json`; MCP sign-ins (`mcp-auth.json`) stay per account.

RPC commands, extension UI requests, `get_commands`, session directories, and the package CLI are
unchanged between 0.80 and 1.8. Pi installed under its old npm name (`@mariozechner/pi-coding-agent`)
is recognized, but the updater asks you to update it yourself.

## Quick start

Install dependencies and start the full desktop application:

```powershell
pnpm install
pnpm tauri dev
```

The first Rust build can take a little while. Later launches should reuse Cargo's build cache.

Once the window opens:

1. Select **Open project**.
2. Choose a working directory.
3. Read the trust explanation and open the project as trusted or restricted.
4. Select a model if Pi does not already have one configured.
5. Start chatting or type `/` to open command autocomplete.

Installed packages remain owned by Pi. Package actions require an explicit arbitrary-code
confirmation, and project-scope actions are unavailable for restricted projects.

Running `pnpm dev` by itself only starts the browser frontend. That preview can display setup states,
but it cannot spawn or communicate with Pi because those capabilities live in Tauri/Rust.

## Downloading a release

Versioned installers and SHA-256 checksums are published on the
[GitHub Releases page](https://github.com/Inas1234/pi-desktop/releases).
For the unsigned 0.2.0 preview, compare the downloaded installer against `SHA256SUMS.txt` before
running it. Windows SmartScreen may display an unknown-publisher warning until the project has a
trusted Authenticode signing identity.

## Keyboard shortcuts

| Shortcut | Action |
| --- | --- |
| `Ctrl+N` | Start a new chat |
| `Ctrl+/` | Show all keyboard shortcuts |
| `Ctrl+,` | Open settings |
| `Ctrl+Shift+F` | Search chats |
| `Ctrl+Alt+P` | Quick entry from anywhere (configurable in Settings) |
| `Enter` | Send a prompt, steer an active run, or complete a slash command |
| `Alt+Enter` | Queue a follow-up |
| `Shift+Enter` | Insert a newline |
| `Escape` | Dismiss slash suggestions or abort the active run |
| `Up` / `Down` | Move through slash-command or `@` suggestions; recall earlier prompts on an empty composer |
| `Tab` | Complete the selected slash command or file mention |
| `@` | Mention a project file |
| `Ctrl+V` | Paste text or an image |
| `Shift+Tab` | Cycle the thinking level |
| `Ctrl+L` | Open the account and model picker |
| `Ctrl+K` | Open the command palette |
| `Ctrl+B` | Toggle the sidebar |
| `Ctrl+Shift+G` | Open the dock on Changes, or close it from that tab |
| `` Ctrl+` `` | Show or hide the terminal panel (opens a terminal the first time) |
| `Ctrl+Shift+B` | Open the dock on the built-in browser, or close it from that tab |
| `Ctrl+Shift+A` | Open the dock on Artifacts, or close it from that tab |
| `Esc` | Close the dock while focus is inside it |

## Development commands

Use pnpm for all JavaScript and Tauri scripts. Do not create npm or Yarn lockfiles.

| Command | Purpose |
| --- | --- |
| `pnpm dev` | Start the browser-only Vite frontend |
| `pnpm tauri dev` | Start Vite, compile Rust, and launch the desktop app |
| `pnpm lint` | Run Biome checks |
| `pnpm typecheck` | Run strict TypeScript checks |
| `pnpm test` | Run frontend unit and component tests |
| `pnpm build` | Typecheck and build the production frontend |
| `pnpm rust:check` | Check the Rust desktop crate |
| `pnpm rust:test` | Run Rust library tests without the WebView desktop feature |
| `pnpm rust:lint` | Run Clippy with warnings denied |
| `pnpm release:check` | Verify synchronized release versions, identifiers, license, and changelog |
| `pnpm release:smoke` | Measure packaged shell startup, idle CPU, and private working set |
| `pnpm check` | Run the complete frontend and Rust verification suite |

`pnpm rust:test` disables the desktop feature so protocol and session tests do not initialize
WebView2. This also avoids a GNU-host WebView2 loader issue in native test executables.

## Building the installer

Create a release build and current-user NSIS installer:

```powershell
pnpm tauri build
```

The installer is written below:

```text
src-tauri/target/release/bundle/nsis/
```

Release publication is intentionally manual. Push an existing version tag, then run the `Release`
GitHub Actions workflow with that tag. The workflow repeats the complete check suite, builds the
NSIS installer, creates `SHA256SUMS.txt`, and publishes the GitHub release.

## Architecture

```text
React renderer
  |  typed Tauri commands + ordered Channel<AppEvent>
  v
Rust ProjectManager
  |-- project configuration and trust
  |-- Pi discovery and process lifecycle
  |-- JSONL framing, correlation, and stream batching
  |-- session offset index and transcript paging
  |-- Windows Credential Manager
  |-- Windows Job Object cleanup
  |-- serialized Pi package commands and bounded progress
  |-- MCP connector settings, secrets, and launch manifest
  |-- terminal sessions (ConPTY, Job Object, ≤ 30 output frames/s per tab)
  |
  |  stdin/stdout JSONL RPC
  v
Pi CLI process (one selected chat plus at most three working background chats per project)
  |-- models and providers
  |-- tools and extensions
  |     `-- bundled connectors extension -> MCP server processes (same Job Object)
  |-- queues and compaction
  `-- Pi-owned JSONL sessions
```

The built-in browser adds a second, independent path:

```text
Pi extension (desktop-browser, loaded with --extension)
  |  one JSON line per TCP connection, 127.0.0.1 only, per-launch random token
  v
Rust browser bridge -> BrowserController -> WebView2 child webviews (DevTools protocol)
  |  Channel<BrowserEvent>: tab snapshots and "agent is browsing" activity
  v
React browser pane (src/stores/browser-store.ts, src/components/browser-panel.tsx)
```

Rust is authoritative for process and protocol state. React consumes ordered events and immutable
snapshots through a small `useSyncExternalStore` store. The renderer does not parse Pi stdout,
manage child processes, or persist a duplicate transcript.

### Repository layout

```text
src/
  app.tsx                  App shell and global shortcuts
  components/              Conversation, composer, sidebar, tools, dialogs
  lib/bridge.ts            Typed Tauri command boundary
  lib/types.ts             Shared frontend protocol types
  lib/slash-commands.ts    Desktop and Pi command autocomplete
  lib/changes.ts           Diff parsing, chat attribution, and light highlighting
  lib/artifacts.ts         Bounded artifact and plan detection on completed output
  stores/app-store.ts      Normalized frontend event reducer/store
  stores/terminal-store.ts Terminal tabs, panel state, and Run-in-terminal routing
  stores/dock-store.ts     Which right-side dock tab is showing, and the dock width
  components/dock.tsx      Dock shell: tab strip, resize edge, one lazy panel at a time
  components/terminal-panel.tsx  Lazy-loaded xterm.js terminal panel
  styles.css               Design tokens and application styling

src-tauri/
  src/commands.rs          Public Tauri command handlers
  src/changes.rs           Bounded git status/diff reads and recoverable discards
  src/browser/             Browser pane webviews, URL policy, and the agent loopback bridge
  resources/pi-extensions/ Pi extension bundled with the app (browser tools)
  src/artifacts.rs         Sandboxed preview protocol, staging, and artifact file I/O
  src/manager.rs           Pi processes, RPC, batching, recovery, idle reaper
  src/packages.rs          Pi-owned package listing, mutation, cancellation, and restart handling
  src/connectors.rs        MCP connector validation, import, secrets, and launch manifest
  pi-extension/            Bundled Pi extension that connects MCP servers inside Pi
  src/projection.rs        Bounded generic tool, custom-message, and extension projections
  src/sessions.rs          Session discovery, indexing, and paging
  src/accounts.rs          Account profiles, per-account Pi agent directories, launch environment
  src/account_commands.rs  Account Tauri commands (add, switch, sign in, remove)
  src/pi_login.rs          Windowless Pi sign-in through the embedded pi-helpers/pi-login.mjs
  src/config.rs            Atomic non-secret application configuration
  src/credentials.rs       Windows Credential Manager integration
  src/providers.rs         Supported provider environment-key registry
  src/windows_job.rs       Windows child-process tree cleanup
  src/pty.rs               Minimal ConPTY wrapper over windows-sys
  src/terminal.rs          Terminal sessions, shell allow-list, cwd validation, output batching
  capabilities/            Minimum Tauri window permissions

pi-extensions/
  pi-desktop-plan/         Optional Pi package that adds the todo_write plan tool
```

## Data, trust, and credentials

Pi session files remain in Pi's normal session directories and keep Pi's native tree format. The app
stores only non-secret preferences such as projects, trust choices, active sessions, theme, window
state, Pi path, and idle timeout. It also keeps bounded, derived session-summary and command caches
for warm startup. The transcript is never copied into app configuration and always loads from Pi's
active JSONL session.

Project trust controls whether Pi may load project-local settings, extensions, prompts, skills, and
packages. It does **not** add a second tool-approval layer or change Pi's execution semantics.

Pi Desktop never edits Pi package settings itself. It invokes the configured Pi executable with
direct arguments, an explicit trust flag, the selected project as the working directory, and
non-interactive Git credentials. Package sources and installed paths continue to live in Pi's user
or project settings.

Simple API keys are stored as generic credentials under the `Pi Desktop` service in Windows
Credential Manager and injected into child-process environment variables. Pi Desktop never writes
or replaces `~/.pi/agent/auth.json`. If Pi already has credentials for a provider, Pi's own
credential source takes precedence.

### Accounts

The built-in **Pi default** account is Pi's own agent directory (`~/.pi/agent`) plus the provider
keys above, exactly as before accounts existed. Every other account is a named profile:

- **API-key accounts** keep their key in Windows Credential Manager (target `account:<id>`). Several
  keys for the same provider can coexist.
- **Subscription accounts** sign in through Pi's own login. Pi stores one credential per provider
  in `<agent dir>/auth.json` and has no RPC login, so each subscription account gets its own agent
  directory under `%LOCALAPPDATA%\pi\Pi Desktop\data\accounts\<id>\agent`. **Sign in** runs a
  small Node helper (embedded in the app, written to `helpers\pi-login.mjs` in the app data folder)
  that calls the installed Pi package's own `ModelRuntime.login` for that directory, with no
  console window and inside the app's Job Object. Pi's browser page opens automatically; codes,
  choices, and device codes Pi asks for are shown in Settings and answered there. Pi writes the
  credential itself, and status refreshes when sign-in finishes. The Pi default account signs in
  the same way after you choose a provider.

Account directories share the real agent directory's `settings.json`, `models.json`,
`keybindings.json`, `SYSTEM.md`, `APPEND_SYSTEM.md` (hard links) and its `sessions`, `extensions`,
`skills`, `prompts`, `themes`, `tools`, `bin`, `npm`, and `git` folders (junctions), so settings,
packages, and sessions are the same for every account. Only `auth.json` and `models-store.json`
are private to the account. Pi processes for an account also get an explicit `--session-dir` with
the same directory Pi would use by default, so switching accounts never hides sessions.

When a project runs with an account, every environment variable for that account's provider (for
Anthropic, `ANTHROPIC_OAUTH_TOKEN` and `ANTHROPIC_API_KEY`) is cleared before the account's own
credential applies, so an inherited key never silently stands in for a subscription. Keys for other
providers stay available. Pi refreshes OAuth tokens on its own; an account whose last refresh is
more than 30 days old is shown as expired with a **Sign in again** action. Removing an account
deletes its key and moves its login files to the Recycle Bin.

### MCP connectors

Pi 0.80 has no built-in MCP support, so Pi Desktop bundles a small, dependency-free Pi extension
(`src-tauri/pi-extension/mcp-connectors.ts`). While at least one connector is enabled, Pi Desktop
writes the extension and a secret-free manifest next to its configuration and starts Pi with
`--extension <path>`. With no enabled connectors, Pi starts exactly as before.

- The manifest uses the common `mcpServers` shape. Environment and header values appear only as
  `${PI_DESKTOP_MCP_SECRET_n}` placeholders. Pi Desktop reads the values from Credential Manager
  (service `Pi Desktop MCP`) and passes them to the Pi process environment. On Pi 0.80 the
  extension removes them from that environment when it loads, so they do not reach the agent's
  shell or other tools.
- Stdio servers are started by Pi, so they stay inside the Pi Job Object and close with it. They
  inherit only a minimal environment (`PATH`, `TEMP`, `USERPROFILE`, and similar) plus their own
  configured variables, as the MCP SDK does, not provider keys. `npx`, `uvx`, and other `.cmd`
  shims are resolved like Windows does.
- Streamable HTTP servers get their configured headers. Headers require an `https://` URL unless
  the server is on loopback. The legacy SSE transport and MCP OAuth are not supported; use a token
  header instead.
- Tool results are bounded to 50 KB of text, with the middle removed and the full text saved to a
  temporary file. Images are bounded in count and size, and protocol records over 8 MB are dropped.
  Server stderr and errors shown in Settings are bounded and secret values are redacted.
- Connections survive session switches within one Pi process. The first prompt waits up to 10
  seconds for servers that are still connecting.
- Pi 0.99 and newer include MCP support. There the extension hands each connector to Pi with
  `pi.registerMcpServer()` instead of connecting it, and Pi's `exposure` setting applies.

The extension uses its own tool names and status keys, so it can run beside MCP extensions such as
`pi-mcp-adapter`, which read their own configuration files.

To try it, add a connector with command `node` and the argument
`<repo>/src-tauri/pi-extension/fixtures/echo-server.mjs`, then ask the agent to call
`mcp__<name>__echo`.

## Built-in browser security and limits

- The pane's child webviews load only `http`, `https`, and `about:blank`. The hosts Tauri serves the
  app from (`tauri.localhost`, `ipc.localhost`, `asset.localhost`) are refused, the Tauri
  capability is scoped to the `main` webview, and app commands from any other webview are rejected.
- Popups open in the same tab. Downloads are refused.
- The agent bridge listens on `127.0.0.1` with an OS-assigned port. Every request carries a random
  token generated at launch and passed only to Pi processes the app spawns; the extension removes
  it from the environment before tools run. Requests without the exact token, HTTP requests from web
  pages, oversized lines (over 64 KiB), and slow senders (over 5 s) are rejected.
- Agent limits: URLs up to 4096 characters (absolute `http`/`https` only), selectors up to 1000,
  typed text up to 10,000, page text 20,000 characters by default and 50,000 at most, up to 40
  links per read, JPEG screenshots of the visible viewport at most 1280 px on the longest side and
  2 MiB encoded, navigation waits up to 30 s, scripts 10 s, screenshots 15 s, and any action 60 s.
- The browser profile shares the app's WebView2 user data folder, so site sign-ins persist between
  sessions. Agent actions use your signed-in sessions in the pane; close the pane or sign out of a
  site if you do not want Pi to act there.

## Extension compatibility

Pi Desktop supports extension tools, commands, providers, skills, prompts, displayable custom
messages, and the standardized RPC extension UI protocol. Unknown structured tool data is rendered
generically within explicit depth, collection, string, and byte limits.

Pi's terminal-only themes, shortcuts, custom headers, footers, editors, `ctx.ui.custom()`
components, and extension-provided message or entry renderer functions cannot be reproduced in RPC
mode because Pi does not transmit a declarative renderer for them. Those features remain available
in Pi's terminal UI.

## Performance goals

Release measurements should use a packaged build and a representative 200-message session:

- App shell without Pi: no more than 150 MB private working set.
- App plus one settled Pi process: no more than 250 MB.
- Idle CPU: no more than 1% averaged over 60 seconds.
- No more than 30 IPC/UI commits per second per project while streaming.
- Fewer than 300 rendered transcript/tool rows with a 10,000-entry fixture.
- No main-thread task above 50 ms during normal streaming.
- No unbounded memory growth during repeated switching or a 30-minute idle period.

These are release gates, not guarantees for debug builds.

The terminal adds nothing until it is first opened: xterm.js (about 90 KB gzipped with its CSS) is a
separate lazily loaded chunk, and no PTY, thread, or timer exists without an open tab. ConPTY is
called directly through the existing `windows-sys` dependency, so the terminal adds no Rust crate.
Each open tab costs one shell process, two blocked threads (output reader and exit watcher) with
128 KiB stacks, and one parked async task. Output is sent in frames at most every 34 ms, at most
16 × 8 KiB is queued between the reader and the frame task (a full queue back-pressures the shell),
and each tab keeps 3,000 lines of scrollback.

### Terminal security model

The terminal is an explicit, user-driven session, not a command-execution API. The WebView can only
start one shell from a fixed allow-list (`powershell`, `pwsh`, `cmd`, `gitBash`) in the folder of a
project already registered in app config; Rust resolves the executable and re-validates the folder.
It can then send keystrokes to, resize, or close a session that Rust created. No program path,
argument, or working directory from the WebView is ever executed. Input is capped at 64 KiB per
write and at eight concurrent terminals.

## Troubleshooting

### Pi runtime not found

Confirm that Pi is installed and visible from the same terminal:

```powershell
where.exe pi.cmd
pi --version
```

If needed, open Settings and provide the full path to `pi.cmd`.

### Unsupported runtime: oh-my-pi

Pi Desktop recognizes oh-my-pi (`@oh-my-pi/pi-coding-agent`, the `omp` command) but cannot drive
it. Its RPC mode rejects the `--approve`/`--no-approve` project-trust flags, never sends
`agent_settled`, has no `get_commands` catalog, and keeps logins in its own encrypted store.
Install Pi (`@earendil-works/pi-coding-agent`) alongside it, or choose `pi.cmd` in Settings.

### `link.exe` not found

The selected MSVC Rust host cannot find a complete Visual C++ environment. Install the Visual
Studio C++ desktop workload and Windows SDK, then open a fresh terminal. Alternatively, use an
already configured GNU/MinGW Rust host.

### Port 1420 is already in use

Another Vite or Tauri development process is still running. Close the older development terminal or
desktop instance, then run `pnpm tauri dev` again.

### Vite works but Pi does not connect

Make sure the app was started with `pnpm tauri dev`, not only `pnpm dev`. The browser-only preview
cannot access Tauri commands.

## Contributing

Contributions are welcome. Start with [CONTRIBUTING.md](./CONTRIBUTING.md), then read
[AGENTS.md](./AGENTS.md) for the architectural ownership boundaries, performance constraints,
coding conventions, and expected verification. Participation is governed by the
[Code of Conduct](./CODE_OF_CONDUCT.md).

Pi Desktop is available under the [MIT License](./LICENSE). Please report security issues through
the private process in [SECURITY.md](./SECURITY.md), not a public issue.
