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

### Models, credentials, and settings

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
  src/manager.rs           Pi processes, RPC, batching, recovery, idle reaper
  src/packages.rs          Pi-owned package listing, mutation, cancellation, and restart handling
  src/connectors.rs        MCP connector validation, import, secrets, and launch manifest
  pi-extension/            Bundled Pi extension that connects MCP servers inside Pi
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
