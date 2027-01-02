use serde::Serialize;
use std::fs::{self, File, OpenOptions};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::Command;

const MAX_TEXT_BYTES: usize = 512 * 1024; // 512 KB
const MB: u64 = 1024 * 1024;
const MAX_WRITE_BYTES: usize = 2 * 1024 * 1024; // 2 MB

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

fn normalize_display_path(path: &Path) -> String {
    let s = path.to_string_lossy().to_string();
    #[cfg(windows)]
    {
        if let Some(share) = s.strip_prefix(r"\\?\UNC\") {
            return format!(r"\\{}", share);
        }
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

fn validate_entry_name(raw: &str) -> Result<String, String> {
    let name = raw.trim();
    if name.is_empty() {
        return Err("Name cannot be empty.".to_string());
    }
    if name == "." || name == ".." {
        return Err("Invalid name.".to_string());
    }
    if name.contains('/') || name.contains('\\') || name.contains('\0') {
        return Err("Name cannot contain path separators.".to_string());
    }
    #[cfg(windows)]
    {
        if name
            .chars()
            .any(|c| matches!(c, '<' | '>' | ':' | '"' | '|' | '?' | '*'))
        {
            return Err("Name contains characters not allowed on Windows.".to_string());
        }
    }
    Ok(name.to_string())
}

fn resolve_existing_dir_in_project(
    project_path: &str,
    dir_path: Option<&str>,
) -> Result<(PathBuf, PathBuf), String> {
    let (root, target) = match dir_path.filter(|path| !path.trim().is_empty()) {
        Some(path) => resolve_existing_path_in_project(project_path, path)?,
        None => {
            let root = fs::canonicalize(project_path)
                .map_err(|e| format!("Invalid project directory '{}': {}", project_path, e))?;
            (root.clone(), root)
        }
    };
    if !target.is_dir() {
        return Err("Target path is not a directory.".to_string());
    }
    Ok((root, target))
}

#[tauri::command]
pub async fn list_project_dir(
    project_path: String,
    dir_path: Option<String>,
) -> Result<Vec<DirEntryItem>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let (_root, target) = resolve_existing_dir_in_project(&project_path, dir_path.as_deref())?;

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
                .then_with(|| {
                    a.name.bytes().map(|b| b.to_ascii_lowercase())
                        .cmp(b.name.bytes().map(|b| b.to_ascii_lowercase()))
                })
        });

        Ok(items)
    })
    .await
    .map_err(|e| format!("Directory listing task failed: {}", e))?
}

fn read_text_preview(reader: impl Read, size: u64) -> Result<Option<(String, bool)>, String> {
    let mut buf = Vec::with_capacity(size.min(MAX_TEXT_BYTES as u64) as usize + 1);
    reader
        .take(MAX_TEXT_BYTES as u64 + 1)
        .read_to_end(&mut buf)
        .map_err(|e| format!("Failed to read file: {}", e))?;
    // Never let an incomplete or lossy preview be saved over the original.
    let truncated = buf.len() > MAX_TEXT_BYTES || size > buf.len() as u64;
    buf.truncate(MAX_TEXT_BYTES);
    if buf.contains(&0) {
        return Ok(None);
    }
    match String::from_utf8(buf) {
        Ok(text) => Ok(Some((text, truncated))),
        Err(err) if truncated && err.utf8_error().error_len().is_none() => {
            let end = err.utf8_error().valid_up_to();
            let mut bytes = err.into_bytes();
            bytes.truncate(end);
            Ok(String::from_utf8(bytes).ok().map(|text| (text, true)))
        }
        Err(_) => Ok(None),
    }
}

fn media_preview(kind: &str, size: u64) -> Option<(&str, Option<String>)> {
    let (limit, label) = match kind {
        "image" => (50 * MB, "50 MB"),
        "audio" => (500 * MB, "500 MB"),
        "video" => (2 * 1024 * MB, "2 GB"),
        _ => return None,
    };
    if size > limit {
        let note = format!("File exceeds {label} inline preview limit.");
        return Some(("binary", Some(note)));
    }
    Some((kind, None))
}

#[tauri::command]
pub async fn read_file_preview(
    project_path: String,
    file_path: String,
) -> Result<FilePreviewData, String> {
    tauri::async_runtime::spawn_blocking(move || {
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

        let (kind, mime, language) = classify_extension(&ext, &name);
        let display_path = normalize_display_path(&canonical);

        if let Some((kind, note)) = media_preview(kind, size) {
            // The frontend loads media via asset://, so only metadata crosses IPC.
            return Ok(FilePreviewData {
                path: display_path,
                name,
                ext,
                kind: kind.to_string(),
                mime: mime.to_string(),
                size,
                content: None,
                truncated: false,
                language: language.to_string(),
                note,
            });
        }

        let file = File::open(&canonical)
            .map_err(|e| format!("Failed to open file: {}", e))?;
        let Some((text, truncated)) = read_text_preview(file, size)? else {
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
                note: Some("Binary or non-UTF-8 file cannot be previewed as text.".to_string()),
            });
        };

        Ok(FilePreviewData {
            path: display_path,
            name,
            ext,
            kind: "text".to_string(),
            mime: mime.to_string(),
            size,
            content: Some(text),
            truncated,
            language: language.to_string(),
            note: if truncated {
                Some("Showing a partial preview (up to 512 KB).".to_string())
            } else {
                None
            },
        })
    })
    .await
    .map_err(|e| format!("File preview task failed: {}", e))?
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
        let mut cmd = Command::new("explorer");
        if canonical.is_dir() {
            cmd.arg(&display_path);
        } else {
            cmd.arg(format!("/select,{}", display_path));
        }
        cmd.spawn()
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

#[tauri::command]
pub fn create_project_file(
    project_path: String,
    parent_dir: Option<String>,
    name: String,
) -> Result<String, String> {
    let clean_name = validate_entry_name(&name)?;
    let (_root, parent) = resolve_existing_dir_in_project(&project_path, parent_dir.as_deref())?;
    let dest = parent.join(&clean_name);
    if dest.exists() {
        return Err(format!("'{}' already exists.", clean_name));
    }
    OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&dest)
        .map_err(|e| format!("Failed to create file '{}': {}", clean_name, e))?;
    Ok(normalize_display_path(&dest))
}

#[tauri::command]
pub fn create_project_dir(
    project_path: String,
    parent_dir: Option<String>,
    name: String,
) -> Result<String, String> {
    let clean_name = validate_entry_name(&name)?;
    let (_root, parent) = resolve_existing_dir_in_project(&project_path, parent_dir.as_deref())?;
    let dest = parent.join(&clean_name);
    if dest.exists() {
        return Err(format!("'{}' already exists.", clean_name));
    }
    fs::create_dir(&dest)
        .map_err(|e| format!("Failed to create folder '{}': {}", clean_name, e))?;
    Ok(normalize_display_path(&dest))
}

fn write_project_file_impl(
    project_path: &str,
    file_path: &str,
    content: &str,
) -> Result<u64, String> {
    let trimmed = file_path.trim();
    if trimmed.is_empty() {
        return Err("File path cannot be empty.".to_string());
    }
    if content.len() > MAX_WRITE_BYTES {
        return Err("Content exceeds 2 MB write limit.".to_string());
    }

    let root = fs::canonicalize(project_path)
        .map_err(|e| format!("Invalid project directory '{}': {}", project_path, e))?;
    let candidate = PathBuf::from(trimmed);
    let resolved = if candidate.is_absolute() {
        candidate
    } else {
        root.join(candidate)
    };
    let canonical = fs::canonicalize(&resolved)
        .map_err(|e| format!("File not found '{}': {}", resolved.display(), e))?;
    if !canonical.starts_with(&root) {
        return Err("File is outside the bound project folder.".to_string());
    }
    let meta = fs::metadata(&canonical)
        .map_err(|e| format!("Cannot read metadata for '{}': {}", canonical.display(), e))?;
    if !meta.is_file() {
        return Err(format!("Path is not a file: {}", canonical.display()));
    }

    let bytes = content.as_bytes();
    let mut file = File::create(&canonical)
        .map_err(|e| format!("Failed to write file: {}", e))?;
    file.write_all(bytes)
        .map_err(|e| format!("Failed to write file: {}", e))?;
    file.sync_all().ok();

    Ok(bytes.len() as u64)
}

#[tauri::command]
pub async fn write_project_file(
    project_path: String,
    file_path: String,
    content: String,
) -> Result<u64, String> {
    tauri::async_runtime::spawn_blocking(move || {
        write_project_file_impl(&project_path, &file_path, &content)
    })
    .await
    .map_err(|e| format!("File write task failed: {}", e))?
}

fn resolve_existing_path_in_project(
    project_path: &str,
    entry_path: &str,
) -> Result<(PathBuf, PathBuf), String> {
    let trimmed = entry_path.trim();
    if trimmed.is_empty() {
        return Err("Path cannot be empty.".to_string());
    }
    let root = fs::canonicalize(project_path)
        .map_err(|e| format!("Invalid project directory '{}': {}", project_path, e))?;
    let candidate = PathBuf::from(trimmed);
    let resolved = if candidate.is_absolute() {
        candidate
    } else {
        root.join(candidate)
    };
    let target = fs::canonicalize(&resolved)
        .map_err(|e| format!("Path not found '{}': {}", resolved.display(), e))?;
    if !target.starts_with(&root) {
        return Err("Path is outside the bound project folder.".to_string());
    }
    Ok((root, target))
}

#[tauri::command]
pub fn rename_project_entry(
    project_path: String,
    entry_path: String,
    new_name: String,
) -> Result<String, String> {
    let clean_name = validate_entry_name(&new_name)?;
    let (root, target) = resolve_existing_path_in_project(&project_path, &entry_path)?;
    if target == root {
        return Err("Cannot rename the project root folder.".to_string());
    }
    let parent = target
        .parent()
        .ok_or_else(|| "Cannot determine parent directory.".to_string())?;
    let dest = parent.join(&clean_name);
    if dest == target {
        return Ok(normalize_display_path(&target));
    }

    let is_case_only_rename = cfg!(windows)
        && target
            .file_name()
            .and_then(|n| n.to_str())
            .map(|n| n.eq_ignore_ascii_case(&clean_name))
            .unwrap_or(false);

    if !is_case_only_rename && dest.exists() {
        return Err(format!("'{}' already exists.", clean_name));
    }

    fs::rename(&target, &dest)
        .map_err(|e| format!("Failed to rename to '{}': {}", clean_name, e))?;
    Ok(normalize_display_path(&dest))
}

#[tauri::command]
pub fn move_project_entry(
    project_path: String,
    source_path: String,
    target_dir: String,
) -> Result<String, String> {
    let (root, source) = resolve_existing_path_in_project(&project_path, &source_path)?;
    if source == root {
        return Err("Cannot move the project root folder.".to_string());
    }
    let (_root2, dest_dir) = resolve_existing_dir_in_project(&project_path, Some(&target_dir))?;
    if source.is_dir() && dest_dir.starts_with(&source) {
        return Err("Cannot move a folder into itself or a subfolder.".to_string());
    }
    let file_name = source
        .file_name()
        .ok_or_else(|| "Cannot determine item name.".to_string())?;
    let dest = dest_dir.join(file_name);
    if dest == source {
        return Ok(normalize_display_path(&source));
    }
    if dest.exists() {
        return Err(format!(
            "'{}' already exists in the destination folder.",
            file_name.to_string_lossy()
        ));
    }
    fs::rename(&source, &dest)
        .map_err(|e| format!("Failed to move item: {}", e))?;
    Ok(normalize_display_path(&dest))
}

fn copy_dir_recursive(src: &Path, dst: &Path) -> Result<(), String> {
    fs::create_dir(dst)
        .map_err(|e| format!("Failed to create folder '{}': {}", dst.display(), e))?;
    let entries = fs::read_dir(src)
        .map_err(|e| format!("Failed to read folder '{}': {}", src.display(), e))?;
    for entry in entries {
        let entry = entry.map_err(|e| format!("Failed to read directory entry: {}", e))?;
        let path = entry.path();
        let file_type = entry
            .file_type()
            .map_err(|e| format!("Failed to read file type for '{}': {}", path.display(), e))?;
        let target = dst.join(entry.file_name());
        if file_type.is_dir() {
            copy_dir_recursive(&path, &target)?;
        } else if file_type.is_file() {
            fs::copy(&path, &target)
                .map_err(|e| format!("Failed to copy '{}': {}", path.display(), e))?;
        }
    }
    Ok(())
}

fn unique_copy_dest(dest_dir: &Path, name: &str, is_dir: bool) -> PathBuf {
    let initial = dest_dir.join(name);
    if !initial.exists() {
        return initial;
    }
    let (stem, ext) = if is_dir {
        (name, "")
    } else if let Some(dot) = name.rfind('.') {
        if dot > 0 {
            (&name[..dot], &name[dot..])
        } else {
            (name, "")
        }
    } else {
        (name, "")
    };

    let candidate = dest_dir.join(format!("{} copy{}", stem, ext));
    if !candidate.exists() {
        return candidate;
    }
    for i in 2..=999 {
        let next = dest_dir.join(format!("{} copy {}{}", stem, i, ext));
        if !next.exists() {
            return next;
        }
    }
    candidate
}

fn copy_project_entry_impl(
    project_path: &str,
    source_path: &str,
    target_dir: &str,
) -> Result<String, String> {
    let (root, source) = resolve_existing_path_in_project(project_path, source_path)?;
    if source == root {
        return Err("Cannot copy the project root folder.".to_string());
    }
    let (_root2, dest_dir) = resolve_existing_dir_in_project(project_path, Some(target_dir))?;
    if source.is_dir() && dest_dir.starts_with(&source) {
        return Err("Cannot copy a folder into itself or a subfolder.".to_string());
    }
    let name = source
        .file_name()
        .and_then(|n| n.to_str())
        .ok_or_else(|| "Cannot determine item name.".to_string())?;
    let dest = unique_copy_dest(&dest_dir, name, source.is_dir());
    if source.is_dir() {
        copy_dir_recursive(&source, &dest)?;
    } else {
        fs::copy(&source, &dest)
            .map_err(|e| format!("Failed to copy file: {}", e))?;
    }
    Ok(normalize_display_path(&dest))
}

#[tauri::command]
pub async fn copy_project_entry(
    project_path: String,
    source_path: String,
    target_dir: String,
) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        copy_project_entry_impl(&project_path, &source_path, &target_dir)
    })
    .await
    .map_err(|e| format!("Copy task failed: {}", e))?
}

#[tauri::command]
pub async fn delete_project_entry(project_path: String, entry_path: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let (root, target) = resolve_existing_path_in_project(&project_path, &entry_path)?;
        if target == root {
            return Err("Cannot delete the project root folder.".to_string());
        }
        trash::delete(&target).map_err(|e| format!("Failed to move item to Recycle Bin: {}", e))
    })
    .await
    .map_err(|e| format!("Delete task failed: {}", e))?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(windows)]
    #[test]
    fn keeps_unc_paths_absolute() {
        assert_eq!(
            normalize_display_path(Path::new(r"\\?\UNC\server\share\file")),
            r"\\server\share\file"
        );
    }

    #[test]
    fn preview_handles_short_reads_and_incomplete_files() {
        let reader = b"abc".as_slice().chain(b"def".as_slice());
        assert_eq!(read_text_preview(reader, 6).unwrap(), Some(("abcdef".into(), false)));
        assert_eq!(read_text_preview("abc".as_bytes(), 6).unwrap(), Some(("abc".into(), true)));
        assert!(read_text_preview(b"abc\xff".as_slice(), 4).unwrap().is_none());
        assert!(read_text_preview(b"ab\0c".as_slice(), 4).unwrap().is_none());
    }

    #[test]
    fn preview_truncates_at_utf8_boundary() {
        let prefix = "a".repeat(MAX_TEXT_BYTES - 1);
        let full = format!("{}界", prefix);
        let preview = read_text_preview(full.as_bytes(), full.len() as u64).unwrap();
        assert_eq!(preview, Some((prefix, true)));
    }

    #[test]
    fn media_preview_accepts_each_limit_and_reports_excess() {
        for (kind, limit, label) in [
            ("image", 50 * MB, "50 MB"),
            ("audio", 500 * MB, "500 MB"),
            ("video", 2 * 1024 * MB, "2 GB"),
        ] {
            assert_eq!(media_preview(kind, limit), Some((kind, None)));
            let note = format!("File exceeds {label} inline preview limit.");
            assert_eq!(media_preview(kind, limit + 1), Some(("binary", Some(note))));
        }
        assert_eq!(media_preview("text", 1), None);
    }

    #[test]
    fn classifies_media_and_text_extensions() {
        assert_eq!(classify_extension("png", "a.png").0, "image");
        assert_eq!(classify_extension("mp3", "a.mp3").0, "audio");
        assert_eq!(classify_extension("mp4", "a.mp4").0, "video");
        assert_eq!(classify_extension("rs", "main.rs").0, "text");
    }

    #[test]
    fn validates_entry_names() {
        assert!(validate_entry_name("notes.md").is_ok());
        assert!(validate_entry_name("src").is_ok());
        assert!(validate_entry_name("").is_err());
        assert!(validate_entry_name("   ").is_err());
        assert!(validate_entry_name("..").is_err());
        assert!(validate_entry_name("a/b").is_err());
        assert!(validate_entry_name("a\\b").is_err());
    }

    #[test]
    fn creates_and_writes_inside_project_root() {
        let dir = std::env::temp_dir().join(format!(
            "zenith_files_test_{}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let root = dir.to_string_lossy().to_string();

        let sub = create_project_dir(root.clone(), None, "sub".to_string()).unwrap();
        let (_, relative) = resolve_existing_dir_in_project(&root, Some("sub")).unwrap();
        assert_eq!(relative, fs::canonicalize(&sub).unwrap());
        assert!(resolve_existing_dir_in_project(&root, Some("..")).is_err());
        let file = create_project_file(root.clone(), Some(sub.clone()), "hello.txt".to_string()).unwrap();
        assert!(create_project_file(root.clone(), Some(sub.clone()), "hello.txt".to_string()).is_err());

        let len = write_project_file_impl(&root, &file, "hello world").unwrap();
        assert_eq!(len, 11);
        assert_eq!(fs::read_to_string(&file).unwrap(), "hello world");

        let renamed = rename_project_entry(root.clone(), file, "renamed.txt".to_string()).unwrap();
        assert!(Path::new(&renamed).is_file());

        // Copy into same folder gets a "copy" suffix
        let copied = copy_project_entry_impl(&root, &renamed, &sub).unwrap();
        assert!(Path::new(&copied).is_file());
        assert!(copied.ends_with("renamed copy.txt"));

        // Cannot move or copy folder into itself
        assert!(move_project_entry(root.clone(), sub.clone(), sub.clone()).is_err());
        assert!(copy_project_entry_impl(&root, &sub, &sub).is_err());

        // Move file from sub to root
        let moved = move_project_entry(root.clone(), renamed, root.clone()).unwrap();
        assert!(Path::new(&moved).is_file());

        let _ = fs::remove_dir_all(&dir);
    }
}
