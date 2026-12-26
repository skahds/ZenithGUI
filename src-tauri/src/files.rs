use serde::Serialize;
use std::fs::{self, File};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::Command;

const MAX_TEXT_BYTES: usize = 512 * 1024; // 512 KB
const MAX_MEDIA_BYTES: u64 = 25 * 1024 * 1024; // 25 MB

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DirEntryItem {
    pub name: String,
    pub path: String,
    pub is_dir: bool,
    pub size: u64,
    pub ext: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FilePreviewData {
    pub path: String,
    pub name: String,
    pub ext: String,
    pub kind: String,
    pub mime: String,
    pub size: u64,
    pub content: Option<String>,
    pub truncated: bool,
    pub language: String,
    pub note: Option<String>,
}

fn encode_base64(input: &[u8]) -> String {
    const TABLE: &[u8; 64] =
        b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(input.len().div_ceil(3) * 4);
    for chunk in input.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = if chunk.len() > 1 { chunk[1] as u32 } else { 0 };
        let b2 = if chunk.len() > 2 { chunk[2] as u32 } else { 0 };
        let triple = (b0 << 16) | (b1 << 8) | b2;
        out.push(TABLE[((triple >> 18) & 0x3F) as usize] as char);
        out.push(TABLE[((triple >> 12) & 0x3F) as usize] as char);
        if chunk.len() > 1 {
            out.push(TABLE[((triple >> 6) & 0x3F) as usize] as char);
        } else {
            out.push('=');
        }
        if chunk.len() > 2 {
            out.push(TABLE[(triple & 0x3F) as usize] as char);
        } else {
            out.push('=');
        }
    }
    out
}

fn normalize_display_path(path: &Path) -> String {
    let s = path.to_string_lossy().to_string();
    #[cfg(windows)]
    {
        if let Some(stripped) = s.strip_prefix(r"\\?\") {
            return stripped.to_string();
        }
    }
    s
}

fn classify_extension(ext: &str, file_name: &str) -> (&'static str, &'static str, &'static str) {
    let lower_name = file_name.to_ascii_lowercase();
    match ext {
        "png" => return ("image", "image/png", "image"),
        "jpg" | "jpeg" => return ("image", "image/jpeg", "image"),
        "gif" => return ("image", "image/gif", "image"),
        "webp" => return ("image", "image/webp", "image"),
        "svg" => return ("image", "image/svg+xml", "xml"),
        "bmp" => return ("image", "image/bmp", "image"),
        "ico" => return ("image", "image/x-icon", "image"),
        "avif" => return ("image", "image/avif", "image"),

        "mp3" => return ("audio", "audio/mpeg", "audio"),
        "wav" => return ("audio", "audio/wav", "audio"),
        "ogg" | "oga" => return ("audio", "audio/ogg", "audio"),
        "m4a" | "aac" => return ("audio", "audio/mp4", "audio"),
        "flac" => return ("audio", "audio/flac", "audio"),
        "opus" => return ("audio", "audio/opus", "audio"),

        "mp4" | "m4v" => return ("video", "video/mp4", "video"),
        "webm" => return ("video", "video/webm", "video"),
        "mov" => return ("video", "video/quicktime", "video"),

        "ts" | "mts" | "cts" => return ("text", "text/typescript", "typescript"),
        "tsx" => return ("text", "text/tsx", "tsx"),
        "js" | "mjs" | "cjs" => return ("text", "text/javascript", "javascript"),
        "jsx" => return ("text", "text/jsx", "jsx"),
        "rs" => return ("text", "text/rust", "rust"),
        "py" | "pyw" => return ("text", "text/x-python", "python"),
        "json" | "jsonc" => return ("text", "application/json", "json"),
        "md" | "mdx" | "markdown" => return ("text", "text/markdown", "markdown"),
        "css" | "scss" | "less" => return ("text", "text/css", "css"),
        "html" | "htm" | "xml" => return ("text", "text/html", "html"),
        "yaml" | "yml" => return ("text", "text/yaml", "yaml"),
        "toml" => return ("text", "text/toml", "toml"),
        "sh" | "bash" | "zsh" | "ps1" | "bat" | "cmd" => {
            return ("text", "text/x-shellscript", "shell")
        }
        "sql" => return ("text", "application/sql", "sql"),
        "go" => return ("text", "text/x-go", "go"),
        "java" | "kt" | "kts" => return ("text", "text/x-java", "java"),
        "c" | "h" | "cpp" | "hpp" | "cc" => return ("text", "text/x-c", "c"),
        "lua" => return ("text", "text/x-lua", "lua"),
        "txt" | "log" | "csv" | "tsv" | "env" | "ini" | "conf" | "cfg" | "gitignore" => {
            return ("text", "text/plain", "text")
        }
        _ => {}
    }

    if lower_name == "dockerfile"
        || lower_name == "makefile"
        || lower_name.starts_with(".env")
        || lower_name == ".gitignore"
        || lower_name == ".gitattributes"
    {
        return ("text", "text/plain", "text");
    }

    ("unknown", "application/octet-stream", "text")
}

#[tauri::command]
pub fn list_project_dir(
    project_path: String,
    dir_path: Option<String>,
) -> Result<Vec<DirEntryItem>, String> {
    let root = fs::canonicalize(&project_path)
        .map_err(|e| format!("Invalid project directory '{}': {}", project_path, e))?;
    let target_raw = dir_path
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| root.clone());

    let target = fs::canonicalize(&target_raw)
        .map_err(|e| format!("Cannot access directory '{}': {}", target_raw.display(), e))?;

    if !target.starts_with(&root) {
        return Err("Directory is outside the bound project folder.".to_string());
    }
    if !target.is_dir() {
        return Err("Target path is not a directory.".to_string());
    }

    let entries = fs::read_dir(&target)
        .map_err(|e| format!("Failed to read directory '{}': {}", target.display(), e))?;

    let mut items = Vec::new();
    for entry in entries.flatten() {
        let path = entry.path();
        let name = entry.file_name().to_string_lossy().to_string();
        let meta = match entry.metadata() {
            Ok(m) => m,
            Err(_) => continue,
        };
        let is_dir = meta.is_dir();
        let ext = if is_dir {
            String::new()
        } else {
            path.extension()
                .and_then(|e| e.to_str())
                .map(|s| s.to_ascii_lowercase())
                .unwrap_or_default()
        };
        items.push(DirEntryItem {
            name,
            path: normalize_display_path(&path),
            is_dir,
            size: if is_dir { 0 } else { meta.len() },
            ext,
        });
    }

    items.sort_by(|a, b| {
        b.is_dir
            .cmp(&a.is_dir)
            .then_with(|| a.name.to_ascii_lowercase().cmp(&b.name.to_ascii_lowercase()))
    });

    Ok(items)
}

#[tauri::command]
pub fn read_file_preview(
    project_path: String,
    file_path: String,
) -> Result<FilePreviewData, String> {
    let trimmed = file_path.trim();
    if trimmed.is_empty() {
        return Err("File path cannot be empty.".to_string());
    }

    let candidate = PathBuf::from(trimmed);
    let resolved = if candidate.is_absolute() {
        candidate
    } else {
        PathBuf::from(&project_path).join(candidate)
    };

    let canonical = fs::canonicalize(&resolved)
        .map_err(|e| format!("File not found '{}': {}", resolved.display(), e))?;
    let meta = fs::metadata(&canonical)
        .map_err(|e| format!("Cannot read metadata for '{}': {}", canonical.display(), e))?;

    if !meta.is_file() {
        return Err(format!("Path is not a file: {}", canonical.display()));
    }

    let size = meta.len();
    let name = canonical
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("file")
        .to_string();
    let ext = canonical
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase())
        .unwrap_or_default();

    let (mut kind, mime, language) = classify_extension(&ext, &name);
    let display_path = normalize_display_path(&canonical);

    if kind == "image" || kind == "audio" || kind == "video" {
        if size > MAX_MEDIA_BYTES {
            return Ok(FilePreviewData {
                path: display_path,
                name,
                ext,
                kind: "binary".to_string(),
                mime: mime.to_string(),
                size,
                content: None,
                truncated: false,
                language: language.to_string(),
                note: Some("File exceeds 25 MB inline preview limit.".to_string()),
            });
        }
        let bytes = fs::read(&canonical)
            .map_err(|e| format!("Failed to read media file: {}", e))?;
        let data_url = format!("data:{};base64,{}", mime, encode_base64(&bytes));
        return Ok(FilePreviewData {
            path: display_path,
            name,
            ext,
            kind: kind.to_string(),
            mime: mime.to_string(),
            size,
            content: Some(data_url),
            truncated: false,
            language: language.to_string(),
            note: None,
        });
    }

    let mut file = File::open(&canonical)
        .map_err(|e| format!("Failed to open file: {}", e))?;
    let to_read = (size as usize).min(MAX_TEXT_BYTES);
    let mut buf = vec![0u8; to_read];
    let n = file
        .read(&mut buf)
        .map_err(|e| format!("Failed to read file: {}", e))?;
    buf.truncate(n);

    if kind == "unknown" {
        let probe_len = n.min(8192);
        if buf[..probe_len].contains(&0) {
            return Ok(FilePreviewData {
                path: display_path,
                name,
                ext,
                kind: "binary".to_string(),
                mime: mime.to_string(),
                size,
                content: None,
                truncated: false,
                language: "text".to_string(),
                note: Some("Binary file cannot be previewed as text.".to_string()),
            });
        }
        kind = "text";
    }

    let truncated = size as usize > MAX_TEXT_BYTES;
    let text = String::from_utf8_lossy(&buf).into_owned();

    Ok(FilePreviewData {
        path: display_path,
        name,
        ext,
        kind: kind.to_string(),
        mime: mime.to_string(),
        size,
        content: Some(text),
        truncated,
        language: language.to_string(),
        note: if truncated {
            Some("Showing first 512 KB of file.".to_string())
        } else {
            None
        },
    })
}

#[tauri::command]
pub fn reveal_in_explorer(project_path: String, file_path: String) -> Result<(), String> {
    let trimmed = file_path.trim();
    if trimmed.is_empty() {
        return Err("File path cannot be empty.".to_string());
    }

    let candidate = PathBuf::from(trimmed);
    let resolved = if candidate.is_absolute() {
        candidate
    } else {
        PathBuf::from(&project_path).join(candidate)
    };

    let canonical = fs::canonicalize(&resolved)
        .map_err(|e| format!("File not found '{}': {}", resolved.display(), e))?;
    let display_path = normalize_display_path(&canonical);

    #[cfg(target_os = "windows")]
    {
        Command::new("explorer")
            .arg(format!("/select,{}", display_path))
            .spawn()
            .map_err(|e| format!("Failed to open File Explorer: {}", e))?;
        return Ok(());
    }

    #[cfg(target_os = "macos")]
    {
        Command::new("open")
            .args(["-R", &display_path])
            .spawn()
            .map_err(|e| format!("Failed to open Finder: {}", e))?;
        return Ok(());
    }

    #[cfg(all(unix, not(target_os = "macos")))]
    {
        let target = canonical.parent().unwrap_or(&canonical);
        Command::new("xdg-open")
            .arg(target)
            .spawn()
            .map_err(|e| format!("Failed to open file manager: {}", e))?;
        return Ok(());
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn encodes_base64_standard() {
        assert_eq!(encode_base64(b""), "");
        assert_eq!(encode_base64(b"f"), "Zg==");
        assert_eq!(encode_base64(b"fo"), "Zm8=");
        assert_eq!(encode_base64(b"foo"), "Zm9v");
        assert_eq!(encode_base64(b"foobar"), "Zm9vYmFy");
    }
}
