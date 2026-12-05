//! Saving a clipboard image to a temporary PNG so a terminal can be handed its
//! path.
//!
//! A pty only carries bytes of text, so pasting a screenshot (`Cmd+Ctrl+Shift+4`
//! or "Copy Image" in a browser) into a CLI agent like Claude Code, Codex,
//! Gemini CLI or `agy` needs a real file on disk whose path can be pasted into
//! the prompt — the same contract as dragging an image file from Finder.

use std::fs;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use tauri_plugin_clipboard_manager::ClipboardExt;

/// How many pasted screenshots to keep in the temp folder at once.
///
/// Enough that an agent session referencing several pasted images never finds
/// an earlier one deleted out from under it, while bounding disk usage over
/// weeks of use.
const MAX_KEPT: usize = 50;

/// Directory for screenshots saved on paste, inside the OS temp directory so
/// the system can also reclaim it on reboot.
fn clipboard_dir() -> PathBuf {
    std::env::temp_dir().join("jterm-clipboard")
}

/// If the system clipboard holds an image, write it as a temporary PNG and
/// return its path. Returns `Ok(None)` when the clipboard holds no image.
#[tauri::command]
pub fn clipboard_save_image(app: tauri::AppHandle) -> Result<Option<String>, String> {
    let Ok(image) = app.clipboard().read_image() else {
        return Ok(None);
    };
    let path = save_png_in(
        &clipboard_dir(),
        image.rgba(),
        image.width(),
        image.height(),
    )?;
    Ok(Some(path.to_string_lossy().into_owned()))
}

/// Encode raw RGBA8 pixels as a PNG using fast compression.
///
/// Screenshots on Retina displays can be several megapixels; `Compression::Fast`
/// keeps `Cmd+V` feeling instant while still shrinking the file dramatically
/// compared to uncompressed output.
fn encode_rgba_png(rgba: &[u8], width: u32, height: u32) -> Result<Vec<u8>, String> {
    if width == 0 || height == 0 {
        return Err("clipboard image has zero area".into());
    }
    let expected = (width as usize)
        .checked_mul(height as usize)
        .and_then(|pixels| pixels.checked_mul(4))
        .ok_or_else(|| "clipboard image dimensions overflow".to_string())?;
    if rgba.len() != expected {
        return Err(format!(
            "clipboard image buffer length {} does not match {}x{} RGBA",
            rgba.len(),
            width,
            height
        ));
    }

    let mut out = Vec::new();
    {
        let mut encoder = png::Encoder::new(&mut out, width, height);
        encoder.set_color(png::ColorType::Rgba);
        encoder.set_depth(png::BitDepth::Eight);
        encoder.set_compression(png::Compression::Fast);
        let mut writer = encoder
            .write_header()
            .map_err(|err| format!("failed to encode PNG header: {err}"))?;
        writer
            .write_image_data(rgba)
            .map_err(|err| format!("failed to encode PNG pixels: {err}"))?;
    }
    Ok(out)
}

/// Write an RGBA8 image into `dir` under a unique filename and prune older
/// pasted images beyond `keep`.
fn save_png_in(dir: &Path, rgba: &[u8], width: u32, height: u32) -> Result<PathBuf, String> {
    save_png_with_limit(dir, rgba, width, height, MAX_KEPT)
}

fn save_png_with_limit(
    dir: &Path,
    rgba: &[u8],
    width: u32,
    height: u32,
    keep: usize,
) -> Result<PathBuf, String> {
    let bytes = encode_rgba_png(rgba, width, height)?;
    fs::create_dir_all(dir)
        .map_err(|err| format!("cannot create clipboard directory {}: {err}", dir.display()))?;

    let millis = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let mut nonce = [0u8; 4];
    let _ = getrandom::getrandom(&mut nonce);
    let suffix = format!(
        "{:02x}{:02x}{:02x}{:02x}",
        nonce[0], nonce[1], nonce[2], nonce[3]
    );
    let path = dir.join(format!("paste-{millis:016}-{suffix}.png"));
    fs::write(&path, bytes)
        .map_err(|err| format!("cannot write clipboard image {}: {err}", path.display()))?;

    prune_old(dir, keep);
    Ok(path)
}

/// Remove the oldest `paste-*.png` files in `dir` once more than `keep` exist.
fn prune_old(dir: &Path, keep: usize) {
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    let mut files: Vec<(String, PathBuf)> = entries
        .flatten()
        .filter_map(|entry| {
            let name = entry.file_name().into_string().ok()?;
            if name.starts_with("paste-") && name.ends_with(".png") {
                Some((name, entry.path()))
            } else {
                None
            }
        })
        .collect();
    if files.len() <= keep {
        return;
    }
    // Filenames carry a millisecond timestamp prefix (`paste-<ms>-<hex>.png`),
    // so lexicographic order puts oldest first without extra `stat` calls.
    files.sort_by(|a, b| a.0.cmp(&b.0));
    let drop_count = files.len() - keep;
    for (_, path) in files.into_iter().take(drop_count) {
        let _ = fs::remove_file(path);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn encodes_a_valid_png_from_rgba() {
        let pixels = [
            255, 0, 0, 255, // red
            0, 255, 0, 255, // green
            0, 0, 255, 255, // blue
            255, 255, 255, 128, // translucent white
        ];
        let encoded = encode_rgba_png(&pixels, 2, 2).expect("valid PNG bytes");
        assert!(encoded.starts_with(&[137, 80, 78, 71, 13, 10, 26, 10]));

        let decoder = png::Decoder::new(std::io::Cursor::new(encoded));
        let mut reader = decoder.read_info().expect("decodable PNG");
        let mut decoded = vec![0; reader.output_buffer_size().expect("buffer size")];
        let info = reader.next_frame(&mut decoded).expect("pixel frame");
        assert_eq!((info.width, info.height), (2, 2));
        assert_eq!(&decoded[..info.buffer_size()], &pixels);
    }

    #[test]
    fn rejects_empty_or_mismatched_buffers() {
        assert!(encode_rgba_png(&[], 0, 1).is_err());
        assert!(encode_rgba_png(&[], 1, 0).is_err());
        assert!(encode_rgba_png(&[0; 3], 1, 1).is_err());
    }

    #[test]
    fn saves_png_and_prunes_oldest_entries() {
        let dir = std::env::temp_dir().join(format!("jterm-clip-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).expect("temp dir");

        // Pre-populate older timestamps so pruning order is deterministic even
        // when the test runs within a single millisecond.
        let oldest = dir.join("paste-0000000000000001-aaaa.png");
        let middle = dir.join("paste-0000000000000002-bbbb.png");
        let unrelated = dir.join("keep-me.txt");
        fs::write(&oldest, b"old").unwrap();
        fs::write(&middle, b"mid").unwrap();
        fs::write(&unrelated, b"note").unwrap();

        let created = save_png_with_limit(&dir, &[10, 20, 30, 255], 1, 1, 2).expect("saved PNG");
        assert!(created.exists());
        assert!(!oldest.exists(), "oldest paste should be pruned");
        assert!(middle.exists(), "newer paste should stay");
        assert!(unrelated.exists(), "non-paste files must never be touched");

        let _ = fs::remove_dir_all(&dir);
    }
}
