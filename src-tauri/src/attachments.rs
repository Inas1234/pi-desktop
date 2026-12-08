//! Temporary files for images pasted into the composer.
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
        return Err(AppError::Message("Pasted images are limited to 20 MB".into()));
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
        .filter(|item| {
            item.file_name()
                .to_string_lossy()
                .starts_with("pasted-")
        })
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
}
