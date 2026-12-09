# Changelog

All notable changes to Pi Desktop are documented here.

## Unreleased

### Added

- Message actions: copy, edit and resend, retry the latest reply, and fork from a message through
  Pi's own `fork`/`clone` RPC (a new Pi session; the original is kept). Export a chat to Markdown.
- Native Windows notifications when a run finishes or Pi needs input while the window is in the
  background, with a setting to turn them off.
- Tray icon, a configurable global quick-entry hotkey (default `Ctrl+Alt+P`), and an optional
  close/minimise-to-tray mode.
- Paste or drag images into the composer, drop files as `@path` mentions, and fuzzy `@` completion
  of project paths computed in Rust with a bounded walk.
- Pin, rename, and archive chats; bounded, paged full-text search across a project's chats with no
  persistent index.
- View and edit project and global Pi context files (`AGENTS.md`, `CLAUDE.md`, `SYSTEM.md`) in the
  app.
- Keyboard shortcut overlay (`Ctrl+/`), `Ctrl+N` for a new chat, `Ctrl+Shift+F` to search chats,
  Up-arrow prompt history, and per-chat draft persistence.
- Built-in browser pane (WebView2 child webview) with tabs, navigation, chat-link handling, and
  local dev-server preview. Pi can drive it through the bundled `desktop-browser` extension
  (`browser_navigate`, `browser_read`, `browser_screenshot`, `browser_click`, `browser_type`,
  `browser_tabs`) over an authenticated loopback bridge.

- Built-in Pi updater in the package manager: check npm on demand, update Pi to the newest
  release this build supports (pinned, through Pi's own installer logic), and refresh Pi's model
  catalogs. Newer unsupported Pi series are reported, not installed.

### Changed

- Supported Pi versions are now 0.80.x and 1.0–1.8 (validated against Pi 1.8.0, npm's current
  release). The updater offers Pi 1.8 to Pi 0.80 installs and marks it as a major update; Pi 1.9 and
  newer are reported as needing a newer Pi Desktop. Pi 0.81–0.99 are not supported.
- Pi 1.x protocol differences are handled: the per-run system-prompt message is kept out of the
  transcript, chat summaries and exports; prompt dispositions decide when a chat can be idle; an
  aborted run raises no "finished" notification; duplicate `agent_end` and tool-result payloads are
  stripped before IPC. See README, "Supported Pi versions".
- The updater uses the self-update command you configured for Pi 1.5+ and, like `pi update`,
  updates only npm and pnpm installs on Windows.
- Account folders share Pi 1.x's `mcp.json`; MCP sign-ins stay per account.
- The sign-in helper passes Pi's own device ID, as Pi's `/login` does; Pi 1.x's "Sign in with
  ChatGPT" (`openai`) requires it.

### Fixed

- Signing in to a subscription account opened a visible Pi console where you had to type `/login`.
  Sign-in now runs Pi's own login in the background; the browser opens on its own and any code Pi
  needs is entered in Settings. The external "Pi login" terminal button was removed.

- The package catalog showed only an error because pi.dev now rejects non-browser clients with a
  challenge (HTTP 403). The catalog now reads the same `pi-package` packages from the public npm
  registry search API. The sort control was removed because npm cannot sort the whole catalog by
  date or name, and the HTML parser dependency is gone.

## 0.2.0 - 2026-07-25

Second Windows preview focused on responsive multi-session work and lower startup latency.

### Added

- Keep up to three bounded background Pi processes alive for chats that are still working while a
  different chat is selected.
- Show per-session running and attention states and restore background extension requests when a
  chat is reopened.
- Detect subagent tool/custom-message payloads and present compact fleet summaries with focused
  per-agent detail views.
- Persist bounded, derived session-summary and command caches for a faster warm start without
  copying transcripts into app configuration.
- Add public contribution guidance, community standards, issue forms, and a pull-request template.

### Changed

- Make new-session and session-switch transitions immediate in the UI while Rust safely reconciles
  active, detached, and settled Pi runtimes.
- Move credential checks off the startup path and avoid launching Pi solely to read a standard
  global package version.
- Anchor the jump-to-latest control directly above the composer and keep session deletion controls
  attached to the session being deleted.

### Distribution note

The `0.2.0` installer remains unsigned. Verify the published SHA-256 checksum before running it;
Windows SmartScreen may show an unknown-publisher warning.

## 0.1.0 - 2026-07-19

First preview release.

### Included

- Windows-first Tauri desktop client for Pi 0.80.x.
- Multi-project chat, session paging, models, thinking levels, images, queue control, and recovery.
- Safe completed Markdown and bounded adaptive rendering for built-in and extension tools.
- Pi extension commands, UI requests, widgets, notifications, and displayable custom messages.
- Pi package listing, catalog browsing, installation, removal, updates, cancellation, and reloads.
- Windows Credential Manager integration and native Pi login/configuration flows.
- Bounded JSONL framing, streaming batches, session indexes, diagnostics, and process trees.

### Distribution note

The `0.1.0` installer is an unsigned preview build. Verify the published SHA-256 checksum before
running it. A trusted Authenticode certificate is required before promoting a later build to a
stable public release.
