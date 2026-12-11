//! herdr-stats-fan: privileged AppleSMC fan helper (daemon, client, installer).
//!
//! Usage:
//!   herdr-stats-fan daemon [--socket <path>] [--idle-secs 30]
//!   herdr-stats-fan client [--socket <path>] status
//!   herdr-stats-fan client [--socket <path>] auto
//!   herdr-stats-fan client [--socket <path>] preset <auto|low|medium|high|max>
//!   herdr-stats-fan client [--socket <path>] set_all <rpm>
//!   herdr-stats-fan client [--socket <path>] set <id> <rpm> [<id> <rpm>...]
//!   herdr-stats-fan install     (requires root)
//!   herdr-stats-fan uninstall   (requires root)

use herdr_stats_sampler::fan_control::{
    error_json, launchd_plist, FanEngine, HELPER_BIN, IDLE_AUTO_EXIT_SECS, LABEL, LOG_PATH,
    PLIST_PATH, SOCKET_PATH,
};
use serde_json::json;
use std::io::{BufRead, BufReader, Read, Write};
use std::os::unix::io::{AsRawFd, FromRawFd, RawFd};
use std::os::unix::net::{UnixListener, UnixStream};
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

const VERSION: &str = env!("CARGO_PKG_VERSION");
const MAX_REQUEST_BYTES: usize = 4096;

static STOP: AtomicBool = AtomicBool::new(false);

extern "C" fn on_signal(_: libc::c_int) {
    STOP.store(true, Ordering::SeqCst);
}

fn install_signals() {
    // SAFETY: only writes to an atomic bool.
    unsafe {
        for sig in [libc::SIGTERM, libc::SIGINT, libc::SIGHUP] {
            libc::signal(
                sig,
                on_signal as extern "C" fn(libc::c_int) as libc::sighandler_t,
            );
        }
        libc::signal(libc::SIGPIPE, libc::SIG_IGN);
    }
}

#[cfg(target_os = "macos")]
fn activate_launchd_socket() -> Option<UnixListener> {
    use std::ffi::CString;
    extern "C" {
        fn launch_activate_socket(
            name: *const libc::c_char,
            fds: *mut *mut libc::c_int,
            cnt: *mut usize,
        ) -> libc::c_int;
    }
    let name = CString::new("Listeners").ok()?;
    let mut fds: *mut libc::c_int = std::ptr::null_mut();
    let mut cnt: usize = 0;
    // SAFETY: launch_activate_socket allocates `fds` on success and returns 0.
    let rc = unsafe { launch_activate_socket(name.as_ptr(), &mut fds, &mut cnt) };
    if rc != 0 || fds.is_null() || cnt == 0 {
        return None;
    }
    let fd = unsafe { *fds };
    // Close any extra fds if launchd passed more than one.
    for i in 1..cnt {
        unsafe { libc::close(*fds.add(i)) };
    }
    unsafe { libc::free(fds as *mut libc::c_void) };
    // SAFETY: `fd` is an open listening Unix socket owned by us.
    Some(unsafe { UnixListener::from_raw_fd(fd) })
}

#[cfg(not(target_os = "macos"))]
fn activate_launchd_socket() -> Option<UnixListener> {
    None
}

/// Only allow root (uid 0) or real interactive user accounts (uid >= 500 on macOS)
/// to send fan-control commands over the Unix socket.
#[cfg(target_os = "macos")]
fn peer_allowed(fd: RawFd) -> bool {
    let mut uid: libc::uid_t = u32::MAX;
    let mut gid: libc::gid_t = u32::MAX;
    // SAFETY: valid open Unix domain socket fd.
    if unsafe { libc::getpeereid(fd, &mut uid, &mut gid) } != 0 {
        return false;
    }
    uid == 0 || uid >= 500
}

#[cfg(not(target_os = "macos"))]
fn peer_allowed(_fd: RawFd) -> bool {
    true
}

fn send_request(socket: &str, payload: &str) -> Result<String, String> {
    let mut stream = UnixStream::connect(socket)
        .map_err(|e| format!("cannot connect to {socket}: {e}"))?;
    let _ = stream.set_read_timeout(Some(Duration::from_secs(12)));
    let _ = stream.set_write_timeout(Some(Duration::from_secs(5)));
    stream
        .write_all(payload.as_bytes())
        .and_then(|_| stream.write_all(b"\n"))
        .and_then(|_| stream.flush())
        .map_err(|e| format!("write failed: {e}"))?;
    let mut reader = BufReader::new(stream);
    let mut line = String::new();
    reader
        .read_line(&mut line)
        .map_err(|e| format!("read failed: {e}"))?;
    if line.trim().is_empty() {
        return Err("empty response from fan helper".into());
    }
    Ok(line.trim().to_string())
}

fn handle_connection<B: herdr_stats_sampler::fan_control::FanBackend>(
    mut stream: UnixStream,
    engine: &mut FanEngine<B>,
) {
    if !peer_allowed(stream.as_raw_fd()) {
        let _ = stream.write_all(error_json("unauthorized peer").as_bytes());
        let _ = stream.write_all(b"\n");
        return;
    }
    let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
    let _ = stream.set_write_timeout(Some(Duration::from_secs(2)));
    let mut limited = (&stream).take(MAX_REQUEST_BYTES as u64);
    let mut buf = String::new();
    if BufReader::new(&mut limited).read_line(&mut buf).is_err() {
        return;
    }
    let reply = engine.handle_line(&buf);
    let _ = stream.write_all(reply.as_bytes());
    let _ = stream.write_all(b"\n");
    let _ = stream.flush();
}

fn serve_loop<B: herdr_stats_sampler::fan_control::FanBackend>(
    listener: UnixListener,
    engine: &mut FanEngine<B>,
    idle_exit: Option<Duration>,
) {
    let _ = listener.set_nonblocking(true);
    let fd = listener.as_raw_fd();
    let mut last_activity = Instant::now();
    let mut last_watchdog = Instant::now();

    while !STOP.load(Ordering::SeqCst) {
        let mut pfd = libc::pollfd {
            fd,
            events: libc::POLLIN,
            revents: 0,
        };
        // SAFETY: polling our own valid listening socket fd for up to 500 ms.
        let rc = unsafe { libc::poll(&mut pfd, 1, 500) };
        if rc > 0 && (pfd.revents & libc::POLLIN) != 0 {
            loop {
                match listener.accept() {
                    Ok((stream, _)) => {
                        let _ = stream.set_nonblocking(false);
                        last_activity = Instant::now();
                        handle_connection(stream, engine);
                    }
                    Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => break,
                    Err(_) => break,
                }
            }
        }
        if engine.is_manual() && last_watchdog.elapsed() >= Duration::from_secs(2) {
            engine.watchdog_tick();
            last_watchdog = Instant::now();
        }
        if !engine.is_manual() {
            if let Some(limit) = idle_exit {
                if last_activity.elapsed() >= limit {
                    break;
                }
            }
        }
    }
    engine.restore_auto();
}

#[cfg(target_os = "macos")]
fn run_daemon(args: &[String]) -> i32 {
    let mut socket_override: Option<String> = None;
    let mut idle_secs = IDLE_AUTO_EXIT_SECS;
    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "--socket" => {
                i += 1;
                if i >= args.len() {
                    eprintln!("--socket needs a path");
                    return 2;
                }
                socket_override = Some(args[i].clone());
            }
            "--idle-secs" => {
                i += 1;
                if i >= args.len() {
                    eprintln!("--idle-secs needs a number");
                    return 2;
                }
                match args[i].parse::<u64>() {
                    Ok(v) => idle_secs = v,
                    Err(_) => {
                        eprintln!("invalid --idle-secs");
                        return 2;
                    }
                }
            }
            other => {
                eprintln!("unknown option {other:?}");
                return 2;
            }
        }
        i += 1;
    }

    install_signals();
    let backend = match herdr_stats_sampler::fan_control::MacFanBackend::open() {
        Ok(b) => b,
        Err(e) => {
            eprintln!("herdr-stats-fan: {e}");
            return 1;
        }
    };
    let mut engine = FanEngine::new(backend);

    let (listener, cleanup_path) = if let Some(path) = socket_override {
        let _ = std::fs::remove_file(&path);
        match UnixListener::bind(&path) {
            Ok(l) => {
                // Allow local user access when run manually outside launchd.
                let cpath = std::ffi::CString::new(path.as_str()).ok();
                if let Some(c) = cpath {
                    unsafe { libc::chmod(c.as_ptr(), 0o666) };
                }
                (l, Some(path))
            }
            Err(e) => {
                eprintln!("herdr-stats-fan: bind {path}: {e}");
                return 1;
            }
        }
    } else if let Some(l) = activate_launchd_socket() {
        (l, None)
    } else {
        eprintln!("herdr-stats-fan: not launched by launchd (pass --socket <path> for manual run)");
        return 1;
    };

    let idle = (idle_secs > 0).then(|| Duration::from_secs(idle_secs));
    serve_loop(listener, &mut engine, idle);
    if let Some(path) = cleanup_path {
        let _ = std::fs::remove_file(path);
    }
    0
}

#[cfg(not(target_os = "macos"))]
fn run_daemon(_args: &[String]) -> i32 {
    eprintln!("herdr-stats-fan: fan control is supported on macOS only");
    1
}

fn build_client_request(args: &[String]) -> Result<(String, String), String> {
    let mut socket = SOCKET_PATH.to_string();
    let mut rest = args;
    if rest.len() >= 2 && rest[0] == "--socket" {
        socket = rest[1].clone();
        rest = &rest[2..];
    }
    let Some(cmd) = rest.first().map(String::as_str) else {
        return Err("client requires a command (status|auto|preset|set_all|set)".into());
    };
    let payload = match cmd {
        "status" => json!({ "cmd": "status" }),
        "auto" => json!({ "cmd": "auto" }),
        "preset" => {
            let name = rest.get(1).ok_or("preset requires a name (auto|low|medium|high|max)")?;
            json!({ "cmd": "preset", "name": name })
        }
        "set_all" => {
            let rpm: f64 = rest
                .get(1)
                .ok_or("set_all requires rpm")?
                .parse()
                .map_err(|_| "rpm must be a number")?;
            json!({ "cmd": "set_all", "rpm": rpm })
        }
        "set" => {
            let pairs = &rest[1..];
            if pairs.is_empty() || pairs.len() % 2 != 0 {
                return Err("set requires <id> <rpm> pairs".into());
            }
            let mut targets = Vec::with_capacity(pairs.len() / 2);
            for chunk in pairs.chunks(2) {
                let id: u32 = chunk[0].parse().map_err(|_| "fan id must be an integer")?;
                let rpm: f64 = chunk[1].parse().map_err(|_| "rpm must be a number")?;
                targets.push(json!({ "id": id, "rpm": rpm }));
            }
            json!({ "cmd": "set", "targets": targets })
        }
        other => return Err(format!("unknown client command {other:?}")),
    };
    Ok((socket, payload.to_string()))
}

fn run_client(args: &[String]) -> i32 {
    let (socket, payload) = match build_client_request(args) {
        Ok(x) => x,
        Err(e) => {
            println!("{}", error_json(&e));
            return 2;
        }
    };
    match send_request(&socket, &payload) {
        Ok(reply) => {
            println!("{reply}");
            // Reflect ok=false in exit code so callers can inspect either stdout or code.
            let ok = serde_json::from_str::<serde_json::Value>(&reply)
                .ok()
                .and_then(|v| v.get("ok").and_then(|b| b.as_bool()))
                .unwrap_or(false);
            if ok { 0 } else { 1 }
        }
        Err(e) => {
            println!("{}", error_json(&e));
            1
        }
    }
}

#[cfg(target_os = "macos")]
fn set_root_perms(path: &str, mode: libc::mode_t) -> Result<(), String> {
    let c = std::ffi::CString::new(path).map_err(|e| e.to_string())?;
    // SAFETY: valid C string path.
    if unsafe { libc::chown(c.as_ptr(), 0, 0) } != 0 {
        return Err(format!("chown {path}: {}", std::io::Error::last_os_error()));
    }
    if unsafe { libc::chmod(c.as_ptr(), mode) } != 0 {
        return Err(format!("chmod {path}: {}", std::io::Error::last_os_error()));
    }
    Ok(())
}

#[cfg(target_os = "macos")]
fn run_install() -> i32 {
    if unsafe { libc::geteuid() } != 0 {
        eprintln!("herdr-stats-fan install must be run as root (sudo)");
        return 1;
    }
    let exe = match std::env::current_exe() {
        Ok(p) => p,
        Err(e) => {
            eprintln!("cannot locate current executable: {e}");
            return 1;
        }
    };
    if let Err(e) = std::fs::create_dir_all("/Library/PrivilegedHelperTools") {
        eprintln!("cannot create /Library/PrivilegedHelperTools: {e}");
        return 1;
    }
    // Atomic copy + chmod/chown before rename so the helper binary is never partially written.
    let tmp_bin = format!("{HELPER_BIN}.new");
    if exe != Path::new(HELPER_BIN) {
        if let Err(e) = std::fs::copy(&exe, &tmp_bin) {
            eprintln!("cannot copy helper to {tmp_bin}: {e}");
            return 1;
        }
        if let Err(e) = set_root_perms(&tmp_bin, 0o755) {
            let _ = std::fs::remove_file(&tmp_bin);
            eprintln!("{e}");
            return 1;
        }
        if let Err(e) = std::fs::rename(&tmp_bin, HELPER_BIN) {
            let _ = std::fs::remove_file(&tmp_bin);
            eprintln!("cannot install {HELPER_BIN}: {e}");
            return 1;
        }
    } else if let Err(e) = set_root_perms(HELPER_BIN, 0o755) {
        eprintln!("{e}");
        return 1;
    }

    let tmp_plist = format!("{PLIST_PATH}.new");
    if let Err(e) = std::fs::write(&tmp_plist, launchd_plist()) {
        eprintln!("cannot write {tmp_plist}: {e}");
        return 1;
    }
    if let Err(e) = set_root_perms(&tmp_plist, 0o644) {
        let _ = std::fs::remove_file(&tmp_plist);
        eprintln!("{e}");
        return 1;
    }
    if let Err(e) = std::fs::rename(&tmp_plist, PLIST_PATH) {
        let _ = std::fs::remove_file(&tmp_plist);
        eprintln!("cannot install {PLIST_PATH}: {e}");
        return 1;
    }

    // Reload the LaunchDaemon cleanly.
    let _ = std::process::Command::new("/bin/launchctl")
        .args(["bootout", &format!("system/{LABEL}")])
        .status();
    let _ = std::fs::remove_file(SOCKET_PATH);
    let boot = std::process::Command::new("/bin/launchctl")
        .args(["bootstrap", "system", PLIST_PATH])
        .output();
    match boot {
        Ok(out) if out.status.success() => {}
        Ok(out) => {
            eprintln!(
                "launchctl bootstrap failed: {}",
                String::from_utf8_lossy(&out.stderr).trim()
            );
            return 1;
        }
        Err(e) => {
            eprintln!("failed to run launchctl: {e}");
            return 1;
        }
    }

    // Wait briefly for launchd to create the socket and verify end-to-end.
    for _ in 0..20 {
        if Path::new(SOCKET_PATH).exists() {
            if let Ok(reply) = send_request(SOCKET_PATH, r#"{"cmd":"status"}"#) {
                println!("{reply}");
                return 0;
            }
        }
        std::thread::sleep(Duration::from_millis(50));
    }
    eprintln!("installed LaunchDaemon, but {SOCKET_PATH} did not respond in time");
    1
}

#[cfg(target_os = "macos")]
fn run_uninstall() -> i32 {
    if unsafe { libc::geteuid() } != 0 {
        eprintln!("herdr-stats-fan uninstall must be run as root (sudo)");
        return 1;
    }
    // Best-effort restore fans to Auto before unloading.
    let _ = send_request(SOCKET_PATH, r#"{"cmd":"auto"}"#);
    let _ = std::process::Command::new("/bin/launchctl")
        .args(["bootout", &format!("system/{LABEL}")])
        .status();
    let _ = std::fs::remove_file(PLIST_PATH);
    let _ = std::fs::remove_file(HELPER_BIN);
    let _ = std::fs::remove_file(SOCKET_PATH);
    let _ = std::fs::remove_file(LOG_PATH);
    println!("{}", json!({ "ok": true, "uninstalled": true }));
    0
}

#[cfg(not(target_os = "macos"))]
fn run_install() -> i32 {
    eprintln!("herdr-stats-fan install is supported on macOS only");
    1
}

#[cfg(not(target_os = "macos"))]
fn run_uninstall() -> i32 {
    eprintln!("herdr-stats-fan uninstall is supported on macOS only");
    1
}

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let code = match args.first().map(String::as_str) {
        Some("daemon") => run_daemon(&args[1..]),
        Some("client") => run_client(&args[1..]),
        Some("install") => run_install(),
        Some("uninstall") => run_uninstall(),
        Some("--version") | Some("-V") => {
            println!("herdr-stats-fan {VERSION}");
            0
        }
        Some("--help") | Some("-h") | None => {
            println!(
                "herdr-stats-fan {VERSION}\n\
                 Usage:\n\
                 \therdr-stats-fan daemon [--socket <path>] [--idle-secs 30]\n\
                 \therdr-stats-fan client [--socket <path>] <status|auto|preset <name>|set_all <rpm>|set <id> <rpm>...>\n\
                 \therdr-stats-fan install\n\
                 \therdr-stats-fan uninstall"
            );
            if args.is_empty() { 2 } else { 0 }
        }
        Some(other) => {
            eprintln!("herdr-stats-fan: unknown subcommand {other:?}");
            2
        }
    };
    std::process::exit(code);
}

#[cfg(test)]
mod tests {
    use super::*;
    use herdr_stats_sampler::fan_control::FanBackend;
    use herdr_stats_sampler::metrics::fan::{Fan, FanMode};

    struct TestBackend(Vec<Fan>);
    impl FanBackend for TestBackend {
        fn fans(&mut self) -> Vec<Fan> {
            self.0.clone()
        }
        fn set_targets(&mut self, targets: &[(u32, f32)]) -> Result<(), String> {
            for &(id, rpm) in targets {
                if let Some(f) = self.0.iter_mut().find(|f| f.id == id) {
                    f.mode = FanMode::Manual;
                    f.target = Some(rpm);
                    f.rpm = rpm;
                    f.fraction = rpm / f.max;
                }
            }
            Ok(())
        }
        fn set_auto(&mut self) -> Result<(), String> {
            for f in &mut self.0 {
                f.mode = FanMode::Auto;
            }
            Ok(())
        }
        fn headline_temp(&mut self) -> Option<f32> {
            Some(50.0)
        }
    }

    #[test]
    fn client_argument_builder_formats_every_command() {
        let (_, p) = build_client_request(&["status".into()]).unwrap();
        assert_eq!(p, r#"{"cmd":"status"}"#);

        let (sock, p) = build_client_request(&[
            "--socket".into(),
            "/tmp/x.sock".into(),
            "set".into(),
            "0".into(),
            "4000".into(),
            "1".into(),
            "4500".into(),
        ])
        .unwrap();
        assert_eq!(sock, "/tmp/x.sock");
        let v: serde_json::Value = serde_json::from_str(&p).unwrap();
        assert_eq!(v["cmd"], "set");
        assert_eq!(v["targets"][0]["id"], 0);
        assert_eq!(v["targets"][1]["rpm"], 4500.0);

        assert!(build_client_request(&["set".into(), "0".into()]).is_err());
    }

    #[test]
    fn unix_socket_round_trip_between_client_and_daemon() {
        let mut engine = FanEngine::new(TestBackend(vec![Fan {
            id: 0,
            rpm: 2400.0,
            min: 2300.0,
            max: 7800.0,
            target: Some(2400.0),
            fraction: 2400.0 / 7800.0,
            mode: FanMode::Auto,
        }]));

        let round_trip = |engine: &mut FanEngine<TestBackend>, req: &str| -> serde_json::Value {
            let (mut client, server) = UnixStream::pair().unwrap();
            client.write_all(req.as_bytes()).unwrap();
            client.write_all(b"\n").unwrap();
            client.flush().unwrap();
            handle_connection(server, engine);
            let mut line = String::new();
            BufReader::new(client).read_line(&mut line).unwrap();
            serde_json::from_str(&line).unwrap()
        };

        let r1 = round_trip(&mut engine, r#"{"cmd":"status"}"#);
        assert_eq!(r1["ok"], true);
        assert_eq!(r1["mode"], "auto");

        let r2 = round_trip(&mut engine, r#"{"cmd":"preset","name":"max"}"#);
        assert_eq!(r2["ok"], true);
        assert_eq!(r2["mode"], "manual");
        assert_eq!(r2["fans"][0]["rpm"], 7800.0);

        let r3 = round_trip(&mut engine, r#"{"cmd":"auto"}"#);
        assert_eq!(r3["ok"], true);
        assert_eq!(r3["mode"], "auto");
    }
}
