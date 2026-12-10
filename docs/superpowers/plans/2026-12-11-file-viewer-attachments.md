# File viewer/editor, clickable chat paths, and document attachments — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add a Files dock tab (view + light edit + quick open), make file paths in chat open in it, and let the composer attach any file, with text documents inlined Pi-style.

**Architecture:** Rust gains `project_files.rs` (validated, bounded read/write) and prompt-attachment inlining in `manager.rs`, and strips inlined file text from user messages in `projection.rs`. React gains a `files-store.ts` (open files, drafts), a lazy `files-panel.tsx` dock tab, path detection in `lib/file-links.ts`, and composer and message chips.

**Tech Stack:** Tauri 2, Rust (serde, tokio, uuid, tempfile for tests), React 19, `useSyncExternalStore` stores, `@tanstack/react-virtual`, vitest + Testing Library. No new dependencies.

**Spec:** `docs/superpowers/specs/2026-12-11-file-viewer-attachments-design.md`

## Global Constraints

- No new npm or Cargo dependencies. pnpm only.
- Limits: view/edit text ≤ 2 MB (`MAX_VIEW_BYTES = 2 * 1024 * 1024`); image view ≤ 20 MB; inlined document ≤ 256 KB each (`MAX_INLINE_FILE_BYTES = 256 * 1024`); ≤ 1 MB inlined per prompt (`MAX_INLINE_TOTAL_BYTES = 1024 * 1024`); ≤ 10 files per prompt (`MAX_FILES_PER_PROMPT = 10`, images included); ≤ 8 open files (`MAX_OPEN_FILES = 8`); drafts ≤ 4 MB total (`MAX_DRAFT_BYTES = 4 * 1024 * 1024`).
- Viewer/editor paths: project-relative after normalisation, validated with `changes::validate_relative_path` + `changes::resolve_inside`. Never under `.git`, never outside the project.
- Attachment paths: any existing regular file the user chose. Never read anything else.
- Inlined format, matching Pi's CLI: `<file name="ABS_PATH">\n{content}\n</file>\n` for text, `<file name="ABS_PATH"></file>\n` for images and binaries. Blocks are prepended to the message text in attachment order.
- Only the shown dock tab is mounted. No timers or polling in React. No animation while streaming.
- Shortcuts: `Ctrl+Shift+E` toggles the Files tab; `Ctrl+P` opens quick open (and shows the Files tab).
- Text colours follow the `styles.css` tokens (WCAG AA). Both themes. Hairline borders, no shadows.
- UI work (Task 6 visual pass) follows the user's standing rule: Fable model + frontend-design/craft/antislop skills.

## Review Focus

1. **CRLF/BOM files saved from the editor** must round-trip byte-identical apart from the edit (Windows repos are mostly CRLF). → Task 1 test `write_round_trips_crlf_and_bom`.
2. **A path in chat that is absolute but uses `\` and a different drive-letter case** (`d:\repo\src\a.ts` vs `D:\repo`) must open. → Task 1 test `normalizes_absolute_paths_inside_project`; Task 5 test `parses windows absolute paths with line`.
3. **Pi edits the open file while you have unsaved edits**: no silent loss either way. → Task 4 test `marks conflict when Pi changes a dirty file`.
4. **A message whose user text literally contains `<file name=` mid-text** (e.g. the user pastes XML) must not be mangled. Only *leading* blocks are stripped. → Task 2 test `keeps_file_tags_that_are_not_leading`.
5. **Dropping a folder or a 50 MB log** on the composer gives a clear error before send, not a hang. → Task 3 test `rejects_directories_and_oversized_text`.

---

### Task 1: Rust project file read/write

**Files:**
- Create: `src-tauri/src/project_files.rs`
- Modify: `src-tauri/src/models.rs` (add `ProjectFile`, `ProjectFileKind`, `SavedProjectFile`)
- Modify: `src-tauri/src/commands.rs` (three commands), `src-tauri/src/lib.rs` (`mod project_files;` + register)
- Test: unit tests inside `project_files.rs`

**Interfaces:**
- Produces (Rust):
  - `pub fn to_project_relative(project: &Path, input: &str) -> AppResult<String>`: accepts a relative path or an absolute path inside `project` (case-insensitive prefix on Windows, `\` or `/`), strips `@`, `file://`, and a trailing `:line[:col]` / `#Lline`. Returns a validated `/` path.
  - `pub fn read_file(project: &Path, input: &str) -> AppResult<ProjectFile>`
  - `pub fn read_image(project: &Path, input: &str) -> AppResult<Vec<u8>>`
  - `pub fn write_file(project: &Path, input: &str, content: &str, expected_modified_ms: u64) -> AppResult<SavedProjectFile>`
  - Error for a stale write: `AppError::Message` whose text starts with `"FILE_CHANGED_ON_DISK:"`.
- Produces (IPC, camelCase):
  - `read_project_file(projectId, path) -> ProjectFile`
  - `read_project_image(projectId, path) -> ArrayBuffer` (return `tauri::ipc::Response`)
  - `write_project_file(projectId, path, content, expectedModifiedMs) -> SavedProjectFile`
  - `ProjectFile { path: String, kind: "text"|"image"|"binary", content: Option<String>, lineEnding: "lf"|"crlf", bom: bool, bytes: u64, modifiedMs: u64, tooLarge: bool }`
  - `SavedProjectFile { modifiedMs: u64, bytes: u64 }`

- [ ] **Step 1: Write failing tests** in `project_files.rs` using `tempfile::tempdir()`:
  - `normalizes_absolute_paths_inside_project`: with root `R`, `to_project_relative(R, &format!("{}\\src\\a.ts:12", R.display()))` → `"src/a.ts"`; a lowercase-drive variant also works on Windows (`#[cfg(windows)]`); `"C:\\elsewhere\\x.ts"` → Err; `"../x"` → Err; `".git/config"` → Err; `"file:///R/src/a.ts#L3"` → `"src/a.ts"`.
  - `reads_text_with_crlf_and_bom`: a file with bytes `EF BB BF "a\r\nb\r\n"` → `kind == Text`, `content == Some("a\nb\n")`, `line_ending == Crlf`, `bom == true`.
  - `detects_binary_and_images`: a NUL byte in the first 8 KB → `Binary`, `content == None`; PNG magic → `Image`; `.svg` with text → `Text`.
  - `flags_too_large`: 2 MB + 1 bytes of `a` → `too_large == true`, `content == None`.
  - `write_round_trips_crlf_and_bom`: read the CRLF+BOM file, write `"a\nc\n"` with the returned `modified_ms` → on-disk bytes `EF BB BF "a\r\nc\r\n"`.
  - `write_refuses_stale_mtime`: write with `expected_modified_ms - 1` (or after touching the file) → Err starting with `FILE_CHANGED_ON_DISK:`.
  - `write_refuses_missing_and_oversized`: a non-existent path → Err; content > 2 MB → Err.
- [ ] **Step 2: Run** `cd src-tauri && cargo test project_files` → FAIL (module missing).
- [ ] **Step 3: Implement.** Reuse `changes::validate_relative_path` and `changes::resolve_inside` (make them `pub(crate)` if needed). Image detection reuses `attachments::image_extension`. Binary = invalid UTF-8 or contains `\0` in the first 8 KB. `modified_ms` from `metadata.modified()` as ms since the epoch. Atomic write: write `.{name}.pi-tmp-{uuid}` in the same folder, then `std::fs::rename` (replaces on Windows via MoveFileEx semantics in std). Remove the temp file on error. Commands use `spawn_blocking`, and `project_path(&state, &project_id)` as `open_changed_file` does.
- [ ] **Step 4: Run** `cargo test project_files` → PASS; `pnpm rust:check` and `pnpm rust:lint` → clean.
- [ ] **Step 5: Commit** `feat(files): validated project file read/write commands`.

### Task 2: Strip inlined attachments from user messages (Rust projection)

**Files:**
- Modify: `src-tauri/src/projection.rs` (`project_message`, new helper + tests)

**Interfaces:**
- Produces: projected user messages gain `"attachments": [{ "name": "<path as written>" }]` (omitted when empty). The leading `<file …>…</file>` blocks are removed from the first text block (or the string `content`). User `image` content blocks get their `data` replaced by `""` and `"dataOmitted": true` (the transcript never shows them, and this keeps base64 off IPC).
- `pub fn split_leading_file_blocks(text: &str) -> (Vec<String>, &str)`: returns the names and the remaining text.

- [ ] **Step 1: Write failing tests:**
  - `strips_leading_file_blocks`: `"<file name=\"C:/a.md\">\nhello\n</file>\n<file name=\"C:/b.png\"></file>\nfix it"` → names `["C:/a.md","C:/b.png"]`, rest `"fix it"`.
  - `keeps_file_tags_that_are_not_leading`: `"see <file name=\"x\">y</file>"` → no names, text unchanged.
  - `unterminated_block_is_left_alone`: `"<file name=\"x\">abc"` → unchanged.
  - `projects_user_message_attachments`: `project_message` on `{"role":"user","content":[{"type":"text","text":"<file name=\"a\"></file>\nhi"},{"type":"image","data":"AAAA","mimeType":"image/png"}]}` → text `"hi"`, `attachments == [{"name":"a"}]`, image `data == ""`, `dataOmitted == true`.
  - String `content` variant behaves the same.
- [ ] **Step 2: Run** `cargo test projection` → FAIL.
- [ ] **Step 3: Implement** in `project_message` for `role == "user"`. The name attribute is the text between `<file name="` and the next `">`. The block ends at the first `</file>` after it, followed by an optional `\n`. Stop at the first non-block (skip only `\n` between blocks). Cap at 32 names.
- [ ] **Step 4: Run** `cargo test projection` → PASS.
- [ ] **Step 5: Commit** `feat(files): strip inlined attachments from user messages before IPC`.

### Task 3: Prompt attachments (Rust send path + bridge)

**Files:**
- Modify: `src-tauri/src/models.rs` (`PromptImage` → keep the name, used as a general attachment `{ path }`)
- Modify: `src-tauri/src/manager.rs` (`send_prompt`, new `fn build_attachments(paths: &[PathBuf]) -> AppResult<(String, Vec<Value>)>`)
- Modify: `src/lib/bridge.ts` (no signature change; `images` now carries any file path. Rename the param to `attachments` in the three wrappers for clarity, keeping the IPC key `images` so Rust is unchanged)
- Test: `manager.rs` unit tests

**Interfaces:**
- Consumes: `attachments::image_extension`, `encode_image`.
- Produces: `send_prompt(project_id, command_type, text, images: Vec<PromptImage>)` now accepts any file. For each path in order: an image (magic bytes) → an encoded image block plus a `<file name="ABS"></file>\n` reference line; UTF-8 text without NUL → an inlined block; anything else → a reference line only. The prefix is prepended to `text`. Errors before any RPC:
  - more than 10 paths → `"Attach no more than 10 files at once"`
  - not a regular file → `"{name} is a folder or no longer exists"`
  - text > 256 KB → `"{name} is larger than 256 KB; mention it with @ so Pi can read it instead"`
  - total inlined > 1 MB → `"Attached text is limited to 1 MB per message"`

- [ ] **Step 1: Write failing tests** for `build_attachments` with temp files:
  - `inlines_text_and_references_images_and_binaries` → the exact prefix string for `[a.md ("hi"), b.png (PNG magic), c.pdf ("%PDF\0…")]` is `<file name="{a}">\nhi\n</file>\n<file name="{b}"></file>\n<file name="{c}"></file>\n`, with one image block.
  - `rejects_directories_and_oversized_text` → a directory → Err containing "folder"; a 256 KB + 1 text file → Err containing "256 KB"; three 400 KB… (use 5 × 250 KB) → Err containing "1 MB"; 11 paths → Err containing "10 files".
  - `strips_bom_from_inlined_text`.
- [ ] **Step 2: Run** `cargo test build_attachments` → FAIL.
- [ ] **Step 3: Implement** `build_attachments` and use it in `send_prompt`. An empty `text` with attachments is allowed. Replace the old `MAX_IMAGES_PER_PROMPT` check with the 10-file check.
- [ ] **Step 4: Run** `cargo test` (full manager tests) → PASS; `pnpm rust:lint` clean.
- [ ] **Step 5: Commit** `feat(files): attach any file to prompts, inlining text documents`.

### Task 4: Files store + dock tab + panel

**Files:**
- Modify: `src/stores/dock-store.ts` (add `"files"` to `DockTab`/`DOCK_TABS` after `"changes"`, shortcut key `e`)
- Create: `src/stores/files-store.ts`, `src/stores/files-store.test.ts`
- Create: `src/components/files-panel.tsx`, `src/components/files-panel.test.tsx`
- Modify: `src/components/dock.tsx` (lazy `FilesPanel`, label "Files", `Ctrl+Shift+E`, needs-project text "Open a project to view and edit its files.")
- Modify: `src/lib/bridge.ts`, `src/lib/types.ts` (`ProjectFile`, `SavedProjectFile`, `readProjectFile`, `readProjectImage`, `writeProjectFile`)
- Modify: `src/app.tsx` (`Ctrl+P` → `filesStore.requestQuickOpen()` + `dockStore.show("files")`), `src/components/shortcut-help.tsx` (two rows), `src/components/workspace-header.tsx` (a Files button beside the others, if the header has per-tab buttons)
- Modify: `src/styles.css` (files panel styles using the existing tokens)

**Interfaces:**
- Consumes: Task 1 commands; `highlightLine`, `languageFor` from `lib/changes.ts`; `chatFileChanges`, `pathKey` from `lib/changes.ts`; the existing mention-search bridge call used by the composer's `@` completion, for quick open.
- Produces (`files-store.ts`):
  - `interface OpenFile { path: string; file: ProjectFile | null; draft: string | null; dirty: boolean; conflict: boolean; error: string | null; line: number | null }`
  - `interface FilesState { projectId: string | null; files: OpenFile[]; active: string | null; editing: boolean; quickOpen: boolean }`
  - `filesStore.openFile(projectId: string, path: string, line?: number): Promise<void>`: normalises through Rust (the read returns the relative path), dedupes by `pathKey`, makes it active, evicts the oldest clean file beyond 8 (if all 8 are dirty, refuses with a notice), and shows the dock (`dockStore.show("files")`).
  - `filesStore.setDraft(text: string)`, `save(): Promise<void>`, `reload(): Promise<void>`, `overwrite(): Promise<void>`, `close(path: string): void` (the caller confirms when dirty), `setEditing(on: boolean)`, `requestQuickOpen()`, `closeQuickOpen()`, `refreshIfTouched(projectId: string, touchedPaths: string[]): Promise<void>`, `hasDirty(): boolean`, `useFilesStore(selector)`.
  - Clean inactive files drop `file.content` (keep metadata). Drafts are kept only while dirty, total ≤ 4 MB; `setActive` on a switch that would break the cap returns `"confirm"` so the panel shows the dialog.
  - A project switch resets the state (drafts too, after the confirm in the panel).
- Panel behaviour (from the spec): view mode is virtualized highlighted rows with a gutter, and the target line is scrolled to and marked. Edit mode is a `<textarea>` + gutter; Tab inserts two spaces; Ctrl+S saves; Esc leaves edit mode and is `preventDefault`ed so the dock stays open. Images are displayed via `URL.createObjectURL(new Blob([bytes]))` and revoked on change/unmount. Binary/too-large shows a short message + "Open externally" (`desktop.openChangedFile`). The conflict bar reads "Pi changed this file on disk." with the actions **Reload** (discard edits) and **Overwrite**. Header actions: quick open, Edit/View, Save, Open externally, Copy path. Closing a dirty file opens a Radix dialog with Save / Discard / Cancel.
- Freshness: the panel computes `touched = chatFileChanges(runtime.messages, project.path)` and calls `refreshIfTouched` when a touched entry for the active path changes its `toolIds` length, and on `runtime.isSettled` rising. Clean → silent reload. Dirty → `conflict = true`.

- [ ] **Step 1: Write failing store tests** (`files-store.test.ts`, mocking `@/lib/bridge`):
  - `opens a file and makes it active`, `dedupes paths case-insensitively`, `evicts the oldest clean file past 8`, `refuses a 9th file when all are dirty`.
  - `marks conflict when Pi changes a dirty file`: dirty draft + `refreshIfTouched` returning a newer `modifiedMs` → `conflict === true`, draft kept; clean → content replaced, no conflict.
  - `save sends expectedModifiedMs and clears dirty`; `save maps FILE_CHANGED_ON_DISK to conflict`.
  - `drops content of clean inactive files`.
- [ ] **Step 2: Run** `pnpm vitest run src/stores/files-store.test.ts` → FAIL.
- [ ] **Step 3: Implement** `files-store.ts` and the bridge/types additions.
- [ ] **Step 4: Run** → PASS.
- [ ] **Step 5: Write failing panel/dock tests** (`files-panel.test.tsx`, plus additions to `dock.test.tsx`): the dock shows 4 tabs and `Ctrl+Shift+E` toggles Files; the panel renders line numbers and marks `line`; Edit then Esc leaves edit mode and the dock stays open; Ctrl+S calls `save`; the conflict bar buttons call `reload`/`overwrite`; closing a dirty tab shows the dialog.
- [ ] **Step 6: Implement** `files-panel.tsx`, dock wiring, shortcuts, and CSS. Then run `pnpm vitest run src/components/files-panel.test.tsx src/components/dock.test.tsx` → PASS.
- [ ] **Step 7: Commit** `feat(files): Files dock tab with viewer, light editor and quick open`.

### Task 5: Clickable paths in chat

**Files:**
- Create: `src/lib/file-links.ts`, `src/lib/file-links.test.ts`
- Modify: `src/components/markdown-body.tsx` (`Link`, `Code` inline branch)
- Modify: `src/components/tool-card.tsx` (the read/write/edit/ls summary path becomes a button)
- Test: `src/components/message-item.test.tsx` / `tool-card.test.tsx` additions

**Interfaces:**
- Produces:
  - `parseFileTarget(raw: string): { path: string; line: number | null } | null`: accepts `src/a.ts`, `src/a.ts:42`, `src/a.ts:42:7`, `src/a.ts#L42`, `./a.ts`, `D:\repo\a.ts:3`, `file:///D:/repo/a.ts`. Rejects `http(s):`, `mailto:`, strings with whitespace, strings over 260 characters, and strings without a `.ext` (1–8 word characters) unless they are a known extensionless name (`Dockerfile`, `Makefile`, `.env*`).
  - `looksLikeFilePath(text: string): boolean` (for inline code) = `parseFileTarget(text) !== null` and (contains `/` or `\`, or matches `^[\w.-]+\.\w{1,8}(:\d+)?$`).
  - `openFileTarget(raw: string, event?: { ctrlKey: boolean; shiftKey: boolean; metaKey: boolean }): void`: uses the active project. A modifier key → `desktop.openChangedFile` on the relative path (errors shown with `appStore.showError`); otherwise `filesStore.openFile(projectId, path, line)`. A failure shows "Couldn't find {path} in this project."
- [ ] **Step 1: Write failing tests** `file-links.test.ts`: the cases above, including `parses windows absolute paths with line` (`D:\repo\src\a.ts:12` → `{ path: "D:\\repo\\src\\a.ts", line: 12 }`; Rust makes it relative), `rejects urls and prose` (`https://x.y`, `hello world`, `v1.2`, `e.g.`), and `accepts #L anchors`.
- [ ] **Step 2: Run** → FAIL. **Step 3: Implement.** **Step 4: Run** → PASS.
- [ ] **Step 5:** Wire `Link` (a non-URL href that parses → a button-like `<a>` calling `openFileTarget`) and `Code` inline (`looksLikeFilePath` → `<button className="inline-code file-link">`). Wire the tool-card summary for `read/write/edit/ls` as a `<button>` that stops propagation so the card doesn't toggle. Add tests: clicking `` `src/a.ts:3` `` in Markdown calls `filesStore.openFile(projectId, "src/a.ts", 3)`; Ctrl-click calls `openChangedFile`.
- [ ] **Step 6: Run** `pnpm test` → PASS. **Commit** `feat(files): open file paths from chat in the Files tab`.

### Task 6: Composer attachments and transcript chips

**Files:**
- Modify: `src/components/composer.tsx` (`images` → `attachments`, any file type, chips by kind, dialog without filter, drops/pastes of non-images attach instead of `@mention`)
- Modify: `src/lib/mentions.ts` (keep `isImagePath`; add `attachmentKind(path): "image" | "text" | "file"` by extension, for chip icons only)
- Modify: `src/lib/types.ts` (`MessageItem.attachments?: { name: string }[]`), `src/stores/app-store.ts` (copy `message.attachments` in `normalizeMessages` and the user `message_end` path; keep it bounded at 32)
- Modify: `src/components/message-item.tsx` (user chips; a click opens via `openFileTarget(name)` when `relativeToProject(name).external === false`, otherwise not clickable with `title={name}`)
- Modify: `src/lib/message-actions.ts` (the edit/retry `followUp` carries `attachments: string[]` from the message; `send` passes them; Rust errors for missing files surface as today)
- Modify: `README.md`, `AGENTS.md` (repository map: `files-panel.tsx`, `files-store.ts`, `file-links.ts`, `project_files.rs`; scope note: a light file editor is in scope with the spec's bounds), `src/components/shortcut-help.tsx` copy ("Ctrl+V  Paste an image or file")
- Test: `composer.test.tsx`, `message-item.test.tsx`, `message-actions.test.ts`, `app-store.test.ts`

**Interfaces:**
- Consumes: Task 2 `attachments` on messages; Task 3 send behaviour; Task 5 `openFileTarget`.
- [ ] **Step 1: Write failing tests:** a composer drop of `[a.png, notes.md]` shows two chips and no `@mention`; send calls `appStore.send(id, text, [a.png, notes.md], mode)`; 11 files → error notice; `normalizeMessages` copies `attachments`; a user message renders a chip `notes.md` that opens the file; retry of an attachment-only prompt resends with attachments instead of prefilling.
- [ ] **Step 2: Run** → FAIL. **Step 3: Implement.** **Step 4: Run** `pnpm test` → PASS.
- [ ] **Step 5: Visual pass** with the Fable model and design skills: the Files panel, file-link styling, and chips in both themes and a narrow window, following `docs/design-motion.md`.
- [ ] **Step 6: Full verification:** `pnpm check` → all green; a Tauri smoke launch (`pnpm tauri dev`): open a file via `Ctrl+P`, edit + save a CRLF file, click a path in chat, attach a `.md` and a `.png` and send; then stop the dev process.
- [ ] **Step 7: Commit** `feat(files): attach any file from the composer; show attachment chips`.
