# File viewer/editor, clickable chat paths, and document attachments

Date: 2026-12-11 · Status: draft for approval

## Intent

Pi Desktop is growing toward Claude Desktop parity (user direction, 2026-12-08) while staying very
lightweight and keeping its terminal-esque look. Three gaps remain around files:

1. There is no way to look at, or quickly fix, a project file inside the app. "Open" goes to VS Code
   or the default app.
2. File paths in chat (Markdown links, inline code like `src/app.tsx:42`, tool-card paths) do
   nothing when clicked. Web links already open in the Browser tab.
3. Only images can be attached. Other files dropped on the composer become bare `@path` text.

Success means you can click a path the agent mentions and land on that line, edit and save a file
without leaving the app, and attach a text document so the model actually sees its contents.

## Goals

- A **Files** tab in the existing right-side dock: open, view with light syntax colouring, edit,
  and save project files.
- **Quick open** (`Ctrl+P`) to find a project file by fuzzy name.
- Paths in chat open in the Files tab at the referenced line. URLs keep their current behaviour.
- The composer attaches **any file**. Images go as today. Text documents are inlined Pi-style.
  Other binaries (PDF, Word, …) go as a path reference.

## Non-goals

- No file tree or explorer, no create/rename/delete of files, no multi-file search/replace.
- No full code editor (CodeMirror/Monaco); the user chose the light editor.
- No PDF/Word text extraction in v1 (Pi's `read` tool can't read them either; extraction would add a
  Rust dependency). It is a possible follow-up.
- No viewing or editing files outside the open project. (Attachments are different: like images
  today, you may attach any file you pick or drop, from anywhere.)

## Anti-goals (a failure even if it works)

- A permanently mounted or polling editor; anything running while the Files tab is hidden.
- A silent overwrite of a file Pi changed after you opened it.
- Huge user bubbles in the transcript because an attached document's text was inlined.
- New dependencies with a noticeable bundle or memory cost.

## Constraints (from AGENTS.md and the user)

- Rust validates every WebView-supplied path (reuse `changes::validate_relative_path` +
  `resolve_inside`). It does all reads and writes, bounded.
- Only the visible dock tab is mounted. Nothing runs while the dock is closed.
- No timers in React, no animation during streaming, WCAG AA colours, both themes, a narrow window.
- Treat file contents and paths from chat as untrusted display data.

## Approaches considered

| Approach | Trade-off | Decision |
| --- | --- | --- |
| Light editor: `<textarea>` + line gutter; view mode reuses `highlightLine` from `lib/changes.ts`, virtualized | ~0 KB added; no folding or multi-cursor | **Chosen** by the user |
| CodeMirror 6, lazy-loaded | Real editor; +150–300 KB, more memory per file | Rejected (weight) |
| Only open files externally (status quo) | Nothing to build; leaves the app to view anything | Rejected |

For document attachments: inlining text in Rust using Pi's own CLI format
(`<file name="…">…</file>`, as in Pi's `cli/file-processor.js`) was chosen over sending only `@path`
mentions. Pi's RPC `prompt` takes only text and images, and a mention relies on the agent choosing to
read the file.

## Design

### Rust (new `src-tauri/src/project_files.rs`, commands in `commands.rs`, registered in `lib.rs`)

- `read_project_file(project_id, path) -> ProjectFile`.
  - `path` may be project-relative, or absolute but inside the project. Absolute paths are made
    relative, then validated like `changes.rs` paths. Refuse paths outside the project, under `.git`,
    or that are not files.
  - `ProjectFile { path (relative, `/`), kind: "text" | "image" | "binary", content?: String,
    lineEnding: "lf" | "crlf", bom: bool, bytes: u64, modifiedMs: u64, tooLarge: bool }`.
  - Text: ≤ 2 MB and valid UTF-8 (BOM stripped and reported; CRLF normalised to LF and reported).
    Larger → `tooLarge`, no content. Invalid UTF-8 or NUL bytes in the first 8 KB → `binary`.
  - Images (png/jpg/gif/webp, detected by magic bytes; svg as text): kind `image`, no content. The
    frontend fetches the bytes separately (below).
- `read_project_image(project_id, path) -> raw bytes` (`tauri::ipc::Response`, ≤ 20 MB), shown via a
  `blob:` URL (already allowed by the CSP) and revoked on close.
- `write_project_file(project_id, path, content, expectedModifiedMs) -> { modifiedMs }`.
  - Only existing text files. Refuse if the file's mtime ≠ `expectedModifiedMs` (a "changed on disk"
    error with a distinct code the UI recognises).
  - Restore the original line ending and BOM, then write atomically (temp file in the same folder +
    rename). ≤ 2 MB.
- Quick open reuses `file_mentions::search` through a new `search_project_files` command, or the
  existing mention command if it already returns what is needed.
- `send_prompt` gains `files: Vec<String>` (absolute paths chosen in the composer). For each:
  - image → existing `encode_image` path;
  - text (UTF-8, ≤ 256 KB each, ≤ 1 MB total per prompt) → prepend
    `<file name="ABS_PATH">\n…\n</file>\n` to the message, as Pi's CLI does;
  - other → prepend `<file name="ABS_PATH"></file>` plus nothing else, so the agent knows the path.
  - Too large → an actionable error before anything is sent. Max 10 files per prompt.
  - Attachments can come from anywhere you choose (as images can today). Rust checks only that each is
    an existing regular file within the bounds; it never lists or reads anything else nearby. The
    project-path rules apply to the viewer and editor, not to attachments.
  - The same `files` argument applies to `prompt`, `steer` and `follow_up`. Queued and pending
    message text shown in the UI goes through the same `<file>` stripping as the transcript.
- **Transcript projection** (`projection.rs` / session loading and live user-message events): Rust
  replaces each leading `<file name="P">…</file>` block in a user message with an attachment entry
  `{ name: P }` and removes the inlined text before IPC. The WebView never holds attached document
  text. This keeps the 200-entry transcript bounded. Edit-and-resend re-attaches those paths from
  disk; a path that no longer exists is dropped with a notice.

### Frontend

- `dock-store.ts`: add a `"files"` tab (shortcut `Ctrl+Shift+E`; `Ctrl+P` opens quick open on it).
- New `stores/files-store.ts` (WebView-local, per project, bounded): up to 8 open files
  `{ path, file metadata, draft?: string, dirty, scrollToLine? }`, the active path, and an
  `openFile(projectId, path, line?)` action used by chat links, tool cards and quick open. The active
  file keeps its content. An inactive file keeps its draft only if it is dirty; clean inactive files
  hold metadata only and are re-read when shown. Drafts across files are capped at 4 MB total. If a
  switch would exceed the cap, the Save / Discard / Cancel dialog appears first.
- New `components/files-panel.tsx` (lazy, like `ChangesPanel`):
  - Header: quick-open input/button, a compact strip of open files (dirty dot, close ×), and actions:
    Edit/View toggle, Save (Ctrl+S), Open externally (existing `open_changed_file` behaviour),
    Copy path.
  - **View mode** (default): `@tanstack/react-virtual` rows with a line-number gutter and
    `highlightLine` tokens; a target line is scrolled to and marked.
  - **Edit mode**: one `<textarea>` with a synced line-number gutter (no highlight overlay, so large
    files stay cheap), Tab inserts two spaces or the file's indent, Ctrl+S saves. Esc leaves edit
    mode first. A second Esc closes the dock as today.
  - Image kind: the image centred, fit to width, with its size. Binary or too large: a short
    explanation plus "Open externally".
  - Freshness: re-read the active file when the tab opens, when a non-read-only tool that touched
    that path completes (the same hook the Changes panel uses), and on settle. If clean, reload
    silently. If dirty, show a bar: "Pi changed this file. Reload (discard your edits) · Keep
    editing". Save then fails with the conflict until you reload or choose "Overwrite".
  - Closing a dirty file or the dock: a confirm dialog (Save / Discard / Cancel).
- **Chat paths** (`markdown-body.tsx`, `tool-card.tsx`):
  - Markdown links whose `href` is not `http(s)`/`mailto` (relative path, absolute path,
    `file://`) → `filesStore.openFile`, parsing `#L42`, `:42` or `:42:7` for the line.
  - Inline code that looks like a path (`[\w./\\-]+\.\w{1,8}` with optional `:line`, no spaces,
    max 260 chars) renders as a link-styled button. A click tries to open it; a "not found in this
    project" message is shown if it fails. No disk check happens while rendering.
  - Read/write/edit tool-card summaries: the path becomes clickable.
  - Ctrl/Shift-click on any of these opens the file externally, mirroring the URL behaviour.
- **Composer** (`composer.tsx`): the image button becomes "Attach files" (any type, multi-select).
  Drops and pastes of non-image files attach them as chips instead of `@mentions`; `@` typing stays
  for references. Chips show an icon by kind and the name, with remove ×. The send path passes
  `files` to `appStore.send` → bridge → Rust.
- **Transcript** (`message-item.tsx`): user messages show their attachment entries (from Rust's
  projection above) as compact chips. A click opens the file in Files if it is inside the project.
  Outside files are shown with their name and full path as a tooltip, and can't be clicked. This also
  covers prompts sent from the CLI with `@file`.

### Tests

- Rust: path resolution (absolute inside/outside, `..`, `.git`, ADS), binary/too-large detection,
  CRLF + BOM round-trip, conflict on mtime mismatch, atomic write, prompt file inlining and bounds.
- Frontend: files-store open/close/dirty/bounded list, link/inline-code path parsing (`#L`, `:line`),
  edit-mode Esc behaviour, conflict bar, composer chips for mixed drops, `<file>` stripping in user
  messages, dock tab keyboard behaviour with the fourth tab.

### Docs

README: a new "Files" section under Side dock, the attachment behaviour, and the shortcuts.
AGENTS.md: the repository map entries and a scope note that a light file editor is in scope, with
these bounds.

## Calls made by me (not the user)

- Files is a dock tab, not a separate pane or window.
- Quick open plus open tabs, no tree.
- Limits: 2 MB view/edit, 20 MB images, 256 KB per inlined document, 1 MB per prompt, 10 files,
  8 open files.
- PDF/Word attach as a path only.
- Shortcuts `Ctrl+Shift+E` (Files) and `Ctrl+P` (quick open); both are unused today.
- Attachments from anywhere; viewing and editing only inside the project.
- Several files may be dirty at once, with drafts capped at 4 MB total.
- Attachments also work when steering or sending follow-ups.
- Rust strips inlined document text from user messages before IPC; the UI shows chips.

## Left to the builder

Component and CSS structure, exact copy, icon choices (lucide), and whether quick open is an inline
input or a small popover. The visual design follows `docs/design-motion.md` and the user's standing
rule that UI work uses Fable and the design skills.
