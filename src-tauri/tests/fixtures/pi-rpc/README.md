# Pi RPC fixtures

Recorded from real Pi releases in `--mode rpc` with Pi Desktop's flags, driven by a local fake
OpenAI-compatible model that answers one `read` tool call and then "Hello world".

- `pi-0.80.10-prompt.jsonl`, `pi-1.8.0-prompt.jsonl`: everything Pi wrote to stdout for one
  `{"id":"p1","type":"prompt","message":"read hello"}` command.
- `pi-1.8.0-session.jsonl`: the session file Pi 1.8.0 wrote for that run, with a `usage` and a
  `context_edit` entry appended in the documented format.

The recorded system prompt is shortened and the session `cwd` replaced; nothing else is edited.
Rust (`manager.rs`, `projection.rs`, `sessions.rs`) and frontend (`app-store` tests) read these files.
