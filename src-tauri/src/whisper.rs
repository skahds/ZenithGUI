use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Manager};

#[cfg(windows)]
use std::os::windows::process::CommandExt;

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

static TMP_SEQ: AtomicU64 = AtomicU64::new(1);

#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WhisperStatus {
    pub available: bool,
    pub binary_path: Option<String>,
    pub model_path: Option<String>,
    pub model_name: Option<String>,
    pub note: Option<String>,
}

fn find_model_in_dir(dir: &Path) -> Option<PathBuf> {
    let preferred = [
        "ggml-base.en.bin",
        "ggml-small.en.bin",
        "ggml-base.bin",
        "ggml-small.bin",
        "ggml-tiny.en.bin",
        "ggml-tiny.bin",
    ];
    for name in preferred {
        let candidate = dir.join(name);
        if candidate.is_file() {
            return Some(candidate);
        }
    }
    let entries = fs::read_dir(dir).ok()?;
    for entry in entries.flatten() {
        let p = entry.path();
        if let Some(name) = p.file_name().and_then(|n| n.to_str()) {
            if name.starts_with("ggml-") && name.ends_with(".bin") && p.is_file() {
                return Some(p);
            }
        }
    }
    None
}

fn candidate_whisper_dirs(app: &AppHandle) -> Vec<PathBuf> {
    let mut dirs = Vec::new();
    // 1. Bundled Tauri resource directory (installed package)
    if let Ok(res_dir) = app.path().resource_dir() {
        dirs.push(res_dir.join("resources").join("whisper"));
        dirs.push(res_dir.join("whisper"));
    }
    // 2. Repo-local resources directory during development
    if let Some(repo_root) = Path::new(env!("CARGO_MANIFEST_DIR")).parent() {
        dirs.push(repo_root.join("src-tauri").join("resources").join("whisper"));
    }
    // 3. Fallback next to the running executable
    if let Ok(exe) = std::env::current_exe() {
        if let Some(parent) = exe.parent() {
            dirs.push(parent.join("resources").join("whisper"));
            dirs.push(parent.join("whisper"));
        }
    }
    dirs
}

fn locate_whisper(app: &AppHandle) -> (Option<PathBuf>, Option<PathBuf>) {
    let bin_name = if cfg!(windows) {
        "whisper-cli.exe"
    } else {
        "whisper-cli"
    };
    for dir in candidate_whisper_dirs(app) {
        let bin = dir.join(bin_name);
        if bin.is_file() {
            let model = find_model_in_dir(&dir);
            if model.is_some() {
                return (Some(bin), model);
            }
        }
    }
    (None, None)
}

#[tauri::command]
pub fn get_whisper_status(app: AppHandle) -> WhisperStatus {
    let (bin, model) = locate_whisper(&app);
    match (bin, model) {
        (Some(b), Some(m)) => {
            let model_name = m
                .file_stem()
                .and_then(|s| s.to_str())
                .map(|s| s.trim_start_matches("ggml-").to_string());
            WhisperStatus {
                available: true,
                binary_path: Some(b.to_string_lossy().to_string()),
                model_path: Some(m.to_string_lossy().to_string()),
                model_name,
                note: None,
            }
        }
        _ => WhisperStatus {
            available: false,
            binary_path: None,
            model_path: None,
            model_name: None,
            note: Some(
                "Local whisper.cpp not found. Run scripts/download-whisper.ps1 to install it."
                    .to_string(),
            ),
        },
    }
}

fn clean_transcript(raw: &str) -> String {
    raw.lines()
        .map(str::trim)
        .filter(|line| !line.is_empty())
        // Filter common Whisper silence/non-speech hallucinations
        .filter(|line| {
            let lower = line.to_ascii_lowercase();
            !matches!(
                lower.as_str(),
                "[blank_audio]"
                    | "(blank audio)"
                    | "[silence]"
                    | "(silence)"
                    | "[music]"
                    | "(music)"
                    | "[applause]"
                    | "(applause)"
                    | "you"
            )
        })
        .collect::<Vec<_>>()
        .join(" ")
        .trim()
        .to_string()
}

fn decode_base64(input: &str) -> Result<Vec<u8>, String> {
    let mut out = Vec::with_capacity(input.len() * 3 / 4);
    let mut buf: u32 = 0;
    let mut bits: u8 = 0;
    for b in input.bytes() {
        if b.is_ascii_whitespace() {
            continue;
        }
        if b == b'=' {
            break;
        }
        let val = match b {
            b'A'..=b'Z' => b - b'A',
            b'a'..=b'z' => b - b'a' + 26,
            b'0'..=b'9' => b - b'0' + 52,
            b'+' => 62,
            b'/' => 63,
            _ => return Err("Invalid base64 character in audio payload".to_string()),
        };
        buf = (buf << 6) | (val as u32);
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push(((buf >> bits) & 0xff) as u8);
        }
    }
    Ok(out)
}

struct TempFileGuard(PathBuf);
impl Drop for TempFileGuard {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.0);
    }
}

#[tauri::command]
pub async fn transcribe_audio(
    app: AppHandle,
    wav_base64: String,
    initial_prompt: Option<String>,
    language: Option<String>,
) -> Result<String, String> {
    let (bin_path, model_path) = locate_whisper(&app);
    let (Some(bin), Some(model)) = (bin_path, model_path) else {
        return Err(
            "Local whisper.cpp is not installed. Run scripts/download-whisper.ps1 first."
                .to_string(),
        );
    };

    tauri::async_runtime::spawn_blocking(move || {
        let wav_bytes = decode_base64(&wav_base64)?;
        drop(wav_base64);
        if wav_bytes.len() < 44 {
            return Ok(String::new());
        }

        let seq = TMP_SEQ.fetch_add(1, Ordering::Relaxed);
        let ts = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_millis())
            .unwrap_or(0);
        let tmp_wav = std::env::temp_dir().join(format!("zenith-whisper-{}-{}.wav", ts, seq));
        fs::write(&tmp_wav, &wav_bytes)
            .map_err(|e| format!("Failed to write temp audio file: {}", e))?;
        drop(wav_bytes);
        let _guard = TempFileGuard(tmp_wav.clone());

        let mut cmd = Command::new(&bin);
        if let Some(parent) = bin.parent() {
            cmd.current_dir(parent);
        }
        cmd.arg("-m")
            .arg(&model)
            .arg("-f")
            .arg(&tmp_wav)
            .arg("-nt") // no timestamps
            .arg("-np") // no prints / progress spam
            .arg("-l")
            .arg(language.as_deref().unwrap_or("en"));

        if let Some(prompt) = initial_prompt.as_deref().map(str::trim) {
            if !prompt.is_empty() {
                cmd.arg("--prompt").arg(prompt);
            }
        }

        cmd.stdout(Stdio::piped()).stderr(Stdio::piped());
        #[cfg(windows)]
        cmd.creation_flags(CREATE_NO_WINDOW);

        let output = cmd
            .output()
            .map_err(|e| format!("Failed to run whisper-cli: {}", e))?;

        if !output.status.success() {
            let stderr = String::from_utf8_lossy(&output.stderr);
            return Err(format!(
                "whisper-cli exited with {}: {}",
                output.status,
                stderr.trim()
            ));
        }

        let stdout = String::from_utf8_lossy(&output.stdout);
        Ok(clean_transcript(&stdout))
    })
    .await
    .map_err(|e| format!("Transcription task failed: {}", e))?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cleans_silence_tokens() {
        assert_eq!(clean_transcript("  [BLANK_AUDIO]\n"), "");
        assert_eq!(clean_transcript("Hello world\n  [silence] \n"), "Hello world");
        assert_eq!(clean_transcript("Fix cliAdapter.ts"), "Fix cliAdapter.ts");
    }
}
