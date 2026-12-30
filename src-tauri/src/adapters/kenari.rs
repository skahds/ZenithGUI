use std::env;
use std::io::Write;
use std::path::PathBuf;
use std::process::{Command, Stdio};

fn api_key() -> Option<String> {
    if let Ok(key) = env::var("KENARI_API_KEY") {
        if !key.trim().is_empty() {
            return Some(key);
        }
    }
    let data = env::var_os("XDG_DATA_HOME")
        .map(PathBuf::from)
        .filter(|path| path.is_absolute())
        .or_else(|| crate::user_home_dir().map(|home| home.join(".local/share")))?;
    let auth = std::fs::read(data.join("opencode/auth.json")).ok()?;
    let auth: serde_json::Value = serde_json::from_slice(&auth).ok()?;
    let provider = auth.get("kenari")?;
    if provider.get("type")? != "api" {
        return None;
    }
    Some(provider.get("key")?.as_str()?.to_owned())
}

pub fn fetch_usage() -> Result<String, String> {
    let key = api_key().ok_or("Kenari credentials unavailable")?;
    let key = key.trim();
    if key.is_empty() || !key.bytes().all(|b| b.is_ascii_graphic()) {
        return Err("Invalid Kenari credential".into());
    }

    #[cfg(windows)]
    let mut cmd = {
        use std::os::windows::process::CommandExt;
        let root = env::var_os("SystemRoot").ok_or("Missing system root")?;
        let mut cmd = Command::new(PathBuf::from(root).join("System32/curl.exe"));
        cmd.creation_flags(super::CREATE_NO_WINDOW);
        cmd
    };
    #[cfg(not(windows))]
    let mut cmd = Command::new("/usr/bin/curl");

    // Disable curl configuration and pass the credential only over stdin.
    let mut child = cmd
        .args([
            "-q",
            "--silent",
            "--fail",
            "--max-time",
            "10",
            "--header",
            "@-",
            "https://kenari.id/v1/account/quota",
        ])
        .env_remove("KENARI_API_KEY")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|_| "Could not launch curl")?;
    let sent = writeln!(child.stdin.take().unwrap(), "Authorization: Bearer {key}");
    let output = child
        .wait_with_output()
        .map_err(|_| "Kenari quota failed")?;
    if sent.is_err() || !output.status.success() {
        return Err("Kenari quota unavailable".into());
    }
    String::from_utf8(output.stdout).map_err(|_| "Invalid Kenari response".into())
}
