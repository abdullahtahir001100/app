//! Persistent interactive PTY/SSH-style shell sessions keyed by `shellId`.
//! Streams real-time stdout/stderr chunks over WebSocket (`shell_output_chunk`)
//! and accepts interactive stdin (`PTY_INPUT`), resize (`PTY_RESIZE`), and close (`PTY_CLOSE`).

use std::collections::HashMap;
use std::io::{Read, Write};
use std::sync::{Mutex, OnceLock};
use std::thread;

use serde_json::{json, Value};
use tokio::sync::mpsc;
use tokio_tungstenite::tungstenite::Message;

pub fn is_pty_action(action: &str) -> bool {
    matches!(action, "PTY_START" | "PTY_INPUT" | "PTY_RESIZE" | "PTY_CLOSE")
}

struct PtySession {
    #[cfg(unix)]
    master_fd: libc::c_int,
    #[cfg(unix)]
    child_pid: libc::pid_t,
    #[cfg(windows)]
    stdin: std::process::ChildStdin,
    #[cfg(windows)]
    child: std::process::Child,
}

impl Drop for PtySession {
    fn drop(&mut self) {
        #[cfg(unix)]
        unsafe {
            if self.child_pid > 0 {
                libc::kill(self.child_pid, libc::SIGHUP);
                libc::kill(self.child_pid, libc::SIGTERM);
                let mut status: libc::c_int = 0;
                libc::waitpid(self.child_pid, &mut status, libc::WNOHANG);
            }
            if self.master_fd >= 0 {
                libc::close(self.master_fd);
            }
        }
        #[cfg(windows)]
        {
            let _ = self.child.kill();
        }
    }
}

static PTY_SESSIONS: OnceLock<Mutex<HashMap<String, PtySession>>> = OnceLock::new();

fn sessions() -> &'static Mutex<HashMap<String, PtySession>> {
    PTY_SESSIONS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn send_pty_packet(write_tx: &mpsc::UnboundedSender<Message>, payload: Value) {
    let _ = write_tx.send(Message::Text(payload.to_string()));
}

#[cfg(unix)]
fn start_unix_pty(
    shell_id: &str,
    cols: u16,
    rows: u16,
    shell_pref: &str,
    write_tx: mpsc::UnboundedSender<Message>,
) -> Result<(), String> {
    use std::ffi::CString;
    use std::os::unix::io::FromRawFd;

    let mut master: libc::c_int = -1;
    let mut slave: libc::c_int = -1;
    let mut winp = libc::winsize {
        ws_row: rows.max(10),
        ws_col: cols.max(20),
        ws_xpixel: 0,
        ws_ypixel: 0,
    };

    let rc = unsafe {
        libc::openpty(
            &mut master,
            &mut slave,
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            &mut winp,
        )
    };
    if rc != 0 || master < 0 || slave < 0 {
        return Err("Failed to allocate PTY (openpty)".to_string());
    }

    let shell_bin = if shell_pref.eq_ignore_ascii_case("bash") {
        "/bin/bash"
    } else if std::path::Path::new("/bin/zsh").exists() {
        "/bin/zsh"
    } else {
        "/bin/bash"
    };

    let pid = unsafe { libc::fork() };
    if pid < 0 {
        unsafe {
            libc::close(master);
            libc::close(slave);
        }
        return Err("Failed to fork PTY child".to_string());
    }

    if pid == 0 {
        unsafe {
            libc::close(master);
            libc::setsid();
            libc::ioctl(slave, libc::TIOCSCTTY as _, 0);
            libc::dup2(slave, libc::STDIN_FILENO);
            libc::dup2(slave, libc::STDOUT_FILENO);
            libc::dup2(slave, libc::STDERR_FILENO);
            if slave > 2 {
                libc::close(slave);
            }

            if let Some(home) = dirs::home_dir() {
                let _ = std::env::set_current_dir(home);
            }
            std::env::set_var("TERM", "xterm-256color");
            std::env::set_var("COLORTERM", "truecolor");

            let c_bin = CString::new(shell_bin).unwrap_or_else(|_| CString::new("/bin/sh").unwrap());
            let c_arg = CString::new("-i").unwrap();
            let argv = [c_bin.as_ptr(), c_arg.as_ptr(), std::ptr::null()];
            libc::execv(c_bin.as_ptr(), argv.as_ptr());
            libc::_exit(127);
        }
    }

    unsafe {
        libc::close(slave);
    }

    // Duplicate fd for the reader thread so PtySession owns master_fd for writes/resize/drop.
    let read_fd = unsafe { libc::dup(master) };
    if read_fd < 0 {
        unsafe {
            libc::kill(pid, libc::SIGKILL);
            libc::close(master);
        }
        return Err("Failed to duplicate PTY reader fd".to_string());
    }

    {
        let mut guard = sessions().lock().unwrap_or_else(|e| e.into_inner());
        guard.insert(
            shell_id.to_string(),
            PtySession {
                master_fd: master,
                child_pid: pid,
            },
        );
    }

    let sid = shell_id.to_string();
    let username = whoami::username();
    let home = dirs::home_dir()
        .map(|p| p.to_string_lossy().to_string())
        .unwrap_or_else(|| "/".to_string());

    send_pty_packet(
        &write_tx,
        json!({
            "type": "shell_output",
            "status": "success",
            "message": format!("Interactive PTY connected ({})", shell_bin),
            "shell": {
                "shellId": sid,
                "pty": true,
                "running": true,
                "engine": if shell_bin.contains("zsh") { "zsh" } else { "bash" },
                "username": username,
                "cwd": home,
                "os": std::env::consts::OS,
            }
        }),
    );

    thread::spawn(move || {
        let mut reader = unsafe { std::fs::File::from_raw_fd(read_fd) };
        let mut buf = [0u8; 4096];
        loop {
            match reader.read(&mut buf) {
                Ok(0) => break,
                Ok(n) => {
                    let chunk = String::from_utf8_lossy(&buf[..n]).to_string();
                    send_pty_packet(
                        &write_tx,
                        json!({
                            "type": "shell_output_chunk",
                            "shell": {
                                "shellId": sid,
                                "pty": true,
                                "chunk": chunk,
                                "running": true,
                            }
                        }),
                    );
                }
                Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
                Err(_) => break,
            }
        }
        send_pty_packet(
            &write_tx,
            json!({
                "type": "shell_output",
                "status": "closed",
                "message": "PTY session closed",
                "shell": {
                    "shellId": sid,
                    "pty": true,
                    "running": false,
                }
            }),
        );
    });

    Ok(())
}

#[cfg(windows)]
fn start_windows_pty(
    shell_id: &str,
    shell_pref: &str,
    write_tx: mpsc::UnboundedSender<Message>,
) -> Result<(), String> {
    use std::os::windows::process::CommandExt;
    use std::process::{Command, Stdio};
    const CREATE_NO_WINDOW: u32 = 0x08000000;

    let is_ps = shell_pref.eq_ignore_ascii_case("powershell") || shell_pref.eq_ignore_ascii_case("pwsh");
    let mut cmd = if is_ps {
        let mut c = Command::new("powershell.exe");
        c.args(["-NoLogo", "-NoExit", "-Command", "-"]);
        c
    } else {
        let mut c = Command::new("cmd.exe");
        c.args(["/Q"]);
        c
    };
    cmd.creation_flags(CREATE_NO_WINDOW)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    let mut child = cmd.spawn().map_err(|e| format!("Failed to spawn shell: {e}"))?;
    let stdin = child.stdin.take().ok_or("No stdin handle")?;
    let stdout = child.stdout.take();
    let stderr = child.stderr.take();

    {
        let mut guard = sessions().lock().unwrap_or_else(|e| e.into_inner());
        guard.insert(shell_id.to_string(), PtySession { stdin, child });
    }

    let sid = shell_id.to_string();
    let username = whoami::username();
    let cwd = std::env::current_dir()
        .map(|p| p.to_string_lossy().to_string())
        .unwrap_or_else(|_| "C:\\".to_string());

    send_pty_packet(
        &write_tx,
        json!({
            "type": "shell_output",
            "status": "success",
            "message": "Interactive shell connected",
            "shell": {
                "shellId": sid,
                "pty": true,
                "running": true,
                "engine": if is_ps { "powershell" } else { "cmd" },
                "username": username,
                "cwd": cwd,
                "os": "windows",
            }
        }),
    );

    if let Some(mut out) = stdout {
        let tx = write_tx.clone();
        let s = sid.clone();
        thread::spawn(move || {
            let mut buf = [0u8; 4096];
            while let Ok(n) = out.read(&mut buf) {
                if n == 0 {
                    break;
                }
                send_pty_packet(
                    &tx,
                    json!({
                        "type": "shell_output_chunk",
                        "shell": { "shellId": s, "pty": true, "chunk": String::from_utf8_lossy(&buf[..n]).to_string(), "running": true }
                    }),
                );
            }
        });
    }
    if let Some(mut err) = stderr {
        let tx = write_tx.clone();
        let s = sid;
        thread::spawn(move || {
            let mut buf = [0u8; 4096];
            while let Ok(n) = err.read(&mut buf) {
                if n == 0 {
                    break;
                }
                send_pty_packet(
                    &tx,
                    json!({
                        "type": "shell_output_chunk",
                        "shell": { "shellId": s, "pty": true, "chunk": String::from_utf8_lossy(&buf[..n]).to_string(), "running": true }
                    }),
                );
            }
        });
    }

    Ok(())
}

pub fn handle_pty_action(
    action: &str,
    payload: &Value,
    write_tx: &mpsc::UnboundedSender<Message>,
) {
    let shell_id = payload
        .get("shellId")
        .and_then(|v| v.as_str())
        .unwrap_or("default")
        .trim()
        .to_string();

    match action {
        "PTY_START" => {
            let already = {
                let guard = sessions().lock().unwrap_or_else(|e| e.into_inner());
                guard.contains_key(&shell_id)
            };
            if already {
                send_pty_packet(
                    write_tx,
                    json!({
                        "type": "shell_output",
                        "status": "success",
                        "message": "Interactive PTY reattached",
                        "shell": {
                            "shellId": shell_id,
                            "pty": true,
                            "running": true,
                            "username": whoami::username(),
                            "os": std::env::consts::OS,
                        }
                    }),
                );
                return;
            }
            let cols = payload.get("cols").and_then(|v| v.as_u64()).unwrap_or(100) as u16;
            let rows = payload.get("rows").and_then(|v| v.as_u64()).unwrap_or(30) as u16;
            let shell_pref = payload.get("shell").and_then(|v| v.as_str()).unwrap_or("");

            #[cfg(unix)]
            let res = start_unix_pty(&shell_id, cols, rows, shell_pref, write_tx.clone());
            #[cfg(windows)]
            let res = start_windows_pty(&shell_id, shell_pref, write_tx.clone());

            if let Err(err) = res {
                send_pty_packet(
                    write_tx,
                    json!({
                        "type": "sys_error",
                        "action": "PTY_START",
                        "message": err,
                    }),
                );
            }
        }
        "PTY_INPUT" => {
            let data = payload.get("data").and_then(|v| v.as_str()).unwrap_or("");
            if data.is_empty() {
                return;
            }
            let mut guard = sessions().lock().unwrap_or_else(|e| e.into_inner());
            if let Some(sess) = guard.get_mut(&shell_id) {
                #[cfg(unix)]
                unsafe {
                    let bytes = data.as_bytes();
                    let _ = libc::write(sess.master_fd, bytes.as_ptr() as *const _, bytes.len());
                }
                #[cfg(windows)]
                {
                    let _ = sess.stdin.write_all(data.as_bytes());
                    let _ = sess.stdin.flush();
                }
            }
        }
        "PTY_RESIZE" => {
            #[cfg(unix)]
            {
                let cols = payload.get("cols").and_then(|v| v.as_u64()).unwrap_or(100) as u16;
                let rows = payload.get("rows").and_then(|v| v.as_u64()).unwrap_or(30) as u16;
                let guard = sessions().lock().unwrap_or_else(|e| e.into_inner());
                if let Some(sess) = guard.get(&shell_id) {
                    let winp = libc::winsize {
                        ws_row: rows.max(5),
                        ws_col: cols.max(10),
                        ws_xpixel: 0,
                        ws_ypixel: 0,
                    };
                    unsafe {
                        libc::ioctl(sess.master_fd, libc::TIOCSWINSZ as _, &winp);
                    }
                }
            }
        }
        "PTY_CLOSE" => {
            let mut guard = sessions().lock().unwrap_or_else(|e| e.into_inner());
            guard.remove(&shell_id);
        }
        _ => {}
    }
}
