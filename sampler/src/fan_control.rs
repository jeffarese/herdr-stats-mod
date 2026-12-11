//! Safe AppleSMC fan control engine, JSON protocol, and thermal fail-safe.
//!
//! Designed to run inside the root-owned `herdr-stats-fan` LaunchDaemon,
//! activated on demand by `launchd` via `/var/run/herdr-stats-fan.sock`.
//!
//! Safety guarantees:
//! - Every manual target is clamped to the fan's hardware `[F<i>Mn, F<i>Mx]`.
//! - While manual mode is active, temperatures are sampled every 2 seconds.
//!   If the hottest compute sensor (`CPU`/`GPU`/`SoC`) stays at or above 98°C
//!   for 6 seconds while any fan is pinned below 85% of max, control is
//!   automatically returned to macOS Auto (`F<i>md = 0`, `Ftst = 0`).
//! - On SIGTERM/SIGINT/shutdown (or daemon exit), fans are restored to Auto.
//! - When fans are in Auto and idle for 30 s, the daemon exits cleanly so
//!   `launchd` keeps it at 0% CPU until the next request.

use crate::metrics::fan::{Fan, FanMode};
use serde_json::{json, Value};
use std::collections::HashMap;

pub const SOCKET_PATH: &str = "/var/run/herdr-stats-fan.sock";
pub const HELPER_BIN: &str = "/Library/PrivilegedHelperTools/herdr-stats-fan";
pub const PLIST_PATH: &str = "/Library/LaunchDaemons/dev.herdr.stats.fan.plist";
pub const LABEL: &str = "dev.herdr.stats.fan";
pub const LOG_PATH: &str = "/var/log/herdr-stats-fan.log";

pub const SAFETY_TEMP_C: f32 = 98.0;
pub const SAFETY_MIN_FRACTION: f32 = 0.85;
pub const SAFETY_CONSECUTIVE_TICKS: u32 = 3;
pub const IDLE_AUTO_EXIT_SECS: u64 = 30;

/// Target RPM for a named preset within a fan's `[min, max]` span.
pub fn preset_rpm(min: f32, max: f32, preset: &str) -> Option<f32> {
    let span = (max - min).max(0.0);
    let rpm = match preset {
        "low" => min,
        "medium" => (min + span * 0.45).round(),
        "high" => (min + span * 0.75).round(),
        "max" => max,
        _ => return None,
    };
    Some(rpm.clamp(min, max))
}

/// Abstract hardware interface so the protocol, clamping, thermal guard, and
/// sleep/wake drift recovery can be unit-tested without touching real SMC keys.
pub trait FanBackend {
    fn fans(&mut self) -> Vec<Fan>;
    fn set_targets(&mut self, targets: &[(u32, f32)]) -> Result<(), String>;
    fn set_auto(&mut self) -> Result<(), String>;
    fn headline_temp(&mut self) -> Option<f32>;
    fn ftst_unlocked(&self) -> bool {
        false
    }
}

/// Stateful fan-control engine serving JSON commands and running the safety watchdog.
pub struct FanEngine<B: FanBackend> {
    backend: B,
    /// Active manual RPM targets by fan id. Empty when in Auto mode.
    manual_targets: HashMap<u32, f32>,
    /// Consecutive watchdog ticks where compute temp >= SAFETY_TEMP_C while throttled.
    hot_ticks: u32,
    /// Explanation if the thermal watchdog tripped and forced fans back to Auto.
    safety_tripped: Option<String>,
}

impl<B: FanBackend> FanEngine<B> {
    pub fn new(backend: B) -> Self {
        Self {
            backend,
            manual_targets: HashMap::new(),
            hot_ticks: 0,
            safety_tripped: None,
        }
    }

    pub fn is_manual(&self) -> bool {
        !self.manual_targets.is_empty()
    }

    /// Restores Auto mode on shutdown / signal.
    pub fn restore_auto(&mut self) {
        if self.is_manual() || self.backend.ftst_unlocked() {
            let _ = self.backend.set_auto();
            self.manual_targets.clear();
            self.hot_ticks = 0;
        }
    }

    /// Handles one newline-delimited JSON command and returns one JSON response line.
    pub fn handle_line(&mut self, line: &str) -> String {
        let req: Value = match serde_json::from_str(line.trim()) {
            Ok(v) => v,
            Err(e) => return error_json(&format!("invalid json: {e}")),
        };
        let cmd = req.get("cmd").and_then(Value::as_str).unwrap_or("");
        match cmd {
            "status" => self.status_json(None),
            "auto" => {
                match self.backend.set_auto() {
                    Ok(()) => {
                        self.manual_targets.clear();
                        self.hot_ticks = 0;
                        self.safety_tripped = None;
                        self.status_json(None)
                    }
                    Err(e) => error_json(&e),
                }
            }
            "set_all" => {
                let Some(rpm) = req.get("rpm").and_then(Value::as_f64).map(|v| v as f32) else {
                    return error_json("set_all requires numeric rpm");
                };
                let fans = self.backend.fans();
                if fans.is_empty() {
                    return error_json("no fans detected");
                }
                let pairs: Vec<(u32, f32)> = fans
                    .iter()
                    .map(|f| (f.id, rpm.clamp(f.min, f.max).round()))
                    .collect();
                self.apply_targets(&pairs)
            }
            "set" => {
                let fans = self.backend.fans();
                if fans.is_empty() {
                    return error_json("no fans detected");
                }
                let mut pairs = Vec::new();
                if let Some(arr) = req.get("targets").and_then(Value::as_array) {
                    for item in arr {
                        let Some(id) = item.get("id").and_then(Value::as_u64).map(|v| v as u32) else {
                            return error_json("each target requires integer id");
                        };
                        let Some(rpm) = item.get("rpm").and_then(Value::as_f64).map(|v| v as f32) else {
                            return error_json("each target requires numeric rpm");
                        };
                        let Some(fan) = fans.iter().find(|f| f.id == id) else {
                            return error_json(&format!("unknown fan id {id}"));
                        };
                        pairs.push((id, rpm.clamp(fan.min, fan.max).round()));
                    }
                } else if let (Some(id), Some(rpm)) = (
                    req.get("id").and_then(Value::as_u64).map(|v| v as u32),
                    req.get("rpm").and_then(Value::as_f64).map(|v| v as f32),
                ) {
                    let Some(fan) = fans.iter().find(|f| f.id == id) else {
                        return error_json(&format!("unknown fan id {id}"));
                    };
                    pairs.push((id, rpm.clamp(fan.min, fan.max).round()));
                } else {
                    return error_json("set requires targets[] or id + rpm");
                }
                if pairs.is_empty() {
                    return error_json("no fan targets provided");
                }
                self.apply_targets(&pairs)
            }
            "preset" => {
                let name = req.get("name").and_then(Value::as_str).unwrap_or("");
                if name == "auto" {
                    return match self.backend.set_auto() {
                        Ok(()) => {
                            self.manual_targets.clear();
                            self.hot_ticks = 0;
                            self.safety_tripped = None;
                            self.status_json(None)
                        }
                        Err(e) => error_json(&e),
                    };
                }
                let fans = self.backend.fans();
                if fans.is_empty() {
                    return error_json("no fans detected");
                }
                let mut pairs = Vec::with_capacity(fans.len());
                for fan in &fans {
                    let Some(rpm) = preset_rpm(fan.min, fan.max, name) else {
                        return error_json(&format!("unknown preset {name:?}"));
                    };
                    pairs.push((fan.id, rpm));
                }
                self.apply_targets(&pairs)
            }
            other => error_json(&format!("unknown cmd {other:?}")),
        }
    }

    fn apply_targets(&mut self, pairs: &[(u32, f32)]) -> String {
        if !pairs.iter().all(|(_, r)| r.is_finite()) {
            return error_json("non-finite rpm");
        }
        // Merge with any already-set per-fan targets so adjusting Fan 0 keeps Fan 1's manual speed.
        let mut next = self.manual_targets.clone();
        for &(id, rpm) in pairs {
            next.insert(id, rpm);
        }
        let mut ordered: Vec<(u32, f32)> = next.iter().map(|(&id, &rpm)| (id, rpm)).collect();
        ordered.sort_by_key(|(id, _)| *id);
        match self.backend.set_targets(&ordered) {
            Ok(()) => {
                self.manual_targets = next;
                self.hot_ticks = 0;
                self.safety_tripped = None;
                self.status_json(None)
            }
            Err(e) => error_json(&e),
        }
    }

    /// Periodic watchdog tick (every ~2 s while manual mode is active).
    ///
    /// 1. Checks compute temperature; if sustained >= 98°C while any fan is capped
    ///    below 85% of max, returns control to macOS Auto.
    /// 2. Checks whether `thermalmonitord` or a sleep/wake cycle silently reset the
    ///    SMC back out of Manual mode, and re-applies our targets if safe.
    pub fn watchdog_tick(&mut self) {
        if self.manual_targets.is_empty() {
            self.hot_ticks = 0;
            return;
        }
        let fans = self.backend.fans();
        let temp = self.backend.headline_temp();

        let throttled_low = fans.iter().any(|f| {
            self.manual_targets
                .get(&f.id)
                .is_some_and(|&rpm| f.max > 0.0 && (rpm / f.max) < SAFETY_MIN_FRACTION)
        });

        if let Some(t) = temp {
            if t >= SAFETY_TEMP_C && throttled_low {
                self.hot_ticks += 1;
                if self.hot_ticks >= SAFETY_CONSECUTIVE_TICKS {
                    let _ = self.backend.set_auto();
                    self.manual_targets.clear();
                    self.hot_ticks = 0;
                    self.safety_tripped = Some(format!(
                        "Returned to Auto: temperature reached {:.0}°C",
                        t.round()
                    ));
                    return;
                }
            } else {
                self.hot_ticks = 0;
            }
        }

        // Re-assert if firmware/sleep-wake reclaimed manual mode.
        let drifted = self.manual_targets.iter().any(|(&id, &target)| {
            fans.iter().find(|f| f.id == id).is_some_and(|f| {
                !f.mode.is_manual()
                    || f.target.is_some_and(|t| (t - target).abs() > 75.0)
            })
        });
        if drifted {
            let mut ordered: Vec<(u32, f32)> =
                self.manual_targets.iter().map(|(&id, &rpm)| (id, rpm)).collect();
            ordered.sort_by_key(|(id, _)| *id);
            let _ = self.backend.set_targets(&ordered);
        }
    }

    fn status_json(&mut self, note: Option<&str>) -> String {
        let fans = self.backend.fans();
        let any_manual = self.is_manual() || fans.iter().any(|f| f.mode.is_manual());
        let fans_json: Vec<Value> = fans
            .iter()
            .map(|f| {
                let target = self
                    .manual_targets
                    .get(&f.id)
                    .copied()
                    .or(f.target)
                    .map(|v| v.round());
                let mode = if self.manual_targets.contains_key(&f.id) {
                    FanMode::Manual.as_str()
                } else {
                    f.mode.as_str()
                };
                json!({
                    "id": f.id,
                    "rpm": f.rpm.round(),
                    "min": f.min.round(),
                    "max": f.max.round(),
                    "target": target,
                    "fraction": ((f.fraction as f64) * 1000.0).round() / 1000.0,
                    "mode": mode,
                })
            })
            .collect();
        json!({
            "ok": true,
            "mode": if any_manual { "manual" } else { "auto" },
            "fans": fans_json,
            "safety_tripped": self.safety_tripped,
            "ftst_unlocked": self.backend.ftst_unlocked(),
            "note": note,
        })
        .to_string()
    }
}

pub fn error_json(message: &str) -> String {
    json!({ "ok": false, "error": message }).to_string()
}

/// Real AppleSMC + TempCollector backend on macOS.
#[cfg(target_os = "macos")]
pub struct MacFanBackend {
    smc: crate::metrics::smc::Smc,
    specs: Vec<crate::metrics::fan::FanSpec>,
    temp: Option<crate::metrics::temp::TempCollector>,
    ftst_unlocked: bool,
}

#[cfg(target_os = "macos")]
impl MacFanBackend {
    pub fn open() -> Result<Self, String> {
        let smc = crate::metrics::smc::Smc::open()
            .ok_or_else(|| "could not open AppleSMC".to_string())?;
        let specs = crate::metrics::fan::discover_fans(&smc);
        let temp = crate::metrics::temp::TempCollector::new();
        Ok(Self {
            smc,
            specs,
            temp,
            ftst_unlocked: false,
        })
    }

    fn unlock_ftst(&mut self) -> Result<(), String> {
        self.smc
            .write_bytes("Ftst", &[1])
            .map_err(|e| format!("failed to write Ftst=1: {e}"))?;
        self.ftst_unlocked = true;
        Ok(())
    }

    fn set_mode_manual(&mut self, spec: &crate::metrics::fan::FanSpec) -> Result<(), String> {
        use crate::metrics::fan::ModeKey;
        use crate::metrics::smc::SmcError;
        use std::time::{Duration, Instant};

        match &spec.mode_key {
            ModeKey::PerFan(key) => {
                match self.smc.write(key, 1.0) {
                    Ok(()) => return Ok(()),
                    Err(SmcError::IoKit(code)) if code == (0xe000_02c1u32 as i32) => {
                        return Err(SmcError::IoKit(code).to_string());
                    }
                    Err(_) => {}
                }
                // M3/M4/M5: thermalmonitord holds the fan controller until Ftst=1 yields it.
                if !self.ftst_unlocked {
                    self.unlock_ftst()?;
                }
                let deadline = Instant::now() + Duration::from_secs(6);
                let mut last_err = String::new();
                while Instant::now() < deadline {
                    std::thread::sleep(Duration::from_millis(150));
                    match self.smc.write(key, 1.0) {
                        Ok(()) => return Ok(()),
                        Err(e) => last_err = e.to_string(),
                    }
                }
                Err(format!(
                    "thermal manager did not yield {key} after Ftst unlock ({last_err})"
                ))
            }
            ModeKey::ForceBitmask => {
                let current = self.smc.read("FS! ").unwrap_or(0.0).max(0.0) as u32;
                let next = current | (1u32 << spec.id);
                self.smc
                    .write("FS! ", next as f32)
                    .map_err(|e| format!("failed to write FS! : {e}"))
            }
            ModeKey::None => Err("no writable fan mode key in AppleSMC".into()),
        }
    }
}

#[cfg(target_os = "macos")]
impl FanBackend for MacFanBackend {
    fn fans(&mut self) -> Vec<Fan> {
        self.specs
            .iter()
            .filter_map(|spec| crate::metrics::fan::read_fan(&self.smc, spec))
            .collect()
    }

    fn set_targets(&mut self, targets: &[(u32, f32)]) -> Result<(), String> {
        use std::time::Duration;

        let was_auto = self
            .specs
            .iter()
            .all(|s| !crate::metrics::fan::read_fan_mode(&self.smc, s).is_manual());

        let specs = self.specs.clone();
        for &(id, raw_rpm) in targets {
            let Some(spec) = specs.iter().find(|s| s.id == id) else {
                return Err(format!("unknown fan id {id}"));
            };
            let rpm = raw_rpm.clamp(spec.min, spec.max);
            self.set_mode_manual(spec)?;
            self.smc
                .write(&spec.target_key, rpm)
                .map_err(|e| format!("failed to write {}: {e}", spec.target_key))?;
        }

        // Some Apple Silicon firmware accepts F<i>md=1 without returning 0x82,
        // then thermalmonitord snaps it back within a moment unless Ftst=1 is set.
        if was_auto && !self.ftst_unlocked {
            std::thread::sleep(Duration::from_millis(200));
            let snapped_back = targets.iter().any(|&(id, _)| {
                specs
                    .iter()
                    .find(|s| s.id == id)
                    .is_some_and(|s| !crate::metrics::fan::read_fan_mode(&self.smc, s).is_manual())
            });
            if snapped_back && self.unlock_ftst().is_ok() {
                std::thread::sleep(Duration::from_secs(3));
                for &(id, raw_rpm) in targets {
                    if let Some(spec) = specs.iter().find(|s| s.id == id) {
                        let rpm = raw_rpm.clamp(spec.min, spec.max);
                        let _ = self.set_mode_manual(spec);
                        let _ = self.smc.write(&spec.target_key, rpm);
                    }
                }
            }
        }
        Ok(())
    }

    fn set_auto(&mut self) -> Result<(), String> {
        use crate::metrics::fan::ModeKey;
        let mut first_err: Option<String> = None;
        let specs = self.specs.clone();
        let mut clear_bitmask = false;
        for spec in &specs {
            match &spec.mode_key {
                ModeKey::PerFan(key) => {
                    if let Err(e) = self.smc.write(key, 0.0) {
                        first_err.get_or_insert_with(|| format!("failed to reset {key}: {e}"));
                    }
                }
                ModeKey::ForceBitmask => clear_bitmask = true,
                ModeKey::None => {}
            }
        }
        if clear_bitmask {
            if let Err(e) = self.smc.write("FS! ", 0.0) {
                first_err.get_or_insert_with(|| format!("failed to reset FS! : {e}"));
            }
        }
        if self.ftst_unlocked || !clear_bitmask {
            let _ = self.smc.write_bytes("Ftst", &[0]);
        }
        self.ftst_unlocked = false;
        match first_err {
            Some(e) => Err(e),
            None => Ok(()),
        }
    }

    fn headline_temp(&mut self) -> Option<f32> {
        self.temp.as_mut().and_then(|t| t.sample().headline())
    }

    fn ftst_unlocked(&self) -> bool {
        self.ftst_unlocked
    }
}

/// Generates the LaunchDaemon plist for socket-activated fan control.
pub fn launchd_plist() -> String {
    format!(
        r#"<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>Label</key>
	<string>{LABEL}</string>
	<key>ProgramArguments</key>
	<array>
		<string>{HELPER_BIN}</string>
		<string>daemon</string>
	</array>
	<key>Sockets</key>
	<dict>
		<key>Listeners</key>
		<dict>
			<key>SockPathName</key>
			<string>{SOCKET_PATH}</string>
			<key>SockPathMode</key>
			<integer>438</integer>
		</dict>
	</dict>
	<key>StandardErrorPath</key>
	<string>{LOG_PATH}</string>
</dict>
</plist>
"#
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    struct MockBackend {
        fans: Vec<Fan>,
        temp: Option<f32>,
        set_calls: Vec<Vec<(u32, f32)>>,
        auto_calls: u32,
        ftst: bool,
    }

    impl MockBackend {
        fn mbp() -> Self {
            Self {
                fans: vec![
                    Fan {
                        id: 0,
                        rpm: 2500.0,
                        min: 2300.0,
                        max: 7800.0,
                        target: Some(2500.0),
                        fraction: 2500.0 / 7800.0,
                        mode: FanMode::Auto,
                    },
                    Fan {
                        id: 1,
                        rpm: 2700.0,
                        min: 2300.0,
                        max: 7800.0,
                        target: Some(2700.0),
                        fraction: 2700.0 / 7800.0,
                        mode: FanMode::Auto,
                    },
                ],
                temp: Some(55.0),
                set_calls: vec![],
                auto_calls: 0,
                ftst: false,
            }
        }
    }

    impl FanBackend for MockBackend {
        fn fans(&mut self) -> Vec<Fan> {
            self.fans.clone()
        }

        fn set_targets(&mut self, targets: &[(u32, f32)]) -> Result<(), String> {
            self.set_calls.push(targets.to_vec());
            self.ftst = true;
            for &(id, rpm) in targets {
                if let Some(f) = self.fans.iter_mut().find(|f| f.id == id) {
                    f.mode = FanMode::Manual;
                    f.target = Some(rpm);
                    f.rpm = rpm;
                    f.fraction = rpm / f.max;
                }
            }
            Ok(())
        }

        fn set_auto(&mut self) -> Result<(), String> {
            self.auto_calls += 1;
            self.ftst = false;
            for f in &mut self.fans {
                f.mode = FanMode::Auto;
            }
            Ok(())
        }

        fn headline_temp(&mut self) -> Option<f32> {
            self.temp
        }

        fn ftst_unlocked(&self) -> bool {
            self.ftst
        }
    }

    #[test]
    fn presets_span_hardware_min_to_max() {
        assert_eq!(preset_rpm(2300.0, 7800.0, "low"), Some(2300.0));
        assert_eq!(preset_rpm(2300.0, 7800.0, "medium"), Some(4775.0));
        assert_eq!(preset_rpm(2300.0, 7800.0, "high"), Some(6425.0));
        assert_eq!(preset_rpm(2300.0, 7800.0, "max"), Some(7800.0));
        assert_eq!(preset_rpm(2300.0, 7800.0, "bogus"), None);
    }

    #[test]
    fn set_clamps_to_hardware_bounds_and_merges_per_fan_targets() {
        let mut engine = FanEngine::new(MockBackend::mbp());
        let resp: Value = serde_json::from_str(&engine.handle_line(r#"{"cmd":"set","id":0,"rpm":500}"#)).unwrap();
        assert_eq!(resp["ok"], true);
        assert_eq!(resp["mode"], "manual");
        assert_eq!(engine.backend.set_calls[0], vec![(0, 2300.0)], "clamped up to min");

        let resp: Value = serde_json::from_str(&engine.handle_line(r#"{"cmd":"set","id":1,"rpm":99999}"#)).unwrap();
        assert_eq!(resp["ok"], true);
        assert_eq!(
            engine.backend.set_calls[1],
            vec![(0, 2300.0), (1, 7800.0)],
            "clamped down to max while preserving fan 0"
        );
    }

    #[test]
    fn thermal_watchdog_returns_to_auto_when_throttled_low_and_hot() {
        let mut engine = FanEngine::new(MockBackend::mbp());
        engine.handle_line(r#"{"cmd":"preset","name":"low"}"#);
        assert!(engine.is_manual());

        engine.backend.temp = Some(99.0);
        engine.watchdog_tick();
        assert!(engine.is_manual(), "1 hot tick is not enough to trip");
        engine.watchdog_tick();
        assert!(engine.is_manual(), "2 hot ticks is not enough to trip");
        engine.watchdog_tick();
        assert!(!engine.is_manual(), "3 consecutive hot ticks trips safety");
        assert_eq!(engine.backend.auto_calls, 1);

        let status: Value = serde_json::from_str(&engine.handle_line(r#"{"cmd":"status"}"#)).unwrap();
        assert_eq!(status["mode"], "auto");
        assert!(status["safety_tripped"].as_str().unwrap().contains("99°C"));
    }

    #[test]
    fn thermal_watchdog_does_not_trip_when_fans_are_at_max() {
        let mut engine = FanEngine::new(MockBackend::mbp());
        engine.handle_line(r#"{"cmd":"preset","name":"max"}"#);
        engine.backend.temp = Some(100.0);
        for _ in 0..5 {
            engine.watchdog_tick();
        }
        assert!(engine.is_manual(), "max fans should not be downgraded by safety");
        assert_eq!(engine.backend.auto_calls, 0);
    }

    #[test]
    fn watchdog_reasserts_after_wake_drift() {
        let mut engine = FanEngine::new(MockBackend::mbp());
        engine.handle_line(r#"{"cmd":"set_all","rpm":4500}"#);
        let before = engine.backend.set_calls.len();
        // Simulate sleep/wake resetting SMC mode back to System.
        for f in &mut engine.backend.fans {
            f.mode = FanMode::System;
        }
        engine.watchdog_tick();
        assert_eq!(engine.backend.set_calls.len(), before + 1);
        assert_eq!(engine.backend.fans[0].mode, FanMode::Manual);
    }

    #[test]
    fn plist_names_socket_and_helper() {
        let xml = launchd_plist();
        assert!(xml.contains(LABEL));
        assert!(xml.contains(HELPER_BIN));
        assert!(xml.contains(SOCKET_PATH));
        assert!(xml.contains("<integer>438</integer>"));
    }
}
