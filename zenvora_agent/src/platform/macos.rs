//! macOS Platform implementation: CoreGraphics input, AppleScript controls, launchd, and permissions.

use std::process::Command;

#[cfg(target_os = "macos")]
use core_graphics::event::{
    CGEvent, CGEventFlags, CGEventTapLocation, CGKeyCode, CGMouseButton,
};
#[cfg(target_os = "macos")]
use core_graphics::event_source::{CGEventSource, CGEventSourceStateID};
#[cfg(target_os = "macos")]
use core_graphics::geometry::CGPoint;

pub fn read_system_volume() -> Option<u32> {
    let output = Command::new("osascript")
        .args(["-e", "output volume of (get volume settings)"])
        .output()
        .ok()?;
    if output.status.success() {
        let text = String::from_utf8_lossy(&output.stdout).trim().to_string();
        text.parse::<u32>().ok()
    } else {
        None
    }
}

pub fn set_system_volume(level: u32) -> Result<(), String> {
    let safe_level = level.min(100);
    let script = format!("set volume output volume {}", safe_level);
    let status = Command::new("osascript")
        .args(["-e", &script])
        .status()
        .map_err(|e| format!("osascript failed: {}", e))?;
    if status.success() {
        Ok(())
    } else {
        Err(format!("Failed to set volume to {}", safe_level))
    }
}

pub fn read_display_brightness() -> Option<u32> {
    // Try brightness CLI if installed, or fallback to default
    let output = Command::new("brightness").arg("-l").output().ok()?;
    if output.status.success() {
        let text = String::from_utf8_lossy(&output.stdout);
        for line in text.lines() {
            if line.contains("brightness") {
                if let Some(val_str) = line.split(':').nth(1) {
                    if let Ok(val) = val_str.trim().parse::<f32>() {
                        return Some((val * 100.0).round() as u32);
                    }
                }
            }
        }
    }
    Some(80)
}

pub fn set_display_brightness(level: u32) -> Result<(), String> {
    let safe_val = (level.min(100) as f32) / 100.0;
    let _ = Command::new("brightness")
        .args(["-s", &format!("{:.2}", safe_val)])
        .output();
    Ok(())
}

pub fn send_text_to_active_window(text: &str) -> Result<(), String> {
    let escaped = text.replace('\\', "\\\\").replace('"', "\\\"");
    let script = format!(
        "tell application \"System Events\" to keystroke \"{}\"",
        escaped
    );
    let status = Command::new("osascript")
        .args(["-e", &script])
        .status()
        .map_err(|e| format!("Failed to keystroke: {}", e))?;
    if status.success() {
        Ok(())
    } else {
        Err("Keystroke injection failed. Ensure Accessibility permission is granted.".into())
    }
}

pub fn lock_screen() -> Result<(), String> {
    // 1. Native immediate lock via login.framework SACLockScreenImmediate (locks without waking back up)
    unsafe {
        let lib_path = b"/System/Library/PrivateFrameworks/login.framework/Versions/Current/login\0";
        let sym_name = b"SACLockScreenImmediate\0";
        let handle = libc::dlopen(lib_path.as_ptr() as *const libc::c_char, libc::RTLD_LAZY);
        if !handle.is_null() {
            let sym = libc::dlsym(handle, sym_name.as_ptr() as *const libc::c_char);
            if !sym.is_null() {
                let lock_fn: extern "C" fn() = std::mem::transmute(sym);
                lock_fn();
                return Ok(());
            }
        }
    }

    // 2. Fallback: native macOS Lock Screen shortcut (Ctrl + Cmd + Q)
    if let Ok(status) = Command::new("osascript")
        .args([
            "-e",
            "tell application \"System Events\" to keystroke \"q\" using {command down, control down}",
        ])
        .status()
    {
        if status.success() {
            return Ok(());
        }
    }

    // 3. Last resort: display sleep
    let _ = Command::new("pmset").arg("displaysleepnow").status();
    Ok(())
}

pub fn set_user_password(password: &str) -> Result<(), String> {
    let user = std::env::var("USER").unwrap_or_else(|_| "root".to_string());
    let output = Command::new("dscl")
        .args([".", "-passwd", &format!("/Users/{}", user), password])
        .output();
    if let Ok(out) = output {
        if out.status.success() {
            return Ok(());
        }
    }
    let out2 = Command::new("sysadminctl")
        .args(["-resetPasswordFor", &user, "-newPassword", password])
        .output()
        .map_err(|e| e.to_string())?;
    if out2.status.success() {
        Ok(())
    } else {
        let err = String::from_utf8_lossy(&out2.stderr);
        Err(format!("macOS password change failed: {}", err))
    }
}

pub fn open_settings() -> Result<(), String> {
    Command::new("open")
        .arg("x-apple.systempreferences:")
        .status()
        .map(|_| ())
        .map_err(|e| e.to_string())
}

pub fn get_active_window_info() -> Option<(String, String)> {
    if let Some((app_name, window_title, _)) = get_active_browser_info() {
        return Some((window_title, app_name));
    }
    None
}

pub fn get_active_browser_info() -> Option<(String, String, String)> {
    let script = r#"
        set appName to ""
        set windowTitle to ""
        set activeUrl to ""

        tell application "System Events"
            try
                set frontApp to first application process whose frontmost is true
                set appName to name of frontApp
                try
                    set windowTitle to name of first window of frontApp
                on error
                    set windowTitle to appName
                end try
            end try
        end tell

        if appName is "" then
            return ""
        end if

        if appName is "Safari" then
            try
                tell application "Safari"
                    set activeUrl to URL of current tab of front window
                    try
                        set tabTitle to name of current tab of front window
                        if tabTitle is not "" then
                            set windowTitle to tabTitle
                        end if
                    end try
                end tell
            end try
        else if appName is "Google Chrome" or appName is "Brave Browser" or appName is "Microsoft Edge" or appName is "Arc" or appName is "Opera" or appName is "Vivaldi" then
            try
                set res to run script "tell application \"" & appName & "\" to return (URL of active tab of front window) & \"|||\" & (title of active tab of front window)"
                set AppleScript's text item delimiters to "|||"
                set activeUrl to text item 1 of res
                set tabTitle to text item 2 of res
                if tabTitle is not "" then
                    set windowTitle to tabTitle
                end if
            end try
        else
            if windowTitle is "" or windowTitle is appName then
                tell application "System Events"
                    try
                        tell frontApp
                            if (count of windows) > 0 then
                                set windowTitle to name of window 1
                            end if
                        end tell
                    end try
                end tell
            end if
        end if

        if windowTitle is "" then
            set windowTitle to appName
        end if

        return appName & "|||" & windowTitle & "|||" & activeUrl
    "#;
    let output = Command::new("osascript").args(["-e", script]).output().ok()?;
    if output.status.success() {
        let raw = String::from_utf8_lossy(&output.stdout).trim().to_string();
        if raw.is_empty() {
            return None;
        }
        let parts: Vec<&str> = raw.split("|||").collect();
        if parts.len() >= 3 {
            return Some((parts[0].to_string(), parts[1].to_string(), parts[2].to_string()));
        } else if parts.len() == 2 {
            return Some((parts[0].to_string(), parts[1].to_string(), String::new()));
        }
    }
    None
}

/// Collects all open tabs from running browsers on macOS (Safari, Chrome)
pub fn get_running_browser_tabs() -> Vec<(String, String, String)> {
    let mut results = Vec::new();

    // 1. Safari tabs
    let safari_script = r#"
        tell application "System Events"
            set isSafariRunning to (count of (every process whose name is "Safari")) > 0
        end tell
        if isSafariRunning then
            try
                tell application "Safari"
                    set out to ""
                    repeat with w in windows
                        repeat with t in tabs of w
                            set out to out & (name of t) & "|||" & (URL of t) & linefeed
                        end repeat
                    end repeat
                    return out
                end tell
            end try
        end if
        return ""
    "#;
    if let Ok(output) = Command::new("osascript").args(["-e", safari_script]).output() {
        if output.status.success() {
            let text = String::from_utf8_lossy(&output.stdout);
            for line in text.lines() {
                let parts: Vec<&str> = line.split("|||").collect();
                if parts.len() == 2 {
                    let title = parts[0].trim().to_string();
                    let url = parts[1].trim().to_string();
                    if !url.is_empty() && url.starts_with("http") {
                        results.push(("Safari".to_string(), title, url));
                    }
                }
            }
        }
    }

    // 2. Chrome tabs (if Chrome is running)
    let chrome_script = r#"
        tell application "System Events"
            set isChromeRunning to (count of (every process whose name is "Google Chrome")) > 0
        end tell
        if isChromeRunning then
            try
                run script "tell application \"Google Chrome\"
                    set out to \"\"
                    repeat with w in windows
                        repeat with t in tabs of w
                            set out to out & (title of t) & \"|||\" & (URL of t) & linefeed
                        end repeat
                    end repeat
                    return out
                end tell"
            end try
        end if
        return ""
    "#;
    if let Ok(output) = Command::new("osascript").args(["-e", chrome_script]).output() {
        if output.status.success() {
            let text = String::from_utf8_lossy(&output.stdout);
            for line in text.lines() {
                let parts: Vec<&str> = line.split("|||").collect();
                if parts.len() == 2 {
                    let title = parts[0].trim().to_string();
                    let url = parts[1].trim().to_string();
                    if !url.is_empty() && url.starts_with("http") {
                        results.push(("Chrome".to_string(), title, url));
                    }
                }
            }
        }
    }

    results
}

pub fn get_battery_status() -> Option<(u32, bool)> {
    let output = Command::new("pmset")
        .args(["-g", "batt"])
        .output()
        .ok()?;
    if output.status.success() {
        let text = String::from_utf8_lossy(&output.stdout);
        let on_ac = text.contains("AC Power") || !text.contains("discharging");
        for word in text.split_whitespace() {
            if word.ends_with("%;") || word.ends_with('%') {
                let clean = word.trim_matches(['%', ';', ',']);
                if let Ok(val) = clean.parse::<u32>() {
                    return Some((val, on_ac));
                }
            }
        }
    }
    None
}

pub fn check_screen_capture_permission() -> bool {
    #[cfg(target_os = "macos")]
    unsafe {
        extern "C" {
            fn CGPreflightScreenCaptureAccess() -> bool;
        }
        return CGPreflightScreenCaptureAccess();
    }
    #[cfg(not(target_os = "macos"))]
    true
}

pub fn check_accessibility_permission() -> bool {
    #[cfg(target_os = "macos")]
    unsafe {
        extern "C" {
            fn AXIsProcessTrusted() -> bool;
        }
        return AXIsProcessTrusted();
    }
    #[cfg(not(target_os = "macos"))]
    true
}

static LAST_SCREEN_PROMPT_TS: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

pub fn request_screen_capture_permission() {
    #[cfg(target_os = "macos")]
    {
        unsafe {
            extern "C" {
                fn CGRequestScreenCaptureAccess() -> bool;
                fn CGPreflightScreenCaptureAccess() -> bool;
            }
            if CGPreflightScreenCaptureAccess() {
                return;
            }
            let now = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_secs())
                .unwrap_or(0);
            let last = LAST_SCREEN_PROMPT_TS.load(std::sync::atomic::Ordering::Relaxed);
            if now.saturating_sub(last) < 300 {
                return;
            }
            LAST_SCREEN_PROMPT_TS.store(now, std::sync::atomic::Ordering::Relaxed);
            let _ = CGRequestScreenCaptureAccess();
        }
        // Force TCC registration in macOS 15+ (Sequoia) by initiating a display capture probe
        if let Ok(monitors) = xcap::Monitor::all() {
            if let Some(first) = monitors.first() {
                let _ = first.capture_image();
            }
        }
        let _ = open_screen_recording_settings();
        let _ = Command::new("osascript")
            .args([
                "-e",
                "display notification \"Please toggle ON Zenvora in System Settings.\" with title \"Zenvora Screen Recording\"",
            ])
            .output();
    }
}

pub fn request_accessibility_permission() {
    #[cfg(target_os = "macos")]
    {
        if check_accessibility_permission() {
            return;
        }
        let _ = Command::new("osascript")
            .args(["-e", "tell application \"System Events\" to return true"])
            .output();
        let _ = open_accessibility_settings();
    }
}

pub fn request_camera_and_mic_permissions() {
    let _ = Command::new("swift")
        .args([
            "-e",
            "import AVFoundation; if AVCaptureDevice.authorizationStatus(for: .video) == .notDetermined { AVCaptureDevice.requestAccess(for: .video) { _ in } }; if AVCaptureDevice.authorizationStatus(for: .audio) == .notDetermined { AVCaptureDevice.requestAccess(for: .audio) { _ in } }"
        ])
        .output();
}

pub fn request_all_permissions_upfront() {
    println!("[MACOS] Prompting upfront for all system permissions (Screen Capture, Accessibility, Camera, Microphone)...");
    request_screen_capture_permission();
    request_accessibility_permission();
    request_camera_and_mic_permissions();
}

pub fn open_screen_recording_settings() -> Result<(), String> {
    Command::new("open")
        .arg("x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture")
        .status()
        .map(|_| ())
        .map_err(|e| e.to_string())
}

pub fn open_accessibility_settings() -> Result<(), String> {
    Command::new("open")
        .arg("x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility")
        .status()
        .map(|_| ())
        .map_err(|e| e.to_string())
}

pub fn get_battery_percent() -> Option<u32> {
    get_battery_status().map(|(pct, _)| pct)
}

pub fn get_storage_used_percent() -> Option<u32> {
    let output = Command::new("df")
        .args(["-h", "/"])
        .output()
        .ok()?;
    if output.status.success() {
        let text = String::from_utf8_lossy(&output.stdout);
        if let Some(line) = text.lines().nth(1) {
            for col in line.split_whitespace() {
                if col.ends_with('%') {
                    if let Ok(val) = col.trim_end_matches('%').parse::<u32>() {
                        return Some(val);
                    }
                }
            }
        }
    }
    None
}

#[cfg(target_os = "macos")]
pub fn inject_mouse_move(x: i32, y: i32) -> Result<(), String> {
    let source = CGEventSource::new(CGEventSourceStateID::CombinedSessionState)
        .map_err(|_| "Failed to create event source".to_string())?;
    let point = CGPoint::new(x as f64, y as f64);
    let event = CGEvent::new_mouse_event(
        source,
        core_graphics::event::CGEventType::MouseMoved,
        point,
        CGMouseButton::Left,
    )
    .map_err(|_| "Failed to create mouse move event".to_string())?;
    event.post(CGEventTapLocation::HID);
    Ok(())
}

#[cfg(target_os = "macos")]
pub fn inject_mouse_button(x: i32, y: i32, button: &str, down: bool) -> Result<(), String> {
    let source = CGEventSource::new(CGEventSourceStateID::CombinedSessionState)
        .map_err(|_| "Failed to create event source".to_string())?;
    let point = CGPoint::new(x as f64, y as f64);

    let (btn, event_type) = match (button, down) {
        ("right", true) => (CGMouseButton::Right, core_graphics::event::CGEventType::RightMouseDown),
        ("right", false) => (CGMouseButton::Right, core_graphics::event::CGEventType::RightMouseUp),
        ("middle", true) => (CGMouseButton::Center, core_graphics::event::CGEventType::OtherMouseDown),
        ("middle", false) => (CGMouseButton::Center, core_graphics::event::CGEventType::OtherMouseUp),
        (_, true) => (CGMouseButton::Left, core_graphics::event::CGEventType::LeftMouseDown),
        (_, false) => (CGMouseButton::Left, core_graphics::event::CGEventType::LeftMouseUp),
    };

    let event = CGEvent::new_mouse_event(source, event_type, point, btn)
        .map_err(|_| "Failed to create mouse click event".to_string())?;
    event.post(CGEventTapLocation::HID);
    Ok(())
}

#[cfg(target_os = "macos")]
pub fn inject_mouse_wheel(delta: i32) -> Result<(), String> {
    extern "C" {
        fn CGEventCreateScrollWheelEvent(
            source: *const std::ffi::c_void,
            units: u32,
            wheelCount: u32,
            wheel1: i32,
        ) -> *mut std::ffi::c_void;
        fn CGEventPost(tap: u32, event: *mut std::ffi::c_void);
        fn CFRelease(cf: *mut std::ffi::c_void);
    }
    unsafe {
        let ev = CGEventCreateScrollWheelEvent(std::ptr::null(), 0, 1, delta);
        if !ev.is_null() {
            CGEventPost(0, ev); // 0 = kCGHIDEventTap
            CFRelease(ev);
        }
    }
    Ok(())
}

#[cfg(target_os = "macos")]
pub fn inject_key(key: &str, down: bool) -> Result<(), String> {
    let source = CGEventSource::new(CGEventSourceStateID::CombinedSessionState)
        .map_err(|_| "Failed to create event source".to_string())?;
    let key_code: CGKeyCode = match key.to_uppercase().as_str() {
        "ENTER" | "RETURN" => 0x24,
        "SPACE" => 0x31,
        "BACKSPACE" => 0x33,
        "TAB" => 0x30,
        "ESCAPE" | "ESC" => 0x35,
        "UP" | "ARROWUP" => 0x7E,
        "DOWN" | "ARROWDOWN" => 0x7D,
        "LEFT" | "ARROWLEFT" => 0x7B,
        "RIGHT" | "ARROWRIGHT" => 0x7C,
        "A" => 0x00,
        "C" => 0x08,
        "V" => 0x09,
        _ => return send_text_to_active_window(key),
    };

    let event = CGEvent::new_keyboard_event(source, key_code, down)
        .map_err(|_| "Failed to create keyboard event".to_string())?;
    event.post(CGEventTapLocation::HID);
    Ok(())
}

pub fn check_permissions() -> (bool, bool, bool) {
    // Accessibility, Screen Recording, Full Disk Access status
    let accessibility = check_accessibility_permission();

    let screen_record = check_screen_capture_permission();
    let full_disk = dirs::home_dir()
        .map(|h| h.join("Library/Safari/History.db").exists())
        .unwrap_or(false);

    (accessibility, screen_record, full_disk)
}
