use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, Instant};
use tauri::{AppHandle, Manager};
use whisper_rs::{
    FullParams, SamplingStrategy, WhisperContext, WhisperContextParameters, WhisperState,
};

const BASE: &str = "ggml-base.en.bin";
const SMALL: &str = "ggml-small.en-q5_1.bin";

#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WhisperStatus {
    pub available: bool,
    pub model_path: Option<String>,
    pub model_name: Option<String>,
    pub note: Option<String>,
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
        dirs.push(
            repo_root
                .join("src-tauri")
                .join("resources")
                .join("whisper"),
        );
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

fn locate_model(app: &AppHandle, preview: bool) -> Option<PathBuf> {
    let dirs = candidate_whisper_dirs(app);
    let names = if preview {
        [BASE, SMALL]
    } else {
        [SMALL, BASE]
    };
    names
        .iter()
        .find_map(|name| dirs.iter().map(|dir| dir.join(name)).find(|p| p.is_file()))
}

#[tauri::command]
pub fn get_whisper_status(app: AppHandle) -> WhisperStatus {
    let path = locate_model(&app, false);
    WhisperStatus {
        available: path.is_some(),
        model_name: path
            .as_ref()
            .and_then(|p| p.file_stem())
            .map(|n| n.to_string_lossy().trim_start_matches("ggml-").to_owned()),
        model_path: path.as_ref().map(|p| p.display().to_string()),
        note: path
            .is_none()
            .then(|| "Run scripts/download-whisper.ps1 to install local speech models.".to_owned()),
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

struct Engine {
    path: PathBuf,
    context: WhisperContext,
    state: WhisperState,
    used: Instant,
}

static PREVIEW: Mutex<Option<Engine>> = Mutex::new(None);
static FINAL: Mutex<Option<Engine>> = Mutex::new(None);
const IDLE: Duration = Duration::from_secs(45);

fn load(path: &Path) -> Result<WhisperContext, String> {
    let mut config = WhisperContextParameters::default();
    config.use_gpu(cfg!(feature = "vulkan"));
    WhisperContext::new_with_params(path, config)
        .map_err(|e| format!("Cannot load {}: {e}", path.display()))
}

// Each slot has one reaper while loaded. Never unload during inference.
fn expire(slot: &'static Mutex<Option<Engine>>) {
    let mut delay = IDLE;
    loop {
        std::thread::sleep(delay);
        let Ok(mut guard) = slot.lock() else { return };
        let Some(engine) = guard.as_ref() else { return };
        delay = IDLE.saturating_sub(engine.used.elapsed());
        if delay.is_zero() {
            *guard = None;
            return;
        }
    }
}

fn run(path: PathBuf, preview: bool, audio: &[f32], prompt: &str) -> Result<String, String> {
    let slot = if preview { &PREVIEW } else { &FINAL };
    let mut guard = slot.lock().map_err(|_| "Whisper worker unavailable")?;
    if guard.as_ref().is_none_or(|e| e.path != path) {
        // Both warm-up calls can arrive together. Initialize the shared backend
        // one model at a time, without serializing subsequent CPU inference.
        static INIT: Mutex<()> = Mutex::new(());
        let _init = INIT.lock().map_err(|_| "Whisper initialization failed")?;
        let context = load(&path)?;
        let state = context.create_state().map_err(|e| e.to_string())?;
        if guard.is_none() {
            std::thread::spawn(move || expire(slot));
        }
        *guard = Some(Engine {
            path,
            context,
            state,
            used: Instant::now(),
        });
    }
    let engine = guard.as_mut().unwrap();
    let result = if audio.is_empty() {
        Ok(String::new())
    } else {
        let tokens = engine
            .context
            .tokenize(&prompt.replace('\0', ""), 1024)
            .unwrap_or_default();
        decode(&mut engine.state, preview, audio, &tokens)
    };
    engine.used = Instant::now();
    result
}

fn decode(
    state: &mut WhisperState,
    preview: bool,
    audio: &[f32],
    tokens: &[i32],
) -> Result<String, String> {
    let strategy = if preview {
        SamplingStrategy::Greedy { best_of: 1 }
    } else {
        SamplingStrategy::BeamSearch {
            beam_size: 3,
            patience: -1.0,
        }
    };
    let mut params = FullParams::new(strategy);
    params.set_n_threads(std::thread::available_parallelism().map_or(4, |n| n.get().min(6)) as i32);
    // English is the default for both .en models.
    params.set_no_context(true);
    params.set_print_progress(false);
    params.set_print_realtime(false);
    params.set_print_timestamps(false);
    if preview {
        params.set_single_segment(true);
        params.set_audio_ctx(384);
        params.set_temperature_inc(0.0);
    } else if audio.len() < 24 * 16000 {
        // Whisper encodes 50 frames per second. Keep padding for the final words.
        let frames = audio.len().div_ceil(320) + 128;
        params.set_audio_ctx(frames.next_multiple_of(64).max(384) as i32);
        params.set_no_timestamps(true);
    }
    params.set_tokens(tokens);
    state.full(params, audio).map_err(|e| e.to_string())?;
    let mut lines = Vec::new();
    for segment in state.as_iter() {
        lines.push(
            segment
                .to_str_lossy()
                .map_err(|e| e.to_string())?
                .into_owned(),
        );
    }
    Ok(clean_transcript(&lines.join("\n")))
}

#[tauri::command]
pub async fn warm_whisper(app: AppHandle, preview: bool) -> Result<(), String> {
    let path = locate_model(&app, preview).ok_or("Missing Whisper model")?;
    tauri::async_runtime::spawn_blocking(move || run(path, preview, &[], "").map(|_| ()))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn transcribe_audio(
    app: AppHandle,
    wav_base64: String,
    initial_prompt: Option<String>,
    preview: bool,
) -> Result<String, String> {
    let path = locate_model(&app, preview).ok_or("Missing Whisper model")?;
    tauri::async_runtime::spawn_blocking(move || {
        // VoiceRecorder produces a fixed 44-byte WAV header and mono 16 kHz PCM.
        let wav = decode_base64(&wav_base64)?;
        let pcm = wav.get(44..).ok_or("Invalid recording")?;
        let audio: Vec<_> = pcm
            .chunks_exact(2)
            .map(|b| i16::from_le_bytes([b[0], b[1]]) as f32 / 32768.)
            .collect();
        if audio.len() < 6400 {
            return Ok(String::new());
        }
        run(
            path,
            preview,
            &audio,
            initial_prompt.as_deref().unwrap_or_default(),
        )
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    #[ignore = "requires local models and whisper.cpp samples/jfk.wav in target"]
    fn benchmark_dictation() {
        let data = std::fs::read("target/jfk.wav").unwrap();
        let pcm: Vec<_> = data[44..]
            .chunks_exact(2)
            .map(|b| i16::from_le_bytes([b[0], b[1]]) as f32 / 32768.)
            .collect();
        for (preview, model, audio) in [(true, BASE, &pcm[..80000]), (false, SMALL, &pcm[..])] {
            for _ in 0..3 {
                let start = Instant::now();
                let text = run(
                    Path::new("resources/whisper").join(model),
                    preview,
                    audio,
                    "ZenithGUI, Tauri, Claude Code.",
                )
                .unwrap();
                println!("{model} {:?} {text}", start.elapsed());
                assert!(text.to_lowercase().contains("americans"));
            }
        }
    }

    #[test]
    fn cleans_silence_tokens() {
        assert_eq!(clean_transcript("  [BLANK_AUDIO]\n"), "");
        assert_eq!(
            clean_transcript("Hello world\n  [silence] \n"),
            "Hello world"
        );
        assert_eq!(clean_transcript("Fix cliAdapter.ts"), "Fix cliAdapter.ts");
    }
}
