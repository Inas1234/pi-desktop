//! Markdown export of a Pi session's active branch.
//!
//! Entries are streamed from Pi's JSONL file and written as they are read, so
//! exporting a very large session never holds the whole transcript in memory.
//! Tool output is truncated so the export stays readable.

use std::{
    io::{BufWriter, Write},
    path::Path,
};

use serde_json::Value;

use crate::{error::AppResult, sessions};

const MAX_TOOL_ARGS_CHARS: usize = 4_000;
const MAX_TOOL_OUTPUT_CHARS: usize = 8_000;

pub struct ExportHeader<'a> {
    pub title: &'a str,
    pub project: &'a str,
    pub exported_at: &'a str,
}

pub fn export_session(path: &Path, header: &ExportHeader<'_>, output: &Path) -> AppResult<()> {
    let parent = output
        .parent()
        .filter(|parent| !parent.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));
    let mut temp = tempfile::NamedTempFile::new_in(parent)?;
    {
        let mut writer = BufWriter::new(temp.as_file_mut());
        write_markdown(path, header, &mut writer)?;
        writer.flush()?;
    }
    temp.as_file_mut().sync_all()?;
    temp.persist(output)
        .map_err(|error| crate::error::AppError::Io(error.error))?;
    Ok(())
}

pub fn write_markdown(
    path: &Path,
    header: &ExportHeader<'_>,
    writer: &mut impl Write,
) -> AppResult<()> {
    writeln!(writer, "# {}", single_line(header.title))?;
    writeln!(writer)?;
    writeln!(writer, "- Project: {}", single_line(header.project))?;
    writeln!(writer, "- Exported: {}", header.exported_at)?;
    writeln!(writer, "- Source: Pi session `{}`", file_name(path))?;
    sessions::visit_active_entries(path, |message| {
        write_message(message, writer)?;
        Ok(())
    })
}

fn write_message(message: &Value, writer: &mut impl Write) -> AppResult<()> {
    let role = message
        .get("role")
        .and_then(Value::as_str)
        .unwrap_or_default();
    match role {
        "user" => {
            writeln!(writer, "\n## You\n")?;
            write_text_blocks(message, writer)?;
            let images = blocks(message)
                .iter()
                .filter(|block| block.get("type").and_then(Value::as_str) == Some("image"))
                .count();
            if images > 0 {
                writeln!(
                    writer,
                    "\n_[{images} image{} attached]_",
                    if images == 1 { "" } else { "s" }
                )?;
            }
        }
        "assistant" => {
            writeln!(writer, "\n## Pi\n")?;
            write_text_blocks(message, writer)?;
            for call in blocks(message)
                .iter()
                .filter(|block| block.get("type").and_then(Value::as_str) == Some("toolCall"))
            {
                let name = call.get("name").and_then(Value::as_str).unwrap_or("tool");
                let args = call
                    .get("arguments")
                    .map(|value| serde_json::to_string_pretty(value).unwrap_or_default())
                    .unwrap_or_default();
                writeln!(writer, "\n**Tool call:** `{}`\n", single_line(name))?;
                write_fenced(writer, "json", &truncate(&args, MAX_TOOL_ARGS_CHARS))?;
            }
        }
        "toolResult" => {
            let name = message
                .get("toolName")
                .and_then(Value::as_str)
                .unwrap_or("tool");
            let failed = message.get("isError").and_then(Value::as_bool) == Some(true);
            writeln!(
                writer,
                "\n**Tool result:** `{}`{}\n",
                single_line(name),
                if failed { " (error)" } else { "" }
            )?;
            let output = message
                .get("content")
                .and_then(sessions::extract_text)
                .unwrap_or_default();
            write_fenced(writer, "text", &truncate(&output, MAX_TOOL_OUTPUT_CHARS))?;
        }
        "bashExecution" => {
            let command = message
                .get("command")
                .and_then(Value::as_str)
                .unwrap_or_default();
            let output = message
                .get("output")
                .and_then(Value::as_str)
                .unwrap_or_default();
            writeln!(writer, "\n**Shell:**\n")?;
            write_fenced(writer, "sh", command)?;
            write_fenced(writer, "text", &truncate(output, MAX_TOOL_OUTPUT_CHARS))?;
        }
        "compactionSummary" | "branchSummary" => {
            let summary = message
                .get("summary")
                .and_then(Value::as_str)
                .unwrap_or_default();
            let label = if role == "compactionSummary" {
                "Context compacted"
            } else {
                "Branch summary"
            };
            writeln!(writer, "\n> **{label}**")?;
            for line in summary.lines() {
                writeln!(writer, "> {line}")?;
            }
        }
        "custom" => {
            let label = message
                .get("customType")
                .and_then(Value::as_str)
                .unwrap_or("extension");
            let text = message
                .get("content")
                .and_then(sessions::extract_text)
                .unwrap_or_default();
            if !text.trim().is_empty() {
                writeln!(writer, "\n### {}\n", single_line(label))?;
                writeln!(writer, "{}", text.trim_end())?;
            }
        }
        _ => {}
    }
    Ok(())
}

fn blocks(message: &Value) -> &[Value] {
    message
        .get("content")
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or_default()
}

fn write_text_blocks(message: &Value, writer: &mut impl Write) -> AppResult<()> {
    let text = message
        .get("content")
        .and_then(sessions::extract_text)
        .unwrap_or_default();
    if !text.trim().is_empty() {
        writeln!(writer, "{}", text.trim_end())?;
    }
    Ok(())
}

/// Writes a fenced block whose fence is longer than any backtick run inside the
/// content, so untrusted output can never close the fence early.
fn write_fenced(writer: &mut impl Write, language: &str, content: &str) -> AppResult<()> {
    let mut longest = 0usize;
    let mut current = 0usize;
    for character in content.chars() {
        if character == '`' {
            current += 1;
            longest = longest.max(current);
        } else {
            current = 0;
        }
    }
    let fence = "`".repeat((longest + 1).max(3));
    writeln!(writer, "{fence}{language}")?;
    writeln!(writer, "{}", content.trim_end_matches(['\n', '\r']))?;
    writeln!(writer, "{fence}")?;
    Ok(())
}

fn truncate(value: &str, max_chars: usize) -> String {
    let total = value.chars().count();
    if total <= max_chars {
        return value.to_owned();
    }
    let kept = value.chars().take(max_chars).collect::<String>();
    format!("{kept}\n… [{} more characters omitted]", total - max_chars)
}

fn single_line(value: &str) -> String {
    value.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn file_name(path: &Path) -> String {
    path.file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .unwrap_or_default()
}

/// A filesystem-safe default file name derived from the chat title.
pub fn default_file_name(title: &str) -> String {
    let mut name = String::new();
    let mut last_dash = false;
    for character in title.chars() {
        if character.is_alphanumeric() {
            name.extend(character.to_lowercase());
            last_dash = false;
        } else if !last_dash && !name.is_empty() {
            name.push('-');
            last_dash = true;
        }
        if name.chars().count() >= 60 {
            break;
        }
    }
    let name = name.trim_matches('-');
    if name.is_empty() {
        "pi-chat.md".into()
    } else {
        format!("{name}.md")
    }
}

#[cfg(test)]
mod tests {
    use std::io::Write as _;

    use super::*;

    #[test]
    fn exports_the_active_branch_as_markdown() {
        let mut file = tempfile::NamedTempFile::new().unwrap();
        for line in [
            r#"{"type":"session","id":"s"}"#,
            r#"{"type":"message","id":"a","parentId":null,"message":{"role":"user","content":[{"type":"text","text":"Fix it"},{"type":"image","data":"x"}]}}"#,
            r#"{"type":"message","id":"old","parentId":"a","message":{"role":"assistant","content":"abandoned"}}"#,
            r#"{"type":"message","id":"b","parentId":"a","message":{"role":"assistant","content":[{"type":"thinking","thinking":"secret"},{"type":"text","text":"Done."},{"type":"toolCall","id":"t","name":"bash","arguments":{"command":"ls"}}]}}"#,
            r#"{"type":"message","id":"c","parentId":"b","message":{"role":"toolResult","toolName":"bash","content":[{"type":"text","text":"has ``` fence"}]}}"#,
        ] {
            writeln!(file, "{line}").unwrap();
        }
        let mut output = Vec::new();
        write_markdown(
            file.path(),
            &ExportHeader {
                title: "My\nchat",
                project: "demo",
                exported_at: "2026-01-01",
            },
            &mut output,
        )
        .unwrap();
        let markdown = String::from_utf8(output).unwrap();
        assert!(markdown.starts_with("# My chat\n"));
        assert!(markdown.contains("## You\n\nFix it\n\n_[1 image attached]_"));
        assert!(markdown.contains("## Pi\n\nDone."));
        assert!(!markdown.contains("abandoned"));
        assert!(!markdown.contains("secret"));
        assert!(markdown.contains("**Tool call:** `bash`"));
        assert!(markdown.contains("````text\nhas ``` fence\n````"));
    }

    #[test]
    fn truncates_long_tool_output() {
        let long = "x".repeat(MAX_TOOL_OUTPUT_CHARS + 10);
        let truncated = truncate(&long, MAX_TOOL_OUTPUT_CHARS);
        assert!(truncated.ends_with("[10 more characters omitted]"));
    }

    #[test]
    fn derives_safe_file_names() {
        assert_eq!(
            default_file_name("Fix: the <login> bug!"),
            "fix-the-login-bug.md"
        );
        assert_eq!(default_file_name("///"), "pi-chat.md");
    }
}
