//! Fan speed and mode from AppleSMC.
//!
//! `FNum` holds the fan count, and each fan `i` publishes `F<i>Ac` (actual
//! RPM), `F<i>Mn` (minimum), `F<i>Mx` (maximum), `F<i>Tg` (target RPM), and
//! its mode in `F<i>md` (M5 / newer Apple Silicon), `F<i>Md` (M1–M4), or
//! bit `i` of `FS! ` (Intel).
//!
//! Percentage is reported against the maximum rather than against the
//! min-to-max span, because that is what the tools people compare this against
//! show: a fan idling at its minimum reads as a low percentage rather than as
//! zero, which matches the intuition that "0%" means stopped.
//!
//! Machines with no fans — every Apple Silicon laptop below the Pro, and the
//! Air at any tier — report a count of zero, which is a reading of "none"
//! rather than a failure.

use crate::metrics::Sample;

/// Control mode reported by the SMC for one fan.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub enum FanMode {
    #[default]
    Auto,
    Manual,
    System,
    Unknown,
}

impl FanMode {
    pub fn from_raw(value: u8) -> Self {
        match value {
            0 => Self::Auto,
            1 => Self::Manual,
            3 => Self::System,
            _ => Self::Unknown,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Auto => "auto",
            Self::Manual => "manual",
            Self::System => "system",
            Self::Unknown => "unknown",
        }
    }

    pub fn is_manual(self) -> bool {
        matches!(self, Self::Manual)
    }
}

/// One fan's current state.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Fan {
    pub id: u32,
    pub rpm: f32,
    pub min: f32,
    pub max: f32,
    pub target: Option<f32>,
    /// Speed as a fraction of this fan's maximum, in `0.0..=1.0`.
    pub fraction: f32,
    pub mode: FanMode,
}

#[derive(Debug, Clone, Default, PartialEq)]
pub struct FanSample {
    pub fans: Vec<Fan>,
}

impl FanSample {
    /// The fan working hardest, which is the one worth showing when there is
    /// room for a single number.
    pub fn fastest(&self) -> Option<Fan> {
        self.fans
            .iter()
            .copied()
            .fold(None, |acc: Option<Fan>, fan| match acc {
                Some(best) if best.fraction >= fan.fraction => Some(best),
                _ => Some(fan),
            })
    }
}

impl Sample {
    /// Convenience for the format-string lookup, which asks for this often.
    pub fn fastest_fan(&self) -> Option<Fan> {
        self.fan.fastest()
    }
}

/// Where one fan's mode lives in AppleSMC.
#[cfg(target_os = "macos")]
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ModeKey {
    /// Per-fan `F<i>md` (lowercase `m`, observed on M5) or `F<i>Md` (M1–M4).
    PerFan(String),
    /// Legacy Intel force bitmask (`FS! `), where bit `id` = 1 means manual.
    ForceBitmask,
    /// Machine exposes no writable mode key.
    None,
}

/// Static hardware metadata for one fan, resolved once at open.
#[cfg(target_os = "macos")]
#[derive(Debug, Clone)]
pub struct FanSpec {
    pub id: u32,
    pub actual_key: String,
    pub target_key: String,
    pub mode_key: ModeKey,
    pub min: f32,
    pub max: f32,
}

#[cfg(target_os = "macos")]
pub fn discover_fans(smc: &crate::metrics::smc::Smc) -> Vec<FanSpec> {
    // A machine with no fans is not a failure; it just never has a reading.
    let count = smc.read("FNum").unwrap_or(0.0).clamp(0.0, 16.0) as u32;
    let has_fs_mask = smc.has_key("FS! ");
    (0..count)
        .filter_map(|index| {
            let actual_key = format!("F{index}Ac");
            // A fan that answers neither its speed nor a usable maximum has
            // no honest percentage to report, so it is dropped outright.
            smc.read(&actual_key)?;
            let max = smc.read(&format!("F{index}Mx")).filter(|m| *m > 0.0)?;
            let min = smc
                .read(&format!("F{index}Mn"))
                .filter(|m| m.is_finite() && *m >= 0.0 && *m < max)
                .unwrap_or(0.0);
            let target_key = format!("F{index}Tg");
            let lower = format!("F{index}md");
            let upper = format!("F{index}Md");
            let mode_key = if smc.has_key(&lower) {
                ModeKey::PerFan(lower)
            } else if smc.has_key(&upper) {
                ModeKey::PerFan(upper)
            } else if has_fs_mask {
                ModeKey::ForceBitmask
            } else {
                ModeKey::None
            };
            Some(FanSpec {
                id: index,
                actual_key,
                target_key,
                mode_key,
                min,
                max,
            })
        })
        .collect()
}

#[cfg(target_os = "macos")]
pub fn read_fan_mode(smc: &crate::metrics::smc::Smc, spec: &FanSpec) -> FanMode {
    match &spec.mode_key {
        ModeKey::PerFan(key) => smc
            .read(key)
            .map(|v| FanMode::from_raw(v.round().clamp(0.0, 255.0) as u8))
            .unwrap_or(FanMode::Unknown),
        ModeKey::ForceBitmask => smc
            .read("FS! ")
            .map(|mask| {
                let bits = mask.round().max(0.0) as u32;
                if (bits & (1u32 << spec.id)) != 0 {
                    FanMode::Manual
                } else {
                    FanMode::Auto
                }
            })
            .unwrap_or(FanMode::Unknown),
        ModeKey::None => FanMode::Unknown,
    }
}

#[cfg(target_os = "macos")]
pub fn read_fan(smc: &crate::metrics::smc::Smc, spec: &FanSpec) -> Option<Fan> {
    let rpm = smc.read(&spec.actual_key)?;
    let target = smc.read(&spec.target_key).filter(|t| t.is_finite() && *t >= 0.0);
    let mode = read_fan_mode(smc, spec);
    Some(Fan {
        id: spec.id,
        rpm,
        min: spec.min,
        max: spec.max,
        target,
        fraction: (rpm / spec.max).clamp(0.0, 1.0),
        mode,
    })
}

#[cfg(target_os = "macos")]
pub struct FanCollector {
    smc: crate::metrics::smc::Smc,
    fans: Vec<FanSpec>,
}

#[cfg(target_os = "macos")]
impl FanCollector {
    pub fn new() -> Option<Self> {
        let smc = crate::metrics::smc::Smc::open()?;
        let fans = discover_fans(&smc);
        Some(Self { smc, fans })
    }

    pub fn sample(&mut self) -> FanSample {
        let fans = self
            .fans
            .iter()
            .filter_map(|spec| read_fan(&self.smc, spec))
            .collect();
        FanSample { fans }
    }
}

#[cfg(not(target_os = "macos"))]
pub struct FanCollector;

#[cfg(not(target_os = "macos"))]
impl FanCollector {
    /// hwmon exposes fans too, but as a per-chip zoo with no maximum to scale
    /// against, so there is nothing honest to report as a percentage.
    pub fn new() -> Option<Self> {
        None
    }

    pub fn sample(&mut self) -> FanSample {
        FanSample::default()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fastest_is_the_hardest_working_fan_not_the_loudest_rpm() {
        // Two fans with different maxima: the one at a higher fraction of its
        // own ceiling is the one under pressure, even at fewer RPM.
        let sample = FanSample {
            fans: vec![
                Fan {
                    id: 0,
                    rpm: 4000.0,
                    min: 1200.0,
                    max: 8800.0,
                    target: Some(4000.0),
                    fraction: 0.45,
                    mode: FanMode::Auto,
                },
                Fan {
                    id: 1,
                    rpm: 3200.0,
                    min: 1200.0,
                    max: 4000.0,
                    target: Some(3200.0),
                    fraction: 0.80,
                    mode: FanMode::Manual,
                },
            ],
        };
        assert_eq!(sample.fastest().map(|f| f.rpm), Some(3200.0));
        assert_eq!(FanSample::default().fastest(), None);
    }

    #[test]
    fn a_fanless_machine_reports_nothing_rather_than_zero() {
        // A Mac with no fans must render no fan item at all; 0% would read as
        // "fans stopped", which is a different and alarming claim.
        assert_eq!(FanSample::default().fastest(), None);
    }

    #[test]
    fn fan_mode_maps_smc_values() {
        assert_eq!(FanMode::from_raw(0), FanMode::Auto);
        assert_eq!(FanMode::from_raw(1), FanMode::Manual);
        assert_eq!(FanMode::from_raw(3), FanMode::System);
        assert_eq!(FanMode::from_raw(9), FanMode::Unknown);
        assert!(FanMode::Manual.is_manual());
        assert!(!FanMode::Auto.is_manual());
        assert!(!FanMode::System.is_manual());
    }
}
