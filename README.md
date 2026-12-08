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
- Send prompts, steer an active run, queue a follow-up, attach images, or abort work.
- Recover once from an unexpected Pi process exit and request a frontend resync when needed.

### Commands and Pi extensions

- Type `/` in the composer to open slash-command autocomplete.
- Use desktop commands: `/new`, `/model`, `/settings`, `/login`, and `/packages`.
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
- Browse the paged official [Pi package catalog](https://pi.dev/packages) in the app, search and
  filter its live results on demand, and install a catalog entry through Pi in one step.
- Launch native `pi config` in a visible terminal for advanced resource filtering, then explicitly
  reload affected Pi processes.
- Quiesce only settled runtimes during mutations and restore exactly the previously running set,
  including after failure or cancellation. No package checks or updates run in the background.

### Built-in browser

- Open the browser pane with the **Browser** button, `Ctrl+Shift+B`, or `/browser`. Plain clicks on
  links in chat open there; `Ctrl`/`Shift`-click opens your system browser instead.
- The pane has tabs (up to six), back/forward/reload/stop, an address bar that accepts URLs,
  `localhost:5173`-style dev servers, or a search, and an "open in your browser" button.
- Pages run in a native WebView2 child webview, not an iframe, so arbitrary sites work without
  loosening the app's Content Security Policy. Webviews are created on first navigation and
  destroyed when the pane closes, so a closed pane holds no browser memory.
- Pi can drive the same pane through the bundled `desktop-browser` Pi extension, which adds
  `browser_navigate`, `browser_read`, `browser_screenshot`, `browser_click`, `browser_type`, and
  `browser_tabs` tools. When Pi acts, the pane opens and shows which project is driving it. These
  are ordinary Pi tools, so Pi's normal tool behaviour and any approval extensions still apply.
- Downloads are disabled in the pane; open the page in your browser to download files.


- Select any model reported by Pi and change the active thinking level.
- Store supported API keys in Windows Credential Manager.
- Detect credentials already managed by Pi and report which source takes precedence.
- Launch Pi's native login flow in an external terminal for OAuth and more complex providers.
- Configure theme, reasoning visibility, Pi executable override, and idle timeout.
- Restore window state and respect the operating system's reduced-motion preference.

### Runtime and safety

- Discover `pi.cmd`, validate Pi 0.80.x compatibility, and allow a manual path override.
- Communicate through Pi's strict line-delimited JSON RPC mode.
- Correlate responses by request ID and tolerate unknown future fields and events.
- Coalesce streaming deltas at a maximum cadence of roughly 33 ms.
- Keep bounded RPC records, image attachments, and stderr diagnostics.
- Assign Pi and its child processes to a Windows Job Object for reliable cleanup.
- Use a restrictive Tauri capability set and Content Security Policy.
- Serve app commands and capabilities to the main webview only; browser-pane pages get no IPC.
- Include no telemetry, analytics, or automatic updater.

## Deliberately out of scope for v1

Pi Desktop does not currently include an embedded editor, terminal, file explorer, changes panel,
session-tree navigator, fork/clone UI, export workflow, or automatic Pi installer.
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
- `@earendil-works/pi-coding-agent` 0.80.x

For an MSVC Rust host, install Visual Studio's **Desktop development with C++** workload and a
Windows SDK. A complete MinGW/GNU Rust host also works for local development.

Install Pi with pnpm:

```powershell
pnpm add -g @earendil-works/pi-coding-agent
pi --version
```

Pi Desktop prefers `pi.cmd` on Windows. If Pi is not on `PATH`, select the executable manually in
Settings.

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
| `Enter` | Send a prompt, steer an active run, or complete a slash command |
| `Alt+Enter` | Queue a follow-up |
| `Shift+Enter` | Insert a newline |
| `Escape` | Dismiss slash suggestions or abort the active run |
| `Up` / `Down` | Move through slash-command suggestions |
| `Tab` | Complete the selected slash command |
| `Shift+Tab` | Cycle the thinking level |
| `Ctrl+L` | Open the model picker |
| `Ctrl+K` | Open the command palette |
| `Ctrl+B` | Toggle the sidebar |
| `Ctrl+Shift+B` | Open or close the built-in browser |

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
  |
  |  stdin/stdout JSONL RPC
  v
Pi CLI process (one selected chat plus at most three working background chats per project)
  |-- models and providers
  |-- tools and extensions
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
  stores/app-store.ts      Normalized frontend event reducer/store
  styles.css               Design tokens and application styling

src-tauri/
  src/commands.rs          Public Tauri command handlers
  src/browser/             Browser pane webviews, URL policy, and the agent loopback bridge
  resources/pi-extensions/ Pi extension bundled with the app (browser tools)
  src/manager.rs           Pi processes, RPC, batching, recovery, idle reaper
  src/packages.rs          Pi-owned package listing, mutation, cancellation, and restart handling
  src/projection.rs        Bounded generic tool, custom-message, and extension projections
  src/sessions.rs          Session discovery, indexing, and paging
  src/config.rs            Atomic non-secret application configuration
  src/credentials.rs       Windows Credential Manager integration
  src/providers.rs         Supported provider environment-key registry
  src/windows_job.rs       Windows child-process tree cleanup
  capabilities/            Minimum Tauri window permissions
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

## Troubleshooting

### Pi runtime not found

Confirm that Pi is installed and visible from the same terminal:

```powershell
where.exe pi.cmd
pi --version
```

If needed, open Settings and provide the full path to `pi.cmd`.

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
