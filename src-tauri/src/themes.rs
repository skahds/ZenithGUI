use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ThemePalette {
    pub id: String,
    pub label: String,
    pub mode: String,
    pub path: String,
    pub variables: HashMap<String, String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ThemeAsset {
    pub id: String,
    pub label: String,
    pub path: String,
    pub ext: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ThemeCharacter {
    pub id: String,
    pub label: String,
    pub dir: String,
    pub states: HashMap<String, Vec<String>>,
    pub frame_ms: u64,
    pub done_hold_ms: u64,
    pub sleep_after_ms: u64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ThemeCatalog {
    pub root: String,
    pub exists: bool,
    pub palettes: Vec<ThemePalette>,
    pub backgrounds: Vec<ThemeAsset>,
    pub icons: Vec<ThemeAsset>,
    pub characters: Vec<ThemeCharacter>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawCharacterManifest {
    id: Option<String>,
    label: Option<String>,
    states: Option<HashMap<String, Vec<String>>>,
    frame_ms: Option<u64>,
    done_hold_ms: Option<u64>,
    sleep_after_ms: Option<u64>,
}

const IMAGE_EXTS: &[&str] = &["png", "jpg", "jpeg", "webp", "gif", "svg", "bmp", "ico", "avif"];
const BG_EXTS: &[&str] = &[
    "png", "jpg", "jpeg", "webp", "gif", "svg", "bmp", "avif", "webm", "mp4",
];

fn ext_lower(path: &Path) -> String {
    path.extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase())
        .unwrap_or_default()
}

fn stem_string(path: &Path) -> String {
    path.file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("asset")
        .to_string()
}

fn titleize(raw: &str) -> String {
    raw.split(['-', '_', ' '])
        .filter(|part| !part.is_empty())
        .map(|part| {
            let mut chars = part.chars();
            match chars.next() {
                Some(first) => first.to_uppercase().collect::<String>() + chars.as_str(),
                None => String::new(),
            }
        })
        .collect::<Vec<_>>()
        .join(" ")
}

fn map_gemini_seeds(seeds: &serde_json::Map<String, Value>) -> HashMap<String, String> {
    let mut vars = HashMap::new();
    let mappings = [
        ("background", "--bg-root"),
        ("sidebar", "--bg-panel"),
        ("card", "--bg-elevated"),
        ("cardStrong", "--bg-hover"),
        ("sidebarStrong", "--bg-input"),
        ("border", "--border"),
        ("borderStrong", "--border-strong"),
        ("foreground", "--text-primary"),
        ("primary", "--accent"),
        ("link", "--indigo"),
        ("warning", "--warn"),
        ("error", "--danger"),
    ];
    for (src, dest) in mappings {
        if let Some(val) = seeds.get(src).and_then(|v| v.as_str()) {
            vars.insert(dest.to_string(), val.to_string());
        }
    }
    vars
}

fn parse_palette_file(path: &Path) -> Option<ThemePalette> {
    let raw = fs::read_to_string(path).ok()?;
    let trimmed = raw.trim_start_matches('\u{feff}');
    let json: Value = serde_json::from_str(trimmed).ok()?;
    let obj = json.as_object()?;

    let file_stem = stem_string(path);
    let id = obj
        .get("id")
        .and_then(|v| v.as_str())
        .unwrap_or(&file_stem)
        .to_string();
    let label = obj
        .get("label")
        .and_then(|v| v.as_str())
        .map(|s| s.to_string())
        .unwrap_or_else(|| titleize(&id));
    let mode = obj
        .get("mode")
        .and_then(|v| v.as_str())
        .unwrap_or("dark")
        .to_string();

    let mut variables = HashMap::new();
    if let Some(vars_obj) = obj.get("variables").and_then(|v| v.as_object()) {
        for (k, v) in vars_obj {
            if let Some(s) = v.as_str() {
                variables.insert(k.clone(), s.to_string());
            }
        }
    } else if let Some(seeds_obj) = obj.get("seeds").and_then(|v| v.as_object()) {
        variables = map_gemini_seeds(seeds_obj);
    }

    if variables.is_empty() {
        return None;
    }

    Some(ThemePalette {
        id,
        label,
        mode,
        path: path.to_string_lossy().to_string(),
        variables,
    })
}

fn scan_assets(dir: &Path, allowed_exts: &[&str]) -> Vec<ThemeAsset> {
    let Ok(entries) = fs::read_dir(dir) else {
        return Vec::new();
    };
    let mut items = Vec::new();
    for entry in entries.flatten() {
        let path = entry.path();
        if !path.is_file() {
            continue;
        }
        let ext = ext_lower(&path);
        if !allowed_exts.contains(&ext.as_str()) {
            continue;
        }
        let id = stem_string(&path);
        items.push(ThemeAsset {
            label: titleize(&id),
            id,
            path: path.to_string_lossy().to_string(),
            ext,
        });
    }
    items.sort_by(|a, b| a.label.to_lowercase().cmp(&b.label.to_lowercase()));
    items
}

fn scan_character_dir(dir: &Path) -> Option<ThemeCharacter> {
    let folder_name = dir.file_name()?.to_string_lossy().to_string();
    let manifest_path = dir.join("character.json");

    if manifest_path.is_file() {
        if let Ok(raw) = fs::read_to_string(&manifest_path) {
            let trimmed = raw.trim_start_matches('\u{feff}');
            if let Ok(manifest) = serde_json::from_str::<RawCharacterManifest>(trimmed) {
                let mut states = HashMap::new();
                if let Some(raw_states) = manifest.states {
                    for (state, files) in raw_states {
                        let resolved: Vec<String> = files
                            .into_iter()
                            .map(|f| dir.join(f))
                            .filter(|p| p.is_file())
                            .map(|p| p.to_string_lossy().to_string())
                            .collect();
                        if !resolved.is_empty() {
                            states.insert(state, resolved);
                        }
                    }
                }
                if !states.is_empty() {
                    let id = manifest.id.unwrap_or_else(|| folder_name.clone());
                    let label = manifest.label.unwrap_or_else(|| titleize(&id));
                    return Some(ThemeCharacter {
                        id,
                        label,
                        dir: dir.to_string_lossy().to_string(),
                        states,
                        frame_ms: manifest.frame_ms.unwrap_or(420),
                        done_hold_ms: manifest.done_hold_ms.unwrap_or(3200),
                        sleep_after_ms: manifest.sleep_after_ms.unwrap_or(180_000),
                    });
                }
            }
        }
    }

    // Fallback: collect images in folder with simple filename-based state matching
    let assets = scan_assets(dir, IMAGE_EXTS);
    if assets.is_empty() {
        return None;
    }
    let mut states: HashMap<String, Vec<String>> = HashMap::new();
    let idle: Vec<String> = assets
        .iter()
        .filter(|a| {
            let n = a.id.to_lowercase();
            n.starts_with("sit") || n.starts_with("idle")
        })
        .map(|a| a.path.clone())
        .collect();
    states.insert(
        "idle".to_string(),
        if idle.is_empty() {
            vec![assets[0].path.clone()]
        } else {
            idle
        },
    );
    Some(ThemeCharacter {
        label: titleize(&folder_name),
        id: folder_name,
        dir: dir.to_string_lossy().to_string(),
        states,
        frame_ms: 420,
        done_hold_ms: 3200,
        sleep_after_ms: 180_000,
    })
}

fn scan_characters(dir: &Path) -> Vec<ThemeCharacter> {
    let Ok(entries) = fs::read_dir(dir) else {
        return Vec::new();
    };
    let mut chars = Vec::new();
    for entry in entries.flatten() {
        let path = entry.path();
        if path.is_dir() {
            if let Some(ch) = scan_character_dir(&path) {
                chars.push(ch);
            }
        } else if path.is_file() {
            let ext = ext_lower(&path);
            if IMAGE_EXTS.contains(&ext.as_str()) {
                let id = stem_string(&path);
                let mut states = HashMap::new();
                states.insert("idle".to_string(), vec![path.to_string_lossy().to_string()]);
                chars.push(ThemeCharacter {
                    label: titleize(&id),
                    id,
                    dir: dir.to_string_lossy().to_string(),
                    states,
                    frame_ms: 420,
                    done_hold_ms: 3200,
                    sleep_after_ms: 180_000,
                });
            }
        }
    }
    chars.sort_by(|a, b| a.label.to_lowercase().cmp(&b.label.to_lowercase()));
    chars
}

#[tauri::command]
pub async fn ensure_theme_folder(folder: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let trimmed = folder.trim();
        if trimmed.is_empty() {
            return Err("Theme folder path cannot be empty.".to_string());
        }
        let root = PathBuf::from(trimmed);
        for sub in ["palettes", "backgrounds", "icons", "characters"] {
            fs::create_dir_all(root.join(sub))
                .map_err(|e| format!("Failed to create theme subfolder '{}': {}", sub, e))?;
        }
        Ok(root.to_string_lossy().to_string())
    })
    .await
    .map_err(|e| format!("Theme folder task failed: {}", e))?
}

#[tauri::command]
pub async fn scan_theme_folder(folder: String) -> Result<ThemeCatalog, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let trimmed = folder.trim();
        if trimmed.is_empty() {
            return Ok(ThemeCatalog {
                root: String::new(),
                exists: false,
                palettes: Vec::new(),
                backgrounds: Vec::new(),
                icons: Vec::new(),
                characters: Vec::new(),
            });
        }
        let root = PathBuf::from(trimmed);
        if !root.exists() || !root.is_dir() {
            return Ok(ThemeCatalog {
                root: root.to_string_lossy().to_string(),
                exists: false,
                palettes: Vec::new(),
                backgrounds: Vec::new(),
                icons: Vec::new(),
                characters: Vec::new(),
            });
        }

        let mut palettes = Vec::new();
        if let Ok(entries) = fs::read_dir(root.join("palettes")) {
            for entry in entries.flatten() {
                let p = entry.path();
                if p.is_file() && ext_lower(&p) == "json" {
                    if let Some(pal) = parse_palette_file(&p) {
                        palettes.push(pal);
                    }
                }
            }
        }
        palettes.sort_by(|a, b| a.label.to_lowercase().cmp(&b.label.to_lowercase()));

        let backgrounds = scan_assets(&root.join("backgrounds"), BG_EXTS);
        let icons = scan_assets(&root.join("icons"), IMAGE_EXTS);
        let characters = scan_characters(&root.join("characters"));

        Ok(ThemeCatalog {
            root: root.to_string_lossy().to_string(),
            exists: true,
            palettes,
            backgrounds,
            icons,
            characters,
        })
    })
    .await
    .map_err(|e| format!("Theme scan task failed: {}", e))?
}

#[tauri::command]
pub fn open_theme_folder(folder: String) -> Result<(), String> {
    let trimmed = folder.trim();
    if trimmed.is_empty() {
        return Err("Theme folder path cannot be empty.".to_string());
    }
    let root = PathBuf::from(trimmed);
    if !root.exists() {
        fs::create_dir_all(&root)
            .map_err(|e| format!("Failed to create theme folder: {}", e))?;
    }
    #[cfg(windows)]
    {
        Command::new("explorer")
            .arg(root.as_os_str())
            .spawn()
            .map_err(|e| format!("Failed to open Explorer: {}", e))?;
    }
    #[cfg(target_os = "macos")]
    {
        Command::new("open")
            .arg(root.as_os_str())
            .spawn()
            .map_err(|e| format!("Failed to open Finder: {}", e))?;
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        Command::new("xdg-open")
            .arg(root.as_os_str())
            .spawn()
            .map_err(|e| format!("Failed to open file manager: {}", e))?;
    }
    Ok(())
}
