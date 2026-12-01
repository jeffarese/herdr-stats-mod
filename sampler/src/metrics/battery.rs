//! Internal battery charge as reported by macOS power management.
use serde_json::Value;

#[cfg(target_os = "macos")]
pub fn sample() -> Option<Value> {
    let output = std::process::Command::new("/usr/bin/pmset")
        .args(["-g", "batt"])
        .env("LC_ALL", "C")
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    parse(std::str::from_utf8(&output.stdout).ok()?)
}

#[cfg(not(target_os = "macos"))]
pub fn sample() -> Option<Value> {
    None
}

#[cfg(any(test, target_os = "macos"))]
fn parse(output: &str) -> Option<Value> {
    let line = output.lines().find(|line| line.trim_start().starts_with("-InternalBattery-"))?;
    let (before, after) = line.split_once("%;")?;
    let percent: u8 = before.split_whitespace().last()?.parse().ok()?;
    let state = after.split(';').next()?.trim();
    (percent <= 100).then(|| serde_json::json!({ "percent": percent, "state": state }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn reads_internal_charge_and_ignores_other_power_sources() {
        let line = " -InternalBattery-0 (id=123)\t0%; AC attached; (no estimate) present: true";
        assert_eq!(parse(line), Some(json!({ "percent": 0, "state": "AC attached" })));
        assert_eq!(parse(&line.replace("0%;", "101%;")), None);
        assert_eq!(parse("Now drawing from 'AC Power'\n -UPS-0 95%; charging;"), None);
    }
}
