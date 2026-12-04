//! Peripheral battery levels: wireless mice, keyboards, and headphones.
//!
//! Runs on a slow background thread (30 s cadence) so waking a sleeping receiver
//! or spawning `system_profiler` never stalls the 1-second snapshot loop.
//!
//! Sources on macOS, all without special permissions:
//! - IOKit IORegistry (`BatteryPercent` on Bluetooth HID devices, Magic devices)
//! - `system_profiler SPBluetoothDataType -json` (AirPods, Beats, Bluetooth
//!   headphones/keyboards/mice that report battery to `bluetoothd`)
//! - Logitech HID++ 2.0 over vendor usage pages (`0xFF00` / `0xFF43`) for
//!   Bolt, Unifying, Lightspeed, and direct USB receivers (never touches the
//!   keyboard/mouse usage pages, so macOS Input Monitoring is not needed)

use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::mpsc::{self, Receiver};
use std::time::Duration;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Peripheral {
    pub kind: &'static str, // "mouse" | "keyboard" | "headphones"
    pub name: String,
    pub percent: u8,
    pub state: String,
    pub charging: bool,
}

impl Peripheral {
    pub fn to_json(&self) -> Value {
        json!({
            "kind": self.kind,
            "name": self.name,
            "percent": self.percent,
            "state": self.state,
            "charging": self.charging,
        })
    }
}

/// Starts a background watcher that samples peripheral batteries immediately and
/// then every `every`.
pub fn watch(every: Duration) -> Receiver<Vec<Peripheral>> {
    let (tx, rx) = mpsc::channel();
    let _ = std::thread::Builder::new()
        .name("herdr-peripherals".into())
        .spawn(move || loop {
            let list = sample();
            if tx.send(list).is_err() {
                break;
            }
            std::thread::sleep(every);
        });
    rx
}

#[cfg(target_os = "macos")]
pub fn sample() -> Vec<Peripheral> {
    let mut found: Vec<(Option<String>, Peripheral)> = Vec::new();
    found.extend(macos::collect_ioreg());
    found.extend(macos::collect_bluetooth());
    found.extend(macos::collect_logitech_hidpp());
    merge_peripherals(found)
}

#[cfg(not(target_os = "macos"))]
pub fn sample() -> Vec<Peripheral> {
    Vec::new()
}

fn kind_rank(kind: &str) -> u8 {
    match kind {
        "mouse" => 0,
        "keyboard" => 1,
        "headphones" => 2,
        _ => 3,
    }
}

fn normalize_addr(addr: &str) -> Option<String> {
    let cleaned: String = addr
        .chars()
        .filter(|c| c.is_ascii_hexdigit())
        .map(|c| c.to_ascii_lowercase())
        .collect();
    (cleaned.len() == 12).then_some(cleaned)
}

fn normalize_name(name: &str) -> String {
    name.trim().to_ascii_lowercase()
}

/// Deduplicates readings from multiple sources (same Bluetooth MAC address or
/// same `(kind, name)`), keeping the richer reading when both report it.
pub fn merge_peripherals(entries: Vec<(Option<String>, Peripheral)>) -> Vec<Peripheral> {
    let mut out: Vec<(Option<String>, Peripheral)> = Vec::new();
    let mut by_addr: HashMap<String, usize> = HashMap::new();
    let mut by_key: HashMap<(&'static str, String), usize> = HashMap::new();

    for (raw_addr, dev) in entries {
        if dev.percent > 100 {
            continue;
        }
        let addr = raw_addr.as_deref().and_then(normalize_addr);
        let key = (dev.kind, normalize_name(&dev.name));
        let existing = addr
            .as_ref()
            .and_then(|a| by_addr.get(a).copied())
            .or_else(|| (!key.1.is_empty()).then(|| by_key.get(&key).copied()).flatten());

        if let Some(idx) = existing {
            let cur = &mut out[idx].1;
            // Prefer a reading with charging/state info or a longer descriptive name.
            let score = |p: &Peripheral| {
                (u8::from(p.charging), u8::from(!p.state.is_empty()), p.name.len())
            };
            if score(&dev) > score(cur) {
                *cur = dev;
            }
            if out[idx].0.is_none() {
                if let Some(a) = addr {
                    by_addr.insert(a.clone(), idx);
                    out[idx].0 = Some(a);
                }
            }
        } else {
            let idx = out.len();
            if let Some(a) = &addr {
                by_addr.insert(a.clone(), idx);
            }
            if !key.1.is_empty() {
                by_key.insert(key, idx);
            }
            out.push((addr, dev));
        }
    }

    let mut list: Vec<Peripheral> = out.into_iter().map(|(_, p)| p).collect();
    list.sort_by(|a, b| {
        kind_rank(a.kind)
            .cmp(&kind_rank(b.kind))
            .then_with(|| a.name.to_ascii_lowercase().cmp(&b.name.to_ascii_lowercase()))
    });
    list
}

/// Maps device metadata and product name to `"mouse"`, `"keyboard"`, or `"headphones"`.
pub fn classify_kind(
    minor_type: Option<&str>,
    usage_page: Option<u32>,
    usage: Option<u32>,
    name: &str,
) -> Option<&'static str> {
    if let Some(minor) = minor_type {
        let m = minor.trim().to_ascii_lowercase();
        if m.contains("keyboard") {
            return Some("keyboard");
        }
        if m.contains("mouse") || m.contains("trackpad") || m.contains("pointing") {
            return Some("mouse");
        }
        if m.contains("headphone") || m.contains("headset") || m.contains("earbud") {
            return Some("headphones");
        }
    }

    match (usage_page, usage) {
        (Some(0x01), Some(0x06)) | (Some(0x01), Some(0x07)) => return Some("keyboard"),
        (Some(0x01), Some(0x02)) | (Some(0x0D), Some(0x05)) => return Some("mouse"),
        _ => {}
    }

    let lower = name.to_ascii_lowercase();
    if ["keyboard", "keypad", "numpad", "keychron", "hhkb", "nuphy"]
        .iter()
        .any(|k| lower.contains(k))
    {
        return Some("keyboard");
    }
    if ["mouse", "trackpad", "trackball", "mx master", "mx anywhere", "mx vertical", "mx ergo"]
        .iter()
        .any(|k| lower.contains(k))
    {
        return Some("mouse");
    }
    if [
        "headphone",
        "headset",
        "airpod",
        "earbud",
        "earphone",
        "buds",
        "beats",
        "freeclip",
        "openswim",
        "openrun",
        "shokz",
        "wh-1000",
        "wf-1000",
        "qc35",
        "qc45",
        "quietcomfort",
        "arctis",
        "cloud ",
        "momentum",
        "jabra",
        "enco",
    ]
    .iter()
    .any(|k| lower.contains(k))
    {
        return Some("headphones");
    }

    None
}

fn parse_percent_str(v: &Value) -> Option<u8> {
    if let Some(n) = v.as_u64() {
        return (n <= 100).then_some(n as u8);
    }
    let s = v.as_str()?.trim().trim_end_matches('%').trim();
    let n: u8 = s.parse().ok()?;
    (n <= 100).then_some(n)
}

/// Parses `system_profiler SPBluetoothDataType -json` output for connected
/// peripherals with battery readings.
pub fn parse_bluetooth_json(json_text: &str) -> Vec<(Option<String>, Peripheral)> {
    let Ok(root) = serde_json::from_str::<Value>(json_text) else {
        return Vec::new();
    };
    let Some(entries) = root.get("SPBluetoothDataType").and_then(|v| v.as_array()) else {
        return Vec::new();
    };

    let mut out = Vec::new();
    for controller in entries {
        let Some(connected) = controller.get("device_connected").and_then(|v| v.as_array()) else {
            continue;
        };
        for item in connected {
            let Some(map) = item.as_object() else {
                continue;
            };
            for (name, props) in map {
                let Some(obj) = props.as_object() else {
                    continue;
                };
                let minor = obj.get("device_minorType").and_then(|v| v.as_str());
                let Some(kind) = classify_kind(minor, None, None, name) else {
                    continue;
                };
                let main = obj
                    .get("device_batteryLevelMain")
                    .or_else(|| obj.get("device_batteryPercent"))
                    .and_then(parse_percent_str);
                let left = obj.get("device_batteryLevelLeft").and_then(parse_percent_str);
                let right = obj.get("device_batteryLevelRight").and_then(parse_percent_str);
                let case = obj.get("device_batteryLevelCase").and_then(parse_percent_str);

                let percent = match (main, left, right) {
                    (Some(m), _, _) => m,
                    (None, Some(l), Some(r)) => l.min(r),
                    (None, Some(l), None) => l,
                    (None, None, Some(r)) => r,
                    (None, None, None) => continue,
                };

                let mut parts = Vec::new();
                if let Some(l) = left {
                    parts.push(format!("L {l}%"));
                }
                if let Some(r) = right {
                    parts.push(format!("R {r}%"));
                }
                if let Some(c) = case {
                    parts.push(format!("Case {c}%"));
                }
                let addr = obj
                    .get("device_address")
                    .and_then(|v| v.as_str())
                    .map(str::to_string);

                out.push((
                    addr,
                    Peripheral {
                        kind,
                        name: name.trim().to_string(),
                        percent,
                        state: parts.join(" · "),
                        charging: false,
                    },
                ));
            }
        }
    }
    out
}

/// Decodes HID++ 2.0 feature `0x1004` (Unified Battery) `getCapabilities` + `getStatus`.
pub fn parse_hidpp_unified_battery(cap: Option<&[u8]>, status: &[u8]) -> Option<(u8, &'static str, bool)> {
    if status.len() < 7 {
        return None;
    }
    let raw_pct = status[4];
    let level_flags = status[5];
    let charging_code = status[6];

    // Feature capability byte 1 bit 1 indicates exact percentage support.
    let supports_pct = cap.and_then(|c| c.get(5)).map_or(true, |b| (b & 0x02) != 0);
    let percent = if supports_pct && raw_pct <= 100 && (raw_pct > 0 || level_flags != 0) {
        raw_pct
    } else if level_flags & 0x08 != 0 {
        100
    } else if level_flags & 0x04 != 0 {
        60
    } else if level_flags & 0x02 != 0 {
        20
    } else if level_flags & 0x01 != 0 {
        5
    } else if raw_pct <= 100 {
        raw_pct
    } else {
        return None;
    };

    let (state, charging) = match charging_code {
        0 => ("discharging", false),
        1 | 2 | 4 => ("charging", true),
        3 => ("charged", false),
        _ => ("", false),
    };
    Some((percent, state, charging))
}

/// Decodes HID++ 2.0 feature `0x1000` (Battery Level Status) `getBatteryLevelStatus`.
pub fn parse_hidpp_battery_status(status: &[u8]) -> Option<(u8, &'static str, bool)> {
    if status.len() < 7 {
        return None;
    }
    let percent = status[4];
    if percent > 100 {
        return None;
    }
    let (state, charging) = match status[6] {
        0 => ("discharging", false),
        1 | 2 | 4 => ("charging", true),
        3 => ("charged", false),
        _ => ("", false),
    };
    Some((percent, state, charging))
}

/// Decodes HID++ 2.0 feature `0x1001` (Battery Voltage) `getBatteryVoltage`.
pub fn parse_hidpp_battery_voltage(status: &[u8]) -> Option<(u8, &'static str, bool)> {
    if status.len() < 7 {
        return None;
    }
    let mv = u16::from_be_bytes([status[4], status[5]]);
    if !(2500..=4500).contains(&mv) {
        return None;
    }
    let flags = status[6];
    let charging = (flags & 0x80) != 0;
    let state = if charging {
        if (flags & 0x07) == 2 {
            "charged"
        } else {
            "charging"
        }
    } else {
        "discharging"
    };
    // Approximate Li-ion discharge curve for 3.7 V wireless peripherals.
    let percent = match mv {
        4150.. => 100,
        4080..=4149 => 90,
        4000..=4079 => 80,
        3930..=3999 => 70,
        3870..=3929 => 60,
        3820..=3869 => 50,
        3780..=3819 => 40,
        3740..=3779 => 30,
        3690..=3739 => 20,
        3620..=3689 => 10,
        _ => 5,
    };
    Some((percent, state, charging && state == "charging"))
}

pub fn hidpp_device_type(code: u8) -> Option<&'static str> {
    match code {
        0 | 2 => Some("keyboard"),
        3 | 4 | 5 => Some("mouse"),
        8 => Some("headphones"),
        _ => None,
    }
}

#[cfg(target_os = "macos")]
mod macos {
    use super::*;
    use core_foundation_sys::base::{kCFAllocatorDefault, CFGetTypeID, CFRelease, CFTypeRef};
    use core_foundation_sys::dictionary::{
        kCFTypeDictionaryKeyCallBacks, kCFTypeDictionaryValueCallBacks, CFDictionaryCreateMutable,
        CFDictionarySetValue, CFDictionaryRef, CFMutableDictionaryRef,
    };
    use core_foundation_sys::number::{
        kCFNumberSInt32Type, kCFNumberSInt64Type, CFBooleanGetTypeID, CFBooleanGetValue,
        CFBooleanRef, CFNumberCreate, CFNumberGetTypeID, CFNumberGetValue, CFNumberRef,
    };
    use core_foundation_sys::runloop::{
        kCFRunLoopDefaultMode, CFRunLoopGetCurrent, CFRunLoopRunInMode, CFRunLoopRef,
    };
    use core_foundation_sys::set::{CFSetGetCount, CFSetGetValues, CFSetRef};
    use core_foundation_sys::string::{
        kCFStringEncodingUTF8, CFStringCreateWithCString, CFStringGetCString, CFStringGetLength,
        CFStringGetMaximumSizeForEncoding, CFStringGetTypeID, CFStringRef,
    };
    use std::ffi::CString;
    use std::os::raw::{c_char, c_void};
    use std::time::Instant;

    type IoObject = u32;
    type IOHIDManagerRef = *mut c_void;
    type IOHIDDeviceRef = *mut c_void;
    type IOHIDReportCallback = extern "C" fn(
        context: *mut c_void,
        result: i32,
        sender: *mut c_void,
        report_type: i32,
        report_id: u32,
        report: *mut u8,
        report_length: isize,
    );

    const K_IOHID_REPORT_TYPE_OUTPUT: i32 = 1;
    const LOGITECH_VID: i32 = 0x046d;
    const SW_ID: u8 = 0x0B;

    #[link(name = "IOKit", kind = "framework")]
    extern "C" {
        fn IOServiceMatching(name: *const c_char) -> *mut c_void;
        fn IOServiceGetMatchingServices(
            main_port: u32,
            matching: CFDictionaryRef,
            existing: *mut IoObject,
        ) -> i32;
        fn IOIteratorNext(iterator: IoObject) -> IoObject;
        fn IOObjectRelease(object: IoObject) -> i32;
        fn IORegistryEntryCreateCFProperty(
            entry: IoObject,
            key: CFStringRef,
            allocator: core_foundation_sys::base::CFAllocatorRef,
            options: u32,
        ) -> CFTypeRef;

        fn IOHIDManagerCreate(
            allocator: core_foundation_sys::base::CFAllocatorRef,
            options: u32,
        ) -> IOHIDManagerRef;
        fn IOHIDManagerSetDeviceMatching(manager: IOHIDManagerRef, matching: CFDictionaryRef);
        fn IOHIDManagerOpen(manager: IOHIDManagerRef, options: u32) -> i32;
        fn IOHIDManagerClose(manager: IOHIDManagerRef, options: u32) -> i32;
        fn IOHIDManagerCopyDevices(manager: IOHIDManagerRef) -> CFSetRef;
        fn IOHIDDeviceOpen(device: IOHIDDeviceRef, options: u32) -> i32;
        fn IOHIDDeviceClose(device: IOHIDDeviceRef, options: u32) -> i32;
        fn IOHIDDeviceSetReport(
            device: IOHIDDeviceRef,
            report_type: i32,
            report_id: isize,
            report: *const u8,
            report_length: isize,
        ) -> i32;
        fn IOHIDDeviceRegisterInputReportCallback(
            device: IOHIDDeviceRef,
            report: *mut u8,
            report_length: isize,
            callback: IOHIDReportCallback,
            context: *mut c_void,
        );
        fn IOHIDDeviceScheduleWithRunLoop(
            device: IOHIDDeviceRef,
            run_loop: CFRunLoopRef,
            run_loop_mode: CFStringRef,
        );
        fn IOHIDDeviceUnscheduleFromRunLoop(
            device: IOHIDDeviceRef,
            run_loop: CFRunLoopRef,
            run_loop_mode: CFStringRef,
        );
    }

    fn cfstr(s: &str) -> CFStringRef {
        let c = CString::new(s).expect("no interior NUL");
        unsafe { CFStringCreateWithCString(kCFAllocatorDefault, c.as_ptr(), kCFStringEncodingUTF8) }
    }

    fn cfint(v: i32) -> CFNumberRef {
        unsafe { CFNumberCreate(kCFAllocatorDefault, kCFNumberSInt32Type, &v as *const i32 as *const c_void) }
    }

    unsafe fn cf_to_string(val: CFTypeRef) -> Option<String> {
        if val.is_null() || CFGetTypeID(val) != CFStringGetTypeID() {
            return None;
        }
        let s = val as CFStringRef;
        let max_len = CFStringGetMaximumSizeForEncoding(CFStringGetLength(s), kCFStringEncodingUTF8) + 1;
        let mut buf = vec![0u8; max_len.max(1) as usize];
        let ok = CFStringGetCString(s, buf.as_mut_ptr() as *mut c_char, buf.len() as isize, kCFStringEncodingUTF8);
        if ok == 0 {
            return None;
        }
        let end = buf.iter().position(|&b| b == 0).unwrap_or(buf.len());
        String::from_utf8(buf[..end].to_vec()).ok()
    }

    unsafe fn cf_to_i64(val: CFTypeRef) -> Option<i64> {
        if val.is_null() || CFGetTypeID(val) != CFNumberGetTypeID() {
            return None;
        }
        let mut out: i64 = 0;
        let ok = CFNumberGetValue(val as CFNumberRef, kCFNumberSInt64Type, &mut out as *mut i64 as *mut c_void);
        ok.then_some(out)
    }

    unsafe fn cf_to_bool(val: CFTypeRef) -> Option<bool> {
        if val.is_null() || CFGetTypeID(val) != CFBooleanGetTypeID() {
            return None;
        }
        Some(CFBooleanGetValue(val as CFBooleanRef))
    }

    unsafe fn prop_str(entry: IoObject, key: CFStringRef) -> Option<String> {
        let v = IORegistryEntryCreateCFProperty(entry, key, kCFAllocatorDefault, 0);
        if v.is_null() {
            return None;
        }
        let out = cf_to_string(v);
        CFRelease(v);
        out
    }

    unsafe fn prop_i64(entry: IoObject, key: CFStringRef) -> Option<i64> {
        let v = IORegistryEntryCreateCFProperty(entry, key, kCFAllocatorDefault, 0);
        if v.is_null() {
            return None;
        }
        let out = cf_to_i64(v);
        CFRelease(v);
        out
    }

    unsafe fn prop_bool(entry: IoObject, key: CFStringRef) -> Option<bool> {
        let v = IORegistryEntryCreateCFProperty(entry, key, kCFAllocatorDefault, 0);
        if v.is_null() {
            return None;
        }
        let out = cf_to_bool(v);
        CFRelease(v);
        out
    }

    /// Reads `BatteryPercent` from macOS IORegistry HID/Bluetooth services.
    pub fn collect_ioreg() -> Vec<(Option<String>, Peripheral)> {
        let classes = [
            c"AppleDeviceManagementHIDEventService",
            c"AppleBluetoothHIDKeyboard",
            c"BNBMouseDevice",
            c"BNBTrackpadDevice",
            c"AppleHSBluetoothDevice",
        ];
        let mut out = Vec::new();
        unsafe {
            let k_battery = cfstr("BatteryPercent");
            let k_product = cfstr("Product");
            let k_addr = cfstr("DeviceAddress");
            let k_builtin = cfstr("Built-In");
            let k_transport = cfstr("Transport");
            let k_usage_page = cfstr("PrimaryUsagePage");
            let k_usage = cfstr("PrimaryUsage");
            let k_flags = cfstr("BatteryStatusFlags");

            for class_name in classes {
                let matching = IOServiceMatching(class_name.as_ptr());
                if matching.is_null() {
                    continue;
                }
                let mut iter: IoObject = 0;
                if IOServiceGetMatchingServices(0, matching as CFMutableDictionaryRef as CFDictionaryRef, &mut iter) != 0 {
                    continue;
                }
                loop {
                    let entry = IOIteratorNext(iter);
                    if entry == 0 {
                        break;
                    }
                    let built_in = prop_bool(entry, k_builtin).unwrap_or(false);
                    let transport = prop_str(entry, k_transport);
                    if !built_in && transport.as_deref() != Some("FIFO") {
                        if let Some(pct) = prop_i64(entry, k_battery).filter(|&p| (0..=100).contains(&p)) {
                            let name = prop_str(entry, k_product).unwrap_or_default();
                            let addr = prop_str(entry, k_addr);
                            let usage_page = prop_i64(entry, k_usage_page).and_then(|v| u32::try_from(v).ok());
                            let usage = prop_i64(entry, k_usage).and_then(|v| u32::try_from(v).ok());
                            let flags = prop_i64(entry, k_flags).unwrap_or(0);
                            // On Apple HID devices bit 0 of BatteryStatusFlags marks active charging.
                            let charging = (flags & 1) != 0;
                            if let Some(kind) = classify_kind(None, usage_page, usage, &name) {
                                out.push((
                                    addr,
                                    Peripheral {
                                        kind,
                                        name: name.trim().to_string(),
                                        percent: pct as u8,
                                        state: if charging { "charging".into() } else { String::new() },
                                        charging,
                                    },
                                ));
                            }
                        }
                    }
                    IOObjectRelease(entry);
                }
                IOObjectRelease(iter);
            }

            for key in [k_battery, k_product, k_addr, k_builtin, k_transport, k_usage_page, k_usage, k_flags] {
                CFRelease(key as CFTypeRef);
            }
        }
        out
    }

    pub fn collect_bluetooth() -> Vec<(Option<String>, Peripheral)> {
        let Ok(output) = std::process::Command::new("/usr/sbin/system_profiler")
            .args(["SPBluetoothDataType", "-json"])
            .env("LC_ALL", "C")
            .output()
        else {
            return Vec::new();
        };
        if !output.status.success() {
            return Vec::new();
        }
        std::str::from_utf8(&output.stdout)
            .map(parse_bluetooth_json)
            .unwrap_or_default()
    }

    extern "C" fn on_hid_report(
        context: *mut c_void,
        _result: i32,
        _sender: *mut c_void,
        _report_type: i32,
        _report_id: u32,
        report: *mut u8,
        report_length: isize,
    ) {
        if context.is_null() || report.is_null() || report_length <= 0 {
            return;
        }
        unsafe {
            let queue = &*(context as *const std::cell::RefCell<Vec<Vec<u8>>>);
            let slice = std::slice::from_raw_parts(report, report_length as usize);
            if let Ok(mut q) = queue.try_borrow_mut() {
                q.push(slice.to_vec());
            }
        }
    }

    unsafe fn hidpp_request(
        dev: IOHIDDeviceRef,
        queue: &std::cell::RefCell<Vec<Vec<u8>>>,
        dev_idx: u8,
        feat_idx: u8,
        func: u8,
        params: &[u8],
        timeout: Duration,
    ) -> Option<Vec<u8>> {
        queue.borrow_mut().clear();
        let mut pkt = [0u8; 20];
        pkt[0] = 0x11;
        pkt[1] = dev_idx;
        pkt[2] = feat_idx;
        pkt[3] = ((func & 0x0F) << 4) | SW_ID;
        let copy_len = params.len().min(16);
        pkt[4..4 + copy_len].copy_from_slice(&params[..copy_len]);

        let rc = IOHIDDeviceSetReport(dev, K_IOHID_REPORT_TYPE_OUTPUT, 0x11, pkt.as_ptr(), pkt.len() as isize);
        if rc != 0 {
            return None;
        }

        let deadline = Instant::now() + timeout;
        while Instant::now() < deadline {
            CFRunLoopRunInMode(kCFRunLoopDefaultMode, 0.02, 1);
            let q = queue.borrow();
            for r in q.iter() {
                if r.len() >= 4 && r[1] == dev_idx {
                    if r[0] == 0x11 && r[2] == feat_idx && (r[3] & 0x0F) == SW_ID {
                        return Some(r.clone());
                    }
                    // HID++ 1.0 (0x8F) or 2.0 (0xFF) error for this device: stop waiting right away.
                    if (r[2] == 0x8F || r[2] == 0xFF) && r.len() >= 6 {
                        return Some(r.clone());
                    }
                }
            }
        }
        None
    }

    unsafe fn hidpp_get_feature(
        dev: IOHIDDeviceRef,
        queue: &std::cell::RefCell<Vec<Vec<u8>>>,
        dev_idx: u8,
        feat_id: u16,
    ) -> Option<u8> {
        let r = hidpp_request(
            dev,
            queue,
            dev_idx,
            0x00,
            0x00,
            &[(feat_id >> 8) as u8, (feat_id & 0xFF) as u8],
            Duration::from_millis(300),
        )?;
        if r.len() >= 5 && r[0] == 0x11 && r[2] == 0x00 && r[4] != 0 {
            Some(r[4])
        } else {
            None
        }
    }

    unsafe fn query_hidpp_slot(
        dev: IOHIDDeviceRef,
        queue: &std::cell::RefCell<Vec<Vec<u8>>>,
        dev_idx: u8,
    ) -> Option<Peripheral> {
        // IRoot ping (feature 0x0000, function 1). Empty/offline receiver slots answer
        // with a 0x8F error in <5 ms; a sleeping connected mouse may take ~700 ms to wake.
        let ping = hidpp_request(
            dev,
            queue,
            dev_idx,
            0x00,
            0x01,
            &[0x00, 0x00, 0xAA],
            Duration::from_millis(900),
        )?;
        if ping.len() < 6 || ping[0] != 0x11 || ping[2] == 0x8F || ping[2] == 0xFF {
            return None;
        }

        // Device Name & Type (0x0005).
        let mut name = String::new();
        let mut kind = None;
        if let Some(name_idx) = hidpp_get_feature(dev, queue, dev_idx, 0x0005) {
            if let Some(rn) = hidpp_request(dev, queue, dev_idx, name_idx, 0x00, &[], Duration::from_millis(300)) {
                if rn.len() >= 5 && rn[2] == name_idx {
                    let total = (rn[4] as usize).min(64);
                    let mut bytes = Vec::with_capacity(total);
                    let mut off = 0usize;
                    while off < total {
                        let Some(chunk) = hidpp_request(
                            dev,
                            queue,
                            dev_idx,
                            name_idx,
                            0x01,
                            &[off as u8],
                            Duration::from_millis(300),
                        ) else {
                            break;
                        };
                        if chunk.len() < 5 || chunk[2] != name_idx {
                            break;
                        }
                        let take = (total - off).min(chunk.len() - 4).min(16);
                        bytes.extend_from_slice(&chunk[4..4 + take]);
                        off += take;
                    }
                    name = String::from_utf8_lossy(&bytes).trim_matches('\0').trim().to_string();
                }
            }
            if let Some(rt) = hidpp_request(dev, queue, dev_idx, name_idx, 0x02, &[], Duration::from_millis(300)) {
                if rt.len() >= 5 && rt[2] == name_idx {
                    kind = hidpp_device_type(rt[4]);
                }
            }
        }
        let kind = kind.or_else(|| classify_kind(None, None, None, &name))?;

        // Try Unified Battery (0x1004) -> Battery Status (0x1000) -> Battery Voltage (0x1001).
        let reading = if let Some(ub_idx) = hidpp_get_feature(dev, queue, dev_idx, 0x1004) {
            let cap = hidpp_request(dev, queue, dev_idx, ub_idx, 0x00, &[], Duration::from_millis(300));
            let st = hidpp_request(dev, queue, dev_idx, ub_idx, 0x01, &[], Duration::from_millis(300))?;
            if st[2] != ub_idx {
                return None;
            }
            parse_hidpp_unified_battery(cap.as_deref(), &st)
        } else if let Some(bs_idx) = hidpp_get_feature(dev, queue, dev_idx, 0x1000) {
            let st = hidpp_request(dev, queue, dev_idx, bs_idx, 0x00, &[], Duration::from_millis(300))?;
            if st[2] != bs_idx {
                return None;
            }
            parse_hidpp_battery_status(&st)
        } else if let Some(bv_idx) = hidpp_get_feature(dev, queue, dev_idx, 0x1001) {
            let st = hidpp_request(dev, queue, dev_idx, bv_idx, 0x00, &[], Duration::from_millis(300))?;
            if st[2] != bv_idx {
                return None;
            }
            parse_hidpp_battery_voltage(&st)
        } else {
            None
        }?;

        let (percent, state, charging) = reading;
        Some(Peripheral {
            kind,
            name: if name.is_empty() { format!("Logitech {kind}") } else { name },
            percent,
            state: state.to_string(),
            charging,
        })
    }

    pub fn collect_logitech_hidpp() -> Vec<(Option<String>, Peripheral)> {
        let mut out = Vec::new();
        for usage_page in [0xFF00i32, 0xFF43i32] {
            unsafe {
                let mgr = IOHIDManagerCreate(kCFAllocatorDefault, 0);
                if mgr.is_null() {
                    continue;
                }
                let dict = CFDictionaryCreateMutable(
                    kCFAllocatorDefault,
                    0,
                    &kCFTypeDictionaryKeyCallBacks,
                    &kCFTypeDictionaryValueCallBacks,
                );
                let k_vid = cfstr("VendorID");
                let k_page = cfstr("PrimaryUsagePage");
                let v_vid = cfint(LOGITECH_VID);
                let v_page = cfint(usage_page);
                CFDictionarySetValue(dict, k_vid as *const c_void, v_vid as *const c_void);
                CFDictionarySetValue(dict, k_page as *const c_void, v_page as *const c_void);
                IOHIDManagerSetDeviceMatching(mgr, dict as CFDictionaryRef);
                for r in [dict as CFTypeRef, k_vid as CFTypeRef, k_page as CFTypeRef, v_vid as CFTypeRef, v_page as CFTypeRef] {
                    CFRelease(r);
                }

                if IOHIDManagerOpen(mgr, 0) != 0 {
                    CFRelease(mgr as CFTypeRef);
                    continue;
                }
                let set = IOHIDManagerCopyDevices(mgr);
                if !set.is_null() {
                    let count = CFSetGetCount(set);
                    if count > 0 {
                        let mut devs = vec![std::ptr::null::<c_void>(); count as usize];
                        CFSetGetValues(set, devs.as_mut_ptr());
                        let rl = CFRunLoopGetCurrent();
                        for raw_dev in devs {
                            let dev = raw_dev as IOHIDDeviceRef;
                            if dev.is_null() || IOHIDDeviceOpen(dev, 0) != 0 {
                                continue;
                            }
                            let queue = Box::new(std::cell::RefCell::new(Vec::<Vec<u8>>::new()));
                            let mut buf = Box::new([0u8; 64]);
                            IOHIDDeviceRegisterInputReportCallback(
                                dev,
                                buf.as_mut_ptr(),
                                buf.len() as isize,
                                on_hid_report,
                                (&*queue) as *const std::cell::RefCell<Vec<Vec<u8>>> as *mut c_void,
                            );
                            IOHIDDeviceScheduleWithRunLoop(dev, rl, kCFRunLoopDefaultMode);

                            let mut found_on_receiver = false;
                            for slot in 1u8..=6u8 {
                                if let Some(p) = query_hidpp_slot(dev, &queue, slot) {
                                    found_on_receiver = true;
                                    out.push((None, p));
                                }
                            }
                            if !found_on_receiver {
                                if let Some(p) = query_hidpp_slot(dev, &queue, 0xFF) {
                                    out.push((None, p));
                                }
                            }

                            IOHIDDeviceUnscheduleFromRunLoop(dev, rl, kCFRunLoopDefaultMode);
                            IOHIDDeviceClose(dev, 0);
                        }
                    }
                    CFRelease(set as CFTypeRef);
                }
                IOHIDManagerClose(mgr, 0);
                CFRelease(mgr as CFTypeRef);
            }
        }
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_bluetooth_json_for_mouse_keyboard_and_headphones() {
        let json = r#"{
          "SPBluetoothDataType": [{
            "device_connected": [
              {
                "Keychron V2 Max": {
                  "device_address": "D8:19:6B:5E:C2:C5",
                  "device_minorType": "Keyboard",
                  "device_batteryLevelMain": "84%"
                }
              },
              {
                "MX Master 3S": {
                  "device_address": "DD:48:B0:50:D2:C0",
                  "device_minorType": "Mouse",
                  "device_batteryLevelMain": "45%"
                }
              },
              {
                "AirPods Pro": {
                  "device_address": "AA:BB:CC:DD:EE:FF",
                  "device_minorType": "Headphones",
                  "device_batteryLevelLeft": "75%",
                  "device_batteryLevelRight": "80%",
                  "device_batteryLevelCase": "92%"
                }
              },
              {
                "Bose Open Earbuds Ultra": {
                  "device_address": "BC:87:FA:DA:32:D7",
                  "device_minorType": "Headset",
                  "device_batteryLevelMain": "60%"
                }
              },
              {
                "Living Room Speaker": {
                  "device_address": "11:22:33:44:55:66",
                  "device_minorType": "Speaker",
                  "device_batteryLevelMain": "100%"
                }
              }
            ]
          }]
        }"#;
        let merged = merge_peripherals(parse_bluetooth_json(json));
        assert_eq!(merged.len(), 4);
        assert_eq!(merged[0].kind, "mouse");
        assert_eq!(merged[0].percent, 45);
        assert_eq!(merged[1].kind, "keyboard");
        assert_eq!(merged[1].percent, 84);
        assert_eq!(merged[2].kind, "headphones");
        assert_eq!(merged[2].name, "AirPods Pro");
        assert_eq!(merged[2].percent, 75);
        assert_eq!(merged[2].state, "L 75% · R 80% · Case 92%");
        assert_eq!(merged[3].kind, "headphones");
        assert_eq!(merged[3].name, "Bose Open Earbuds Ultra");
        assert_eq!(merged[3].percent, 60);
    }

    #[test]
    fn parses_hidpp_unified_battery_charging_and_fallback_levels() {
        let cap = [0x11, 0x01, 0x08, 0x0b, 0x0f, 0x03, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
        let st = [0x11, 0x01, 0x08, 0x1b, 0x1e, 0x02, 0x01, 0x01, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
        assert_eq!(parse_hidpp_unified_battery(Some(&cap), &st), Some((30, "charging", true)));

        // Without percentage capability, maps level bitmask (0x04 = Good -> 60%).
        let cap_no_pct = [0x11, 0x01, 0x08, 0x0b, 0x0f, 0x01, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
        let st_lvl = [0x11, 0x01, 0x08, 0x1b, 0x00, 0x04, 0x00, 0x00, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
        assert_eq!(parse_hidpp_unified_battery(Some(&cap_no_pct), &st_lvl), Some((60, "discharging", false)));
    }

    #[test]
    fn merges_duplicates_by_address_or_name_preferring_charging_state() {
        let merged = merge_peripherals(vec![
            (
                Some("DD:48:B0:50:D2:C0".into()),
                Peripheral { kind: "mouse", name: "MX Master 3S".into(), percent: 30, state: String::new(), charging: false },
            ),
            (
                None,
                Peripheral { kind: "mouse", name: "MX Master 3S".into(), percent: 30, state: "charging".into(), charging: true },
            ),
        ]);
        assert_eq!(merged.len(), 1);
        assert!(merged[0].charging);
        assert_eq!(merged[0].state, "charging");
    }
}
