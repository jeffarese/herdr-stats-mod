//! How full the startup disk is.
//!
//! On macOS `/` is the small, read-only system volume and user files live on
//! `/System/Volumes/Data`; both share one APFS container with the VM, Preview
//! and Recovery volumes and local snapshots. What fills the disk is the
//! container, so "used" is total minus what is still available, the figure
//! Finder, About This Mac and Activity Monitor-style apps show. Counting only
//! the data volume's own blocks reads 58% on a disk that is 75% full and would
//! still read about 60% when nothing is left. Linux uses `/`, the same way.
//!
//! [`extra_volumes`] lists the other real disks mounted on a Mac, such as an
//! external drive: local, writable, and neither in the startup disk's container
//! nor a disk image.

use std::ffi::CString;
use std::io;
use std::os::unix::ffi::OsStrExt;
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct DiskSample {
    pub total: u64,
    pub used: u64,
    pub available: u64,
}

impl DiskSample {
    /// How full the disk is: everything not available, over its size.
    pub fn used_fraction(&self) -> f32 {
        if self.total == 0 {
            0.0
        } else {
            (1.0 - self.available as f64 / self.total as f64).clamp(0.0, 1.0) as f32
        }
    }
}

pub struct DiskCollector {
    path: PathBuf,
}

impl DiskCollector {
    pub fn new() -> Self {
        Self {
            path: default_path(),
        }
    }

    pub fn sample(&mut self) -> io::Result<DiskSample> {
        sample_path(&self.path)
    }
}

impl Default for DiskCollector {
    fn default() -> Self {
        Self::new()
    }
}

fn default_path() -> PathBuf {
    #[cfg(target_os = "macos")]
    {
        let data = PathBuf::from("/System/Volumes/Data");
        if data.exists() {
            return data;
        }
    }
    PathBuf::from("/")
}

fn sample_path(path: &Path) -> io::Result<DiskSample> {
    let path = CString::new(path.as_os_str().as_bytes())
        .map_err(|_| io::Error::new(io::ErrorKind::InvalidInput, "disk path contains NUL"))?;

    #[cfg(target_os = "macos")]
    {
        // Size and available space are the container's (every APFS volume in
        // it reports the same two). Used is what isn't available.
        let mut attributes = libc::attrlist {
            bitmapcount: libc::ATTR_BIT_MAP_COUNT,
            reserved: 0,
            commonattr: 0,
            volattr: libc::ATTR_VOL_INFO
                | libc::ATTR_VOL_SIZE
                | libc::ATTR_VOL_SPACEFREE
                | libc::ATTR_VOL_SPACEAVAIL,
            dirattr: 0,
            fileattr: 0,
            forkattr: 0,
        };

        // The kernel packs every attribute on a 4-byte boundary, including
        // u64s: length:u32 followed by size, free and available.
        let mut buffer = [0u8; 28];
        // SAFETY: both pointers reference initialized, correctly-sized storage;
        // getattrlist copies at most `buffer.len()` bytes and retains neither.
        if unsafe {
            libc::getattrlist(
                path.as_ptr(),
                &mut attributes as *mut _ as *mut libc::c_void,
                buffer.as_mut_ptr() as *mut libc::c_void,
                buffer.len(),
                0,
            )
        } != 0
        {
            return Err(io::Error::last_os_error());
        }
        let returned = u32::from_ne_bytes(buffer[0..4].try_into().expect("fixed slice")) as usize;
        if returned < buffer.len() {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "filesystem returned incomplete volume usage",
            ));
        }
        let value = |offset: usize| {
            u64::from_ne_bytes(
                buffer[offset..offset + 8]
                    .try_into()
                    .expect("fixed attribute slice"),
            )
        };
        let total = value(4);
        let available = value(20).min(total);
        Ok(DiskSample {
            total,
            used: total - available,
            available,
        })
    }

    #[cfg(not(target_os = "macos"))]
    {
        // SAFETY: `statvfs` initializes the entire output struct on success.
        let mut stats: libc::statvfs = unsafe { std::mem::zeroed() };
        // SAFETY: `path` is NUL-terminated and `stats` points to writable storage of
        // the exact type expected by statvfs.
        if unsafe { libc::statvfs(path.as_ptr(), &mut stats) } != 0 {
            return Err(io::Error::last_os_error());
        }
        Ok(sample_from_blocks(
            stats.f_frsize,
            stats.f_blocks,
            stats.f_bfree,
            stats.f_bavail,
        ))
    }
}

#[cfg(not(target_os = "macos"))]
fn sample_from_blocks(block_size: u64, blocks: u64, _free: u64, available: u64) -> DiskSample {
    // Blocks reserved for root count as used: nobody else can write there.
    let available = available.min(blocks);
    DiskSample {
        total: blocks.saturating_mul(block_size),
        used: (blocks - available).saturating_mul(block_size),
        available: available.saturating_mul(block_size),
    }
}

/// Another disk with files on it, beside the startup disk.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Volume {
    /// The last part of the mount point: `/Volumes/Photos` is `Photos`.
    pub name: String,
    pub mount: String,
    pub sample: DiskSample,
}

#[cfg(not(target_os = "macos"))]
pub fn extra_volumes() -> Vec<Volume> {
    Vec::new()
}

/// The other real disks mounted now, in mount order; one per APFS container.
///
/// The mount table is read without waiting, so a network volume that hangs
/// can't hold up the sampler; only local volumes are then asked for their size.
/// `statfs` asks the file system, not the files, so it needs no privacy grant.
#[cfg(target_os = "macos")]
pub fn extra_volumes() -> Vec<Volume> {
    let mounts = mounts();
    let Some(startup) = mounts.iter().find(|m| m.path == "/").map(|m| whole_disk(&m.device).to_string()) else {
        return Vec::new();
    };
    let mut containers = vec![startup];
    let mut out = Vec::new();
    for m in mounts {
        let whole = whole_disk(&m.device).to_string();
        if !m.is_candidate() || containers.contains(&whole) || is_disk_image(&m.device) {
            continue;
        }
        let Some(sample) = statfs_sample(&m.path) else { continue };
        if m.fs == "apfs" {
            containers.push(whole);
        }
        let name = m.path.rsplit('/').next().unwrap_or(&m.path).to_string();
        out.push(Volume { name, mount: m.path, sample });
    }
    out
}

#[cfg(target_os = "macos")]
struct Mount {
    device: String, // "disk7s1", or what a network volume calls itself
    path: String,
    fs: String,
    flags: u32,
}

#[cfg(target_os = "macos")]
impl Mount {
    fn is_candidate(&self) -> bool {
        let system = ["/System/", "/private/", "/Library/"].iter().any(|p| self.path.starts_with(p));
        self.flags & libc::MNT_LOCAL as u32 != 0
            && self.flags & libc::MNT_RDONLY as u32 == 0
            && self.device.starts_with("disk")
            && self.path != "/"
            && !system
    }
}

/// "disk3" for "disk3s1s1". For APFS that is the container, which its volumes share.
#[cfg(target_os = "macos")]
fn whole_disk(device: &str) -> &str {
    let digits = device.strip_prefix("disk").map_or(0, |rest| rest.bytes().take_while(u8::is_ascii_digit).count());
    if digits == 0 {
        device
    } else {
        &device[.."disk".len() + digits]
    }
}

#[cfg(target_os = "macos")]
fn mounts() -> Vec<Mount> {
    let text = |raw: &[libc::c_char]| {
        let bytes: Vec<u8> = raw.iter().take_while(|c| **c != 0).map(|c| *c as u8).collect();
        String::from_utf8_lossy(&bytes).into_owned()
    };
    // SAFETY: a null buffer asks only for the number of mounts.
    let count = unsafe { libc::getfsstat(std::ptr::null_mut(), 0, libc::MNT_NOWAIT) };
    if count <= 0 {
        return Vec::new();
    }
    // Room for a few more, in case something is mounted between the two calls.
    let mut table: Vec<libc::statfs> = Vec::with_capacity(count as usize + 8);
    let bytes = table.capacity() * std::mem::size_of::<libc::statfs>();
    // SAFETY: the buffer holds `bytes` writable bytes; the kernel fills whole entries and returns how many.
    let filled = unsafe { libc::getfsstat(table.as_mut_ptr(), bytes as libc::c_int, libc::MNT_NOWAIT) };
    if filled <= 0 {
        return Vec::new();
    }
    // SAFETY: the kernel initialized the first `filled` entries, at most the capacity.
    unsafe { table.set_len((filled as usize).min(table.capacity())) };
    table
        .iter()
        .map(|s| Mount {
            device: text(&s.f_mntfromname).trim_start_matches("/dev/").to_string(),
            path: text(&s.f_mntonname),
            fs: text(&s.f_fstypename),
            flags: s.f_flags,
        })
        .collect()
}

#[cfg(target_os = "macos")]
fn statfs_sample(path: &str) -> Option<DiskSample> {
    let path = CString::new(path).ok()?;
    // SAFETY: `statfs` initializes the struct on success; both pointers are valid for the call.
    let mut s: libc::statfs = unsafe { std::mem::zeroed() };
    if unsafe { libc::statfs(path.as_ptr(), &mut s) } != 0 || s.f_blocks == 0 {
        return None;
    }
    let block = u64::from(s.f_bsize);
    let available = s.f_bavail.min(s.f_blocks);
    Some(DiskSample {
        total: s.f_blocks * block,
        used: (s.f_blocks - available) * block,
        available: available * block,
    })
}

/// Whether a device is a mounted disk image (.dmg) rather than a disk.
#[cfg(target_os = "macos")]
fn is_disk_image(device: &str) -> bool {
    use core_foundation_sys::base::{kCFAllocatorDefault, CFAllocatorRef, CFRelease, CFTypeRef};
    use core_foundation_sys::dictionary::{CFDictionaryGetValue, CFDictionaryRef};
    use core_foundation_sys::string::{kCFStringEncodingUTF8, CFStringGetCString, CFStringRef};
    use std::os::raw::{c_char, c_void};

    #[link(name = "DiskArbitration", kind = "framework")]
    extern "C" {
        static kDADiskDescriptionDeviceProtocolKey: CFStringRef;
        fn DASessionCreate(allocator: CFAllocatorRef) -> CFTypeRef;
        fn DADiskCreateFromBSDName(allocator: CFAllocatorRef, session: CFTypeRef, name: *const c_char) -> CFTypeRef;
        fn DADiskCopyDescription(disk: CFTypeRef) -> CFDictionaryRef;
    }

    let Ok(name) = CString::new(device) else { return false };
    let mut protocol = [0 as c_char; 64];
    // SAFETY: every object is checked for null before use and released once; the
    // value from the dictionary is borrowed and read before the dictionary goes.
    unsafe {
        let session = DASessionCreate(kCFAllocatorDefault);
        if session.is_null() {
            return false;
        }
        let disk = DADiskCreateFromBSDName(kCFAllocatorDefault, session, name.as_ptr());
        if !disk.is_null() {
            let about = DADiskCopyDescription(disk);
            if !about.is_null() {
                let value = CFDictionaryGetValue(about, kDADiskDescriptionDeviceProtocolKey as *const c_void);
                if !value.is_null() {
                    CFStringGetCString(value as CFStringRef, protocol.as_mut_ptr(), protocol.len() as _, kCFStringEncodingUTF8);
                }
                CFRelease(about as CFTypeRef);
            }
            CFRelease(disk);
        }
        CFRelease(session);
    }
    let protocol: Vec<u8> = protocol.iter().take_while(|c| **c != 0).map(|c| *c as u8).collect();
    protocol == b"Virtual Interface"
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(target_os = "macos")]
    #[test]
    fn a_volume_belongs_to_its_whole_disk() {
        assert_eq!(whole_disk("disk3s1s1"), "disk3");
        assert_eq!(whole_disk("disk13s1"), "disk13");
        assert_eq!(whole_disk("disk7"), "disk7");
        assert_eq!(whole_disk("localhost:/share"), "localhost:/share");
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn only_writable_local_disks_count_as_extra() {
        let mount = |device: &str, path: &str, flags: i32| Mount { device: device.into(), path: path.into(), fs: "apfs".into(), flags: flags as u32 };
        let local = libc::MNT_LOCAL;
        assert!(mount("disk7s1", "/Users/sam/workspace", local).is_candidate());
        assert!(mount("disk7s1", "/Volumes/Photos", local).is_candidate());
        assert!(!mount("disk4s1", "/Volumes/Installer", local | libc::MNT_RDONLY).is_candidate());
        assert!(!mount("disk3s5", "/System/Volumes/Data", local).is_candidate());
        assert!(!mount("localhost:/share", "/Users/sam/mnt/share", 0).is_candidate());
        assert!(!mount("disk3s1s1", "/", local).is_candidate());
    }

    #[test]
    fn extra_volumes_are_whole_readings() {
        for v in extra_volumes() {
            assert!(!v.name.is_empty() && v.sample.total > 0, "{v:?}");
            assert_eq!(v.sample.used + v.sample.available, v.sample.total);
        }
    }

    #[test]
    fn full_is_whatever_is_not_available() {
        // The M2 Max that showed the bug: 494.4 GB, 123.7 GB available, data volume 286.6 GB.
        let sample = DiskSample {
            total: 494_384_795_648,
            used: 494_384_795_648 - 123_678_658_560,
            available: 123_678_658_560,
        };
        assert!((sample.used_fraction() - 0.75).abs() < 0.005);
    }

    #[test]
    fn the_host_filesystem_can_be_sampled() {
        let sample = DiskCollector::new().sample().expect("sample disk");
        assert!(sample.total > 0);
        assert!(sample.used <= sample.total);
        assert!(sample.available <= sample.total);
        assert_eq!(sample.used + sample.available, sample.total, "used is what isn't available");
    }
}
