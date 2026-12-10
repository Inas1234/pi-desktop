//! Composer attachments: temporary files for pasted images, and turning attached files into
//! the text and images of a Pi prompt.
//!
//! Clipboard images arrive as bytes with no path, but Pi prompts reference
//! image files. They are written to a private temp folder that keeps only the
//! newest few files, so pasting never grows disk use without bound.

use std::{
    fs,
    path::{Path, PathBuf},
    time::SystemTime,
};

use crate::error::{AppError, AppResult};

pub const MAX_PASTED_IMAGE_BYTES: usize = 20 * 1024 * 1024;
const MAX_KEPT_IMAGES: usize = 24;

pub const MAX_FILES_PER_PROMPT: usize = 10;
pub const MAX_INLINE_FILE_BYTES: u64 = 256 * 1024;
pub const MAX_INLINE_TOTAL_BYTES: u64 = 1024 * 1024;

/// What a prompt's attachments become: text placed before the typed message, in Pi's own
/// `<file name="…">` format, and the images to encode.
#[derive(Debug, Default, PartialEq, Eq)]
pub struct PromptAttachments {
    pub prefix: String,
    pub images: Vec<PathBuf>,
}

/// Builds the attachment text and image list for the files the user attached, in order.
pub fn build_prompt_attachments(paths: &[PathBuf]) -> AppResult<PromptAttachments> {
    if paths.len() > MAX_FILES_PER_PROMPT {
        return Err(AppError::Message(format!(
            "Attach no more than {MAX_FILES_PER_PROMPT} files at once"
        )));
    }
    let mut built = PromptAttachments::default();
    let mut inlined: u64 = 0;
    for path in paths {
        let name = path.file_name().map_or_else(
            || path.display().to_string(),
            |name| name.to_string_lossy().into_owned(),
        );
        let metadata = fs::metadata(path)
            .ok()
            .filter(fs::Metadata::is_file)
            .ok_or_else(|| AppError::Message(format!("{name} is a folder or no longer exists")))?;
        let display = path.display();
        let mut head = [0_u8; 16];
        let head_len = {
            use std::io::Read;
            fs::File::open(path)?.read(&mut head)?
        };
        let has_image_type = mime_guess::from_path(path)
            .first_raw()
            .is_some_and(|mime| mime.starts_with("image/"));
        if image_extension(&head[..head_len]).is_some() && has_image_type {
            built
                .prefix
                .push_str(&format!("<file name=\"{display}\"></file>\n"));
            built.images.push(path.clone());
            continue;
        }
        let text = if metadata.len() <= MAX_INLINE_FILE_BYTES {
            fs::read(path)
                .ok()
                .filter(|bytes| !bytes.contains(&0))
                .and_then(|bytes| String::from_utf8(bytes).ok())
        } else {
            None
        };
        match text {
            Some(text) => {
                inlined += text.len() as u64;
                if inlined > MAX_INLINE_TOTAL_BYTES {
                    return Err(AppError::Message(
                        "Attached text is limited to 1 MB per message".into(),
                    ));
                }
                let text = text.strip_prefix('\u{feff}').unwrap_or(&text);
                built
                    .prefix
                    .push_str(&format!("<file name=\"{display}\">\n{text}\n</file>\n"));
            }
            None if metadata.len() > MAX_INLINE_FILE_BYTES && looks_like_text(path) => {
                return Err(AppError::Message(format!(
                    "{name} is larger than 256 KB; mention it with @ so Pi can read it instead"
                )));
            }
            None => built
                .prefix
                .push_str(&format!("<file name=\"{display}\"></file>\n")),
        }
    }
    Ok(built)
}

/// Whether a file too large to inline is text, judged by its first bytes, so a large text file
/// gets an error instead of silently becoming a bare reference.
fn looks_like_text(path: &Path) -> bool {
    use std::io::Read;
    let mut head = vec![0_u8; 8 * 1024];
    let Ok(read) = fs::File::open(path).and_then(|mut file| file.read(&mut head)) else {
        return false;
    };
    let head = &head[..read];
    if head.contains(&0) {
        return false;
    }
    match std::str::from_utf8(head) {
        Ok(_) => true,
        // A multi-byte character cut at the end of the sample is still text.
        Err(error) => error.error_len().is_none(),
    }
}

pub fn pasted_image_dir() -> PathBuf {
    std::env::temp_dir().join("pi-desktop-pasted")
}

pub fn image_extension(bytes: &[u8]) -> Option<&'static str> {
    if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        Some("png")
    } else if bytes.starts_with(&[0xff, 0xd8, 0xff]) {
        Some("jpg")
    } else if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") {
        Some("gif")
    } else if bytes.len() >= 12 && &bytes[..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        Some("webp")
    } else {
        None
    }
}

pub fn store_pasted_image(directory: &Path, bytes: &[u8]) -> AppResult<PathBuf> {
    if bytes.len() > MAX_PASTED_IMAGE_BYTES {
        return Err(AppError::Message(
            "Pasted images are limited to 20 MB".into(),
        ));
    }
    let extension = image_extension(bytes).ok_or_else(|| {
        AppError::Message("Only PNG, JPEG, GIF, and WebP images can be pasted".into())
    })?;
    fs::create_dir_all(directory)?;
    prune(directory, MAX_KEPT_IMAGES.saturating_sub(1));
    let path = directory.join(format!(
        "pasted-{}.{extension}",
        uuid::Uuid::new_v4().simple()
    ));
    fs::write(&path, bytes)?;
    Ok(path)
}

fn prune(directory: &Path, keep: usize) {
    let Ok(items) = fs::read_dir(directory) else {
        return;
    };
    let mut files = items
        .flatten()
        .filter(|item| item.file_name().to_string_lossy().starts_with("pasted-"))
        .map(|item| {
            let modified = item
                .metadata()
                .and_then(|metadata| metadata.modified())
                .unwrap_or(SystemTime::UNIX_EPOCH);
            (modified, item.path())
        })
        .collect::<Vec<_>>();
    if files.len() <= keep {
        return;
    }
    files.sort_by_key(|file| std::cmp::Reverse(file.0));
    for (_, path) in files.into_iter().skip(keep) {
        let _ = fs::remove_file(path);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const PNG: &[u8] = b"\x89PNG\r\n\x1a\n0000";

    #[test]
    fn detects_supported_image_types() {
        assert_eq!(image_extension(PNG), Some("png"));
        assert_eq!(image_extension(&[0xff, 0xd8, 0xff, 0xe0]), Some("jpg"));
        assert_eq!(image_extension(b"GIF89a.."), Some("gif"));
        assert_eq!(image_extension(b"RIFF\0\0\0\0WEBPVP8 "), Some("webp"));
        assert_eq!(image_extension(b"<svg/>"), None);
    }

    #[test]
    fn stores_images_and_keeps_only_the_newest() {
        let directory = tempfile::tempdir().unwrap();
        for _ in 0..(MAX_KEPT_IMAGES + 5) {
            store_pasted_image(directory.path(), PNG).unwrap();
        }
        let count = fs::read_dir(directory.path()).unwrap().count();
        assert!(count <= MAX_KEPT_IMAGES);
        assert!(store_pasted_image(directory.path(), b"not an image").is_err());
        let oversized = vec![0_u8; MAX_PASTED_IMAGE_BYTES + 1];
        assert!(store_pasted_image(directory.path(), &oversized).is_err());
    }

    fn write(directory: &Path, name: &str, bytes: &[u8]) -> PathBuf {
        let path = directory.join(name);
        fs::write(&path, bytes).unwrap();
        path
    }

    #[test]
    fn inlines_text_and_references_images_and_binaries() {
        let directory = tempfile::tempdir().unwrap();
        let a = write(directory.path(), "a.md", b"hi");
        let b = write(directory.path(), "b.png", PNG);
        let c = write(directory.path(), "c.pdf", b"%PDF-1.7\0binary");
        let built = build_prompt_attachments(&[a.clone(), b.clone(), c.clone()]).unwrap();
        assert_eq!(
            built.prefix,
            format!(
                "<file name=\"{}\">\nhi\n</file>\n<file name=\"{}\"></file>\n<file name=\"{}\"></file>\n",
                a.display(),
                b.display(),
                c.display()
            )
        );
        assert_eq!(built.images, vec![b]);
    }

    #[test]
    fn strips_bom_from_inlined_text() {
        let directory = tempfile::tempdir().unwrap();
        let a = write(directory.path(), "a.txt", b"\xEF\xBB\xBFhello");
        let built = build_prompt_attachments(std::slice::from_ref(&a)).unwrap();
        assert_eq!(
            built.prefix,
            format!("<file name=\"{}\">\nhello\n</file>\n", a.display())
        );
    }

    #[test]
    fn rejects_directories_and_oversized_text() {
        let directory = tempfile::tempdir().unwrap();
        let folder = directory.path().join("folder");
        fs::create_dir(&folder).unwrap();
        let error = build_prompt_attachments(&[folder]).unwrap_err().to_string();
        assert!(error.contains("folder"), "{error}");

        let big = write(
            directory.path(),
            "big.log",
            &vec![b'a'; MAX_INLINE_FILE_BYTES as usize + 1],
        );
        let error = build_prompt_attachments(&[big]).unwrap_err().to_string();
        assert!(error.contains("256 KB"), "{error}");

        let parts = (0..5)
            .map(|index| {
                write(
                    directory.path(),
                    &format!("p{index}.txt"),
                    &vec![b'a'; 250 * 1024],
                )
            })
            .collect::<Vec<_>>();
        let error = build_prompt_attachments(&parts).unwrap_err().to_string();
        assert!(error.contains("1 MB"), "{error}");

        let many = (0..11)
            .map(|index| write(directory.path(), &format!("m{index}.txt"), b"x"))
            .collect::<Vec<_>>();
        let error = build_prompt_attachments(&many).unwrap_err().to_string();
        assert!(error.contains("10 files"), "{error}");
    }
}
