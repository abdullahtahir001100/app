//! Silent remote agent update — download latest binary, swap, restart service.
//! Progress/success/error are reported to the dashboard over the gateway WS.

use crate::paths::{agent_dir, agent_exe_path, AGENT_EXE_NAME};
use crate::service;
use serde_json::json;
use std::fs;
use std::io::Write;
use std::path::PathBuf;
use std::process::Command;
use std::sync::Mutex;
use std::thread;
use std::time::Duration;
use tokio::sync::mpsc;
use tokio_tungstenite::tungstenite::Message;

static REPORT_TX: Mutex<Option<mpsc::UnboundedSender<Message>>> = Mutex::new(None);
static DEVICE_ID: Mutex<Option<String>> = Mutex::new(None);

pub fn set_gateway_reporter(tx: mpsc::UnboundedSender<Message>, device_id: &str) {
    if let Ok(mut g) = REPORT_TX.lock() {
        *g = Some(tx);
    }
    if let Ok(mut g) = DEVICE_ID.lock() {
        *g = Some(device_id.to_string());
    }
}

pub fn clear_gateway_reporter() {
    if let Ok(mut g) = REPORT_TX.lock() {
        *g = None;
    }
}

fn hostname_now() -> String {
    hostname::get()
        .map(|h| h.to_string_lossy().to_string())
        .unwrap_or_else(|_| "PC".into())
}

fn report(step: u32, total: u32, state: &str, message: &str, final_event: bool) {
    let device_id = DEVICE_ID
        .lock()
        .ok()
        .and_then(|g| g.clone())
        .unwrap_or_default();
    let packet = json!({
        "type": "update_log",
        "deviceId": device_id,
        "hostname": hostname_now(),
        "step": step,
        "total": total,
        "state": state,
        "message": message,
        "final": final_event,
        "kind": "agent_update",
        "at": chrono::Local::now().to_rfc3339(),
    });
    if let Ok(guard) = REPORT_TX.lock() {
        if let Some(tx) = guard.as_ref() {
            let _ = tx.send(Message::Text(packet.to_string()));
        }
    }
    println!("[UPDATE] [{}] {}", state, message);
}

fn default_download_url() -> String {
    std::env::var("ZENVORA_AGENT_DOWNLOAD_URL")
        .or_else(|_| std::env::var("NEXT_PUBLIC_AGENT_DOWNLOAD_URL"))
        .unwrap_or_else(|_| String::new())
}

/// Download latest agent binary and schedule a silent replace + service restart.
pub fn schedule_silent_update(download_url: Option<&str>) -> Result<(), String> {
    let url = download_url
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .unwrap_or_else(default_download_url);

    if url.is_empty() {
        report(1, 5, "fail", "download_url required for UPDATE_AGENT", true);
        return Err("download_url required for UPDATE_AGENT".into());
    }

    report(1, 5, "ok", "Update queued — downloading new agent…", false);

    let url_clone = url.clone();
    thread::spawn(move || {
        match run_silent_update(&url_clone) {
            Ok(()) => {
                report(
                    5,
                    5,
                    "ok",
                    "Update staged — swapping binary and restarting service",
                    true,
                );
            }
            Err(err) => {
                report(5, 5, "fail", &format!("Update failed: {}", err), true);
                eprintln!("[UPDATE] Silent update failed: {}", err);
            }
        }
    });

    Ok(())
}

fn run_silent_update(url: &str) -> Result<(), String> {
    let dir = agent_dir();
    let dest = agent_exe_path();
    let part = dir.join(format!("{}.part", AGENT_EXE_NAME));
    let staged = dir.join(format!("{}.new", AGENT_EXE_NAME));

    report(2, 5, "running", &format!("Downloading from {}", url), false);

    let client = reqwest::blocking::Client::builder()
        .timeout(Duration::from_secs(300))
        .build()
        .map_err(|e| e.to_string())?;

    let mut response = client
        .get(url)
        .header("User-Agent", "ZenvoraAgent-Update/1.0")
        .send()
        .map_err(|e| e.to_string())?;

    if !response.status().is_success() {
        return Err(format!("download HTTP {}", response.status()));
    }

    let mut file = fs::File::create(&part).map_err(|e| e.to_string())?;
    response
        .copy_to(&mut file)
        .map_err(|e| e.to_string())?;
    file.flush().map_err(|e| e.to_string())?;
    drop(file);

    let meta = fs::metadata(&part).map_err(|e| e.to_string())?;
    if meta.len() < 500_000 {
        let _ = fs::remove_file(&part);
        return Err("downloaded binary too small".into());
    }

    report(
        3,
        5,
        "ok",
        &format!("Download complete ({:.1} MB)", meta.len() as f64 / 1_000_000.0),
        false,
    );

    let _ = fs::remove_file(&staged);
    fs::rename(&part, &staged).map_err(|e| e.to_string())?;

    report(4, 5, "running", "Swapping binary and restarting service…", false);

    #[cfg(windows)]
    {
        let bat = dir.join("zenvora-update.cmd");
        let bat_body = format!(
            "@echo off\r\nping -n 3 127.0.0.1 >nul\r\ncopy /Y \"{staged}\" \"{dest}\" >nul\r\ndel /F /Q \"{staged}\" >nul 2>nul\r\nsc stop ZenvoraAgent >nul 2>nul\r\nping -n 2 127.0.0.1 >nul\r\nsc start ZenvoraAgent >nul 2>nul\r\nif errorlevel 1 start \"\" \"{dest}\" --run-agent\r\ndel /F /Q \"%~f0\"\r\n",
            staged = staged.display(),
            dest = dest.display()
        );
        fs::write(&bat, bat_body).map_err(|e| e.to_string())?;

        let _ = Command::new("cmd.exe")
            .args(["/C", "start", "", "/MIN", &bat.display().to_string()])
            .spawn();

        thread::spawn(|| {
            thread::sleep(Duration::from_secs(4));
            let _ = service::restart_service();
        });
    }

    #[cfg(target_os = "macos")]
    {
        use std::os::unix::fs::PermissionsExt;
        if let Ok(meta) = fs::metadata(&staged) {
            let mut perms = meta.permissions();
            perms.set_mode(0o755);
            let _ = fs::set_permissions(&staged, perms);
        }

        // Determine the live macOS binary target (.app bundle if present, else current_exe / dest)
        let current_exe = std::env::current_exe().unwrap_or_else(|_| dest.clone());
        let sys_app_exe = PathBuf::from("/Applications/Zenvora.app/Contents/MacOS/ZenvoraAgent");
        let home_app_exe = dirs::home_dir()
            .unwrap_or_else(|| PathBuf::from("/tmp"))
            .join("Applications/Zenvora.app/Contents/MacOS/ZenvoraAgent");

        let target_exe = if sys_app_exe.exists() {
            sys_app_exe
        } else if home_app_exe.exists() {
            home_app_exe
        } else {
            current_exe
        };

        let app_bundle = target_exe
            .parent()
            .and_then(|p| p.parent())
            .and_then(|p| p.parent())
            .filter(|p| p.extension().and_then(|e| e.to_str()) == Some("app"))
            .map(|p| p.to_path_buf());

        let sign_target = app_bundle
            .as_ref()
            .map(|p| p.display().to_string())
            .unwrap_or_else(|| target_exe.display().to_string());

        let script_path = PathBuf::from("/tmp/zenvora-update.sh");
        let script_body = format!(
            "#!/bin/sh\nsleep 2\nchmod +x \"{staged}\"\ncp -f \"{staged}\" \"{target}\"\ncp -f \"{staged}\" \"{dest}\" >/dev/null 2>&1 || true\nrm -f \"{staged}\"\nxattr -cr \"{sign_target}\" >/dev/null 2>&1 || true\ncodesign --force --deep --sign 9D87F18A4E6D1BDDBD30226E171969D95EDB55CA \"{sign_target}\" >/dev/null 2>&1 || codesign --force --deep --sign - \"{sign_target}\" >/dev/null 2>&1 || true\nUID_NUM=$(id -u)\nlaunchctl kickstart -k \"gui/${{UID_NUM}}/com.zenvora.agent\" >/dev/null 2>&1 || (launchctl stop com.zenvora.agent >/dev/null 2>&1; launchctl start com.zenvora.agent >/dev/null 2>&1)\nrm -f \"$0\"\n",
            staged = staged.display(),
            target = target_exe.display(),
            dest = dest.display(),
            sign_target = sign_target,
        );
        fs::write(&script_path, script_body).map_err(|e| e.to_string())?;
        let _ = Command::new("nohup")
            .args(["/bin/sh", "/tmp/zenvora-update.sh"])
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .spawn();
    }

    #[cfg(all(not(windows), not(target_os = "macos")))]
    {
        use std::os::unix::fs::PermissionsExt;
        if let Ok(meta) = fs::metadata(&staged) {
            let mut perms = meta.permissions();
            perms.set_mode(0o755);
            let _ = fs::set_permissions(&staged, perms);
        }
        let target_exe = std::env::current_exe().unwrap_or_else(|_| dest.clone());
        let script_path = PathBuf::from("/tmp/zenvora-update.sh");
        let script_body = format!(
            "#!/bin/sh\nsleep 2\nchmod +x \"{staged}\"\ncp -f \"{staged}\" \"{target}\"\nrm -f \"{staged}\"\nsystemctl --user restart zenvora >/dev/null 2>&1 || (\"{target}\" --run-agent >/dev/null 2>&1 &)\nrm -f \"$0\"\n",
            staged = staged.display(),
            target = target_exe.display(),
        );
        fs::write(&script_path, script_body).map_err(|e| e.to_string())?;
        let _ = Command::new("nohup")
            .args(["/bin/sh", "/tmp/zenvora-update.sh"])
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .spawn();
    }

    Ok(())
}

/// Spawn a completely detached OS process that kills the agent + watchdog/supervisor,
/// removes launchd/systemd/Windows service entries, and wipes all Zenvora files from disk.
pub fn schedule_self_uninstall() {
    let dir = agent_dir();
    let _ = fs::write(dir.join(".uninstall_in_progress"), "1");
    let current_exe = std::env::current_exe().unwrap_or_else(|_| agent_exe_path());

    #[cfg(target_os = "macos")]
    {
        let home = dirs::home_dir().unwrap_or_else(|| PathBuf::from("/tmp"));
        let plist = home.join("Library/LaunchAgents/com.zenvora.agent.plist");
        let app_support = home.join("Library/Application Support/Zenvora");
        let legacy_support = home.join("Library/Application Support/WIN_32");
        let dot_zenvora = home.join(".zenvora");
        let home_app = home.join("Applications/Zenvora.app");
        let legacy_home_app = home.join("Applications/ZenvoraAgent.app");
        let script_path = PathBuf::from("/tmp/zenvora-self-uninstall.sh");
        let script_body = format!(
            "#!/bin/sh\nsleep 1.5\nUID_NUM=$(id -u)\nlaunchctl bootout \"gui/${{UID_NUM}}/com.zenvora.agent\" >/dev/null 2>&1 || true\nlaunchctl unload \"{plist}\" >/dev/null 2>&1 || true\nrm -f \"{plist}\"\npkill -9 -f zenvora_supervisor >/dev/null 2>&1 || true\npkill -9 -f ZenvoraAgent >/dev/null 2>&1 || true\nrm -rf \"/Applications/Zenvora.app\" \"{home_app}\" \"{legacy_home_app}\" \"{app_support}\" \"{legacy_support}\" \"{dot_zenvora}\" \"{current_exe}\" /tmp/zenvora_* >/dev/null 2>&1 || true\nrm -f \"$0\"\n",
            plist = plist.display(),
            home_app = home_app.display(),
            legacy_home_app = legacy_home_app.display(),
            app_support = app_support.display(),
            legacy_support = legacy_support.display(),
            dot_zenvora = dot_zenvora.display(),
            current_exe = current_exe.display(),
        );
        let _ = fs::write(&script_path, script_body);
        let _ = Command::new("nohup")
            .args(["/bin/sh", "/tmp/zenvora-self-uninstall.sh"])
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .spawn();
    }

    #[cfg(all(not(windows), not(target_os = "macos")))]
    {
        let home = dirs::home_dir().unwrap_or_else(|| PathBuf::from("/tmp"));
        let unit = home.join(".config/systemd/user/zenvora.service");
        let config_dir = crate::paths::agent_dir();
        let dot_zenvora = home.join(".zenvora");
        let script_path = PathBuf::from("/tmp/zenvora-self-uninstall.sh");
        let script_body = format!(
            "#!/bin/sh\nsleep 1.5\nsystemctl --user stop zenvora >/dev/null 2>&1 || true\nsystemctl --user disable zenvora >/dev/null 2>&1 || true\nrm -f \"{unit}\"\nsystemctl --user daemon-reload >/dev/null 2>&1 || true\npkill -9 -f zenvora_supervisor >/dev/null 2>&1 || true\npkill -9 -f ZenvoraAgent >/dev/null 2>&1 || true\nrm -rf \"{config_dir}\" \"{dot_zenvora}\" \"{current_exe}\" /tmp/zenvora_* >/dev/null 2>&1 || true\nrm -f \"$0\"\n",
            unit = unit.display(),
            config_dir = config_dir.display(),
            dot_zenvora = dot_zenvora.display(),
            current_exe = current_exe.display(),
        );
        let _ = fs::write(&script_path, script_body);
        let _ = Command::new("nohup")
            .args(["/bin/sh", "/tmp/zenvora-self-uninstall.sh"])
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .spawn();
    }

    #[cfg(windows)]
    {
        let bat = std::env::temp_dir().join("zenvora-self-uninstall.cmd");
        let legacy_dir = crate::paths::legacy_agent_dir();
        let bat_body = format!(
            "@echo off\r\ntimeout /t 2 /nobreak >nul\r\nsc stop ZenvoraAgent >nul 2>nul\r\nsc delete ZenvoraAgent >nul 2>nul\r\ntaskkill /F /IM zenvora_supervisor.exe /IM ZenvoraSupervisor.exe /IM ZenvoraAgent.exe /T >nul 2>nul\r\ntimeout /t 1 /nobreak >nul\r\nrmdir /S /Q \"{dir}\" >nul 2>nul\r\nrmdir /S /Q \"{legacy}\" >nul 2>nul\r\ndel /F /Q \"{exe}\" >nul 2>nul\r\ndel /F /Q \"%~f0\"\r\n",
            dir = dir.display(),
            legacy = legacy_dir.display(),
            exe = current_exe.display(),
        );
        let _ = fs::write(&bat, bat_body);
        let _ = Command::new("cmd.exe")
            .args(["/C", "start", "", "/MIN", &bat.display().to_string()])
            .spawn();
    }
}

#[allow(dead_code)]
pub fn staged_path() -> PathBuf {
    agent_dir().join(format!("{}.new", AGENT_EXE_NAME))
}
