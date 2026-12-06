# herdr-stats-sampler.ps1: Windows sampler for the herdr-stats Herdr mod.
#
# Writes one small JSON snapshot per second to <dir>\snapshot.json, matching
# the schema of the Rust sampler (v1): CPU (total + per-core), memory, disk,
# network, NVIDIA GPU + temperature + fan (via nvml.dll when present),
# per-terminal process attribution (via hc), and top processes on demand.
#
# Sensors Windows gives no unprivileged way to read are taken where they already are:
# the CPU's temperature from MSI Afterburner's shared memory while Afterburner runs (it has the
# driver), the system SSD's from the storage reliability counters, and Bluetooth batteries
# (keyboard, mouse, headphones) from the devices' battery property.
#
#   powershell -NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass \
#     -File herdr-stats-sampler.ps1 --dir <folder> [--interval 1000] [--lifetime 540000] [--idle 30000]
#   powershell -NoProfile -ExecutionPolicy Bypass -File herdr-stats-sampler.ps1 --once

$ErrorActionPreference = 'Stop'

$Version = '0.1.2'
$Dir = $null
$IntervalMs = 1000
$LifetimeMs = 540000
$IdleMs = 30000
$HcPath = 'hc'
$UseTerminals = $true
$Once = $false

for ($i = 0; $i -lt $args.Count; $i++) {
    $a = [string]$args[$i]
    switch ($a) {
        '--dir' {
            if ($i + 1 -ge $args.Count) { [Console]::Error.WriteLine('herdr-stats-sampler: --dir needs a value'); exit 2 }
            $Dir = [string]$args[++$i]
        }
        '--interval' {
            if ($i + 1 -ge $args.Count) { [Console]::Error.WriteLine('herdr-stats-sampler: --interval needs a value'); exit 2 }
            $v = 0
            if (-not [int]::TryParse([string]$args[++$i], [ref]$v)) { [Console]::Error.WriteLine('herdr-stats-sampler: --interval is milliseconds'); exit 2 }
            $IntervalMs = [Math]::Max(250, [Math]::Min(60000, $v))
        }
        '--lifetime' {
            if ($i + 1 -ge $args.Count) { [Console]::Error.WriteLine('herdr-stats-sampler: --lifetime needs a value'); exit 2 }
            $v = 0
            if (-not [int]::TryParse([string]$args[++$i], [ref]$v)) { [Console]::Error.WriteLine('herdr-stats-sampler: --lifetime is milliseconds'); exit 2 }
            $LifetimeMs = [Math]::Max(1000, $v)
        }
        '--idle' {
            if ($i + 1 -ge $args.Count) { [Console]::Error.WriteLine('herdr-stats-sampler: --idle needs a value'); exit 2 }
            $v = 0
            if (-not [int]::TryParse([string]$args[++$i], [ref]$v)) { [Console]::Error.WriteLine('herdr-stats-sampler: --idle is milliseconds (0: never)'); exit 2 }
            $IdleMs = [Math]::Max(0, $v)
        }
        '--hc' {
            if ($i + 1 -ge $args.Count) { [Console]::Error.WriteLine('herdr-stats-sampler: --hc needs a value'); exit 2 }
            $HcPath = [string]$args[++$i]
        }
        '--no-terminals' { $UseTerminals = $false }
        '--once' { $Once = $true }
        '--version' { [Console]::Out.WriteLine("herdr-stats-sampler $Version"); exit 0 }
        '-V' { [Console]::Out.WriteLine("herdr-stats-sampler $Version"); exit 0 }
        '--help' {
            [Console]::Out.WriteLine('herdr-stats-sampler.ps1 --dir <folder> [--interval ms] [--lifetime ms] [--idle ms] [--hc path] [--no-terminals]')
            [Console]::Out.WriteLine('herdr-stats-sampler.ps1 --once')
            exit 0
        }
        '-h' {
            [Console]::Out.WriteLine('herdr-stats-sampler.ps1 --dir <folder> [--interval ms] [--lifetime ms] [--idle ms] [--hc path] [--no-terminals]')
            [Console]::Out.WriteLine('herdr-stats-sampler.ps1 --once')
            exit 0
        }
        default {
            [Console]::Error.WriteLine("herdr-stats-sampler: unknown argument $a")
            exit 2
        }
    }
}

if (-not $Once -and [string]::IsNullOrEmpty($Dir)) {
    [Console]::Error.WriteLine('herdr-stats-sampler: --dir is required (or --once)')
    exit 2
}

$CSharp = @'
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.IO.MemoryMappedFiles;
using System.Management;
using System.Net.NetworkInformation;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Web.Script.Serialization;

namespace HerdrStatsWin {
    public static class Native {
        public const int SystemProcessInformation = 5;
        public const int SystemProcessorPerformanceInformation = 8;
        public const uint STATUS_INFO_LENGTH_MISMATCH = 0xC0000004;
        public const uint PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
        public const uint STILL_ACTIVE = 259;
        public const uint MOVEFILE_REPLACE_EXISTING = 0x1;
        public const uint MOVEFILE_WRITE_THROUGH = 0x8;

        [StructLayout(LayoutKind.Sequential)]
        public struct SYSTEM_PROCESSOR_PERFORMANCE_INFORMATION {
            public long IdleTime;
            public long KernelTime;
            public long UserTime;
            public long DpcTime;
            public long InterruptTime;
            public uint InterruptCount;
            public uint Reserved;
        }

        [StructLayout(LayoutKind.Sequential)]
        public struct MEMORYSTATUSEX {
            public uint dwLength;
            public uint dwMemoryLoad;
            public ulong ullTotalPhys;
            public ulong ullAvailPhys;
            public ulong ullTotalPageFile;
            public ulong ullAvailPageFile;
            public ulong ullTotalVirtual;
            public ulong ullAvailVirtual;
            public ulong ullAvailExtendedVirtual;
        }

        [StructLayout(LayoutKind.Sequential)]
        public struct PERFORMANCE_INFORMATION {
            public uint cb;
            public UIntPtr CommitTotal;
            public UIntPtr CommitLimit;
            public UIntPtr CommitPeak;
            public UIntPtr PhysicalTotal;
            public UIntPtr PhysicalAvailable;
            public UIntPtr SystemCache;
            public UIntPtr KernelTotal;
            public UIntPtr KernelPaged;
            public UIntPtr KernelNonpaged;
            public UIntPtr PageSize;
            public uint HandleCount;
            public uint ProcessCount;
            public uint ThreadCount;
        }

        [StructLayout(LayoutKind.Sequential)]
        public struct UNICODE_STRING {
            public ushort Length;
            public ushort MaximumLength;
            public IntPtr Buffer;
        }

        [StructLayout(LayoutKind.Sequential)]
        public struct SYSTEM_PROCESS_INFORMATION {
            public uint NextEntryOffset;
            public uint NumberOfThreads;
            public long WorkingSetPrivateSize;
            public uint HardFaultCount;
            public uint NumberOfThreadsHighWatermark;
            public ulong CycleTime;
            public long CreateTime;
            public long UserTime;
            public long KernelTime;
            public UNICODE_STRING ImageName;
            public int BasePriority;
            public IntPtr UniqueProcessId;
            public IntPtr InheritedFromUniqueProcessId;
            public uint HandleCount;
            public uint SessionId;
            public UIntPtr UniqueProcessKey;
            public UIntPtr PeakVirtualSize;
            public UIntPtr VirtualSize;
            public uint PageFaultCount;
            public UIntPtr PeakWorkingSetSize;
            public UIntPtr WorkingSetSize;
        }

        [DllImport("ntdll.dll")]
        public static extern uint NtQuerySystemInformation(int infoClass, IntPtr buffer, int length, out int returnLength);

        [DllImport("kernel32.dll", SetLastError = true)]
        [return: MarshalAs(UnmanagedType.Bool)]
        public static extern bool GlobalMemoryStatusEx(ref MEMORYSTATUSEX lpBuffer);

        [DllImport("psapi.dll", SetLastError = true)]
        [return: MarshalAs(UnmanagedType.Bool)]
        public static extern bool GetPerformanceInfo(out PERFORMANCE_INFORMATION pPerformanceInformation, uint cb);

        [DllImport("kernel32.dll")]
        public static extern ulong GetTickCount64();

        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern IntPtr OpenProcess(uint dwDesiredAccess, [MarshalAs(UnmanagedType.Bool)] bool bInheritHandle, int dwProcessId);

        [DllImport("kernel32.dll", SetLastError = true)]
        [return: MarshalAs(UnmanagedType.Bool)]
        public static extern bool GetExitCodeProcess(IntPtr hProcess, out uint lpExitCode);

        [DllImport("kernel32.dll", SetLastError = true)]
        [return: MarshalAs(UnmanagedType.Bool)]
        public static extern bool CloseHandle(IntPtr hObject);

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        [return: MarshalAs(UnmanagedType.Bool)]
        public static extern bool MoveFileExW(string lpExistingFileName, string lpNewFileName, uint dwFlags);

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        public static extern IntPtr LoadLibraryW(string lpLibFileName);

        [DllImport("kernel32.dll", CharSet = CharSet.Ansi, SetLastError = true)]
        public static extern IntPtr GetProcAddress(IntPtr hModule, string procName);

        public const uint IOCTL_STORAGE_QUERY_PROPERTY = 0x2D1400;
        public const uint IOCTL_STORAGE_GET_DEVICE_NUMBER = 0x2D1080;
        public const int StorageDeviceTemperatureProperty = 52;

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        public static extern IntPtr CreateFileW(string name, uint access, uint share, IntPtr security, uint disposition, uint flags, IntPtr template);

        [DllImport("kernel32.dll", SetLastError = true)]
        [return: MarshalAs(UnmanagedType.Bool)]
        public static extern bool DeviceIoControl(IntPtr device, uint code, byte[] inBuf, int inSize, byte[] outBuf, int outSize, out int returned, IntPtr overlapped);
    }

    public sealed class NvmlReader {
        [StructLayout(LayoutKind.Sequential)]
        private struct NvmlUtilization {
            public uint gpu;
            public uint memory;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct NvmlMemory {
            public ulong total;
            public ulong free;
            public ulong used;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct NvmlFanSpeedInfo {
            public uint version;
            public uint fan;
            public uint speed;
        }

        [UnmanagedFunctionPointer(CallingConvention.Cdecl)]
        private delegate int InitFn();
        [UnmanagedFunctionPointer(CallingConvention.Cdecl)]
        private delegate int CountFn(out uint count);
        [UnmanagedFunctionPointer(CallingConvention.Cdecl)]
        private delegate int HandleFn(uint index, out IntPtr device);
        [UnmanagedFunctionPointer(CallingConvention.Cdecl)]
        private delegate int UtilFn(IntPtr device, out NvmlUtilization util);
        [UnmanagedFunctionPointer(CallingConvention.Cdecl)]
        private delegate int MemFn(IntPtr device, out NvmlMemory mem);
        [UnmanagedFunctionPointer(CallingConvention.Cdecl)]
        private delegate int TempFn(IntPtr device, uint sensorType, out uint temp);
        [UnmanagedFunctionPointer(CallingConvention.Cdecl)]
        private delegate int FanPctFn(IntPtr device, out uint speed);
        [UnmanagedFunctionPointer(CallingConvention.Cdecl)]
        private delegate int FanRpmFn(IntPtr device, ref NvmlFanSpeedInfo info);

        private readonly bool _available;
        private readonly IntPtr[] _devices;
        private readonly UtilFn _util;
        private readonly MemFn _mem;
        private readonly TempFn _temp;
        private readonly FanPctFn _fanPct;
        private readonly FanRpmFn _fanRpm;

        public NvmlReader() {
            try {
                IntPtr lib = Native.LoadLibraryW("nvml.dll");
                if (lib == IntPtr.Zero) {
                    string alt = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), "NVIDIA Corporation", "NVSMI", "nvml.dll");
                    if (File.Exists(alt)) lib = Native.LoadLibraryW(alt);
                }
                if (lib == IntPtr.Zero) return;
                InitFn init = GetFn<InitFn>(lib, "nvmlInit_v2");
                CountFn countFn = GetFn<CountFn>(lib, "nvmlDeviceGetCount_v2");
                HandleFn handleFn = GetFn<HandleFn>(lib, "nvmlDeviceGetHandleByIndex_v2");
                _util = GetFn<UtilFn>(lib, "nvmlDeviceGetUtilizationRates");
                _mem = GetFn<MemFn>(lib, "nvmlDeviceGetMemoryInfo");
                _temp = GetFn<TempFn>(lib, "nvmlDeviceGetTemperature");
                _fanPct = GetFn<FanPctFn>(lib, "nvmlDeviceGetFanSpeed");
                _fanRpm = GetFn<FanRpmFn>(lib, "nvmlDeviceGetFanSpeedRPM");
                if (init == null || countFn == null || handleFn == null || _util == null) return;
                if (init() != 0) return;
                uint count;
                if (countFn(out count) != 0 || count == 0) return;
                List<IntPtr> list = new List<IntPtr>();
                for (uint i = 0; i < count; i++) {
                    IntPtr dev;
                    if (handleFn(i, out dev) == 0 && dev != IntPtr.Zero) list.Add(dev);
                }
                if (list.Count == 0) return;
                _devices = list.ToArray();
                _available = true;
            } catch {
                _available = false;
            }
        }

        private static T GetFn<T>(IntPtr lib, string name) where T : class {
            IntPtr p = Native.GetProcAddress(lib, name);
            if (p == IntPtr.Zero) return null;
            return Marshal.GetDelegateForFunctionPointer(p, typeof(T)) as T;
        }

        public bool Available { get { return _available; } }

        public bool Sample(out double busy, out ulong? memoryUsed, out double? tempC, out List<double[]> fans) {
            busy = 0;
            memoryUsed = null;
            tempC = null;
            fans = new List<double[]>();
            if (!_available) return false;

            bool gotAny = false;
            double maxBusy = 0;
            ulong totalMem = 0;
            bool gotMem = false;
            double maxTemp = -1;

            for (int i = 0; i < _devices.Length; i++) {
                IntPtr dev = _devices[i];
                NvmlUtilization u;
                if (_util(dev, out u) == 0) {
                    gotAny = true;
                    double b = Math.Max(0.0, Math.Min(1.0, u.gpu / 100.0));
                    if (b > maxBusy) maxBusy = b;
                }
                if (_mem != null) {
                    NvmlMemory m;
                    if (_mem(dev, out m) == 0) {
                        totalMem += m.used;
                        gotMem = true;
                    }
                }
                if (_temp != null) {
                    uint t;
                    if (_temp(dev, 0, out t) == 0 && t > 0 && t < 150) {
                        if (t > maxTemp) maxTemp = t;
                    }
                }
                double frac = 0;
                bool hasPct = false;
                if (_fanPct != null) {
                    uint pct;
                    if (_fanPct(dev, out pct) == 0 && pct <= 100) {
                        frac = pct / 100.0;
                        hasPct = true;
                    }
                }
                if (_fanRpm != null) {
                    NvmlFanSpeedInfo info = new NvmlFanSpeedInfo();
                    info.version = (1u << 24) | (uint)Marshal.SizeOf(typeof(NvmlFanSpeedInfo));
                    info.fan = 0;
                    if (_fanRpm(dev, ref info) == 0) {
                        fans.Add(new double[] { info.speed, hasPct ? frac : 0.0 });
                    }
                }
            }

            if (!gotAny) return false;
            busy = maxBusy;
            if (gotMem) memoryUsed = totalMem;
            if (maxTemp > 0) tempC = maxTemp;
            return true;
        }
    }

    // MSI Afterburner's monitoring shared memory (MAHM 2.0): one entry per reading, each with a
    // source id. 0x80 is the CPU's temperature, one entry per core plus maybe an overall one.
    public sealed class AfterburnerReader {
        private const uint SIGNATURE = 0x4D41484D; // "MAHM"
        private const uint SRC_CPU_TEMPERATURE = 0x80;

        public bool ReadCpuTemp(out double? max, out double? avg) {
            max = null;
            avg = null;
            try {
                using (MemoryMappedFile mmf = MemoryMappedFile.OpenExisting("MAHMSharedMemory", MemoryMappedFileRights.Read))
                using (MemoryMappedViewAccessor v = mmf.CreateViewAccessor(0, 0, MemoryMappedFileAccess.Read)) {
                    if (v.ReadUInt32(0) != SIGNATURE || v.ReadUInt32(4) < 0x20000) return false;
                    uint header = v.ReadUInt32(8);
                    uint count = v.ReadUInt32(12);
                    uint size = v.ReadUInt32(16);
                    int stamp = v.ReadInt32(20);
                    // Afterburner rewrites the time with every poll; an old one means it stopped polling.
                    long nowUnix = (long)(DateTime.UtcNow - new DateTime(1970, 1, 1, 0, 0, 0, DateTimeKind.Utc)).TotalSeconds;
                    if (stamp > 0 && Math.Abs(nowUnix - stamp) > 30) return false;
                    if (size < 1324 || count > 4096) return false;
                    double hottest = double.MinValue;
                    double sum = 0;
                    int n = 0;
                    for (uint i = 0; i < count; i++) {
                        long o = header + (long)i * size;
                        if (v.ReadUInt32(o + 1320) != SRC_CPU_TEMPERATURE) continue;
                        double t = v.ReadSingle(o + 1300);
                        if (double.IsNaN(t) || t <= 0 || t >= 150) continue;
                        if (t > hottest) hottest = t;
                        sum += t;
                        n++;
                    }
                    if (n == 0) return false;
                    max = hottest;
                    // Afterburner gives every core the package's reading; an average equal to the
                    // hottest says nothing more, so it is left out.
                    avg = hottest - sum / n >= 0.5 ? (double?)(sum / n) : null;
                    return true;
                }
            } catch {
                return false;
            }
        }
    }

    public sealed class Peripheral {
        public string Kind;
        public string Name;
        public int Percent;
    }

    // Slow readings, refreshed on a thread of their own: WMI takes a few hundred milliseconds.
    public sealed class SlowSensors {
        private const string BatteryKey = "{104EA319-6EE2-4701-BD47-8DDBF425BBE5} 2"; // DEVPKEY_Bluetooth_Battery
        private static readonly Regex Keyboard = new Regex(@"keyboard|keychron|\bkeys\b|\bkbd\b", RegexOptions.IgnoreCase);
        private static readonly Regex Mouse = new Regex(@"mouse|mx master|mx anywhere|trackball|trackpad", RegexOptions.IgnoreCase);
        private static readonly Regex Headphones = new Regex(@"headphone|headset|airpods|buds|earbuds|wh-1000|wf-1000|bose|jabra|beats|pods", RegexOptions.IgnoreCase);

        private readonly object _lock = new object();
        private double? _ssd;
        private List<Peripheral> _peripherals = new List<Peripheral>();
        private int _systemDisk = -2; // -2: not looked up yet, -1: unknown
        private volatile bool _stop;

        public void Start() {
            Thread t = new Thread(Run);
            t.IsBackground = true;
            t.Start();
        }

        public void Stop() { _stop = true; }

        public double? Ssd { get { lock (_lock) return _ssd; } }

        public List<Peripheral> Peripherals { get { lock (_lock) return new List<Peripheral>(_peripherals); } }

        private void Run() {
            bool batteryRead = false;
            long lastBattery = 0;
            while (!_stop) {
                double? ssd = ReadSsd();
                lock (_lock) _ssd = ssd;
                long now = (long)Native.GetTickCount64();
                if (!batteryRead || now - lastBattery >= 60000) {
                    batteryRead = true;
                    lastBattery = now;
                    List<Peripheral> list = ReadBatteries();
                    lock (_lock) _peripherals = list;
                }
                for (int s = 0; s < 120 && !_stop; s++) Thread.Sleep(250);
            }
        }

        // Opens a device with no access rights: enough for the storage queries below, and allowed
        // without elevation. Returns IntPtr.Zero when it can't.
        private static IntPtr OpenDevice(string path) {
            IntPtr h = Native.CreateFileW(path, 0, 3 /* share read+write */, IntPtr.Zero, 3 /* OPEN_EXISTING */, 0, IntPtr.Zero);
            return h == new IntPtr(-1) ? IntPtr.Zero : h;
        }

        private int SystemDisk() {
            if (_systemDisk != -2) return _systemDisk;
            _systemDisk = -1;
            try {
                string drive = Path.GetPathRoot(Environment.SystemDirectory).TrimEnd('\\');
                IntPtr h = OpenDevice("\\\\.\\" + drive);
                if (h != IntPtr.Zero) {
                    try {
                        byte[] outBuf = new byte[12];
                        int got;
                        if (Native.DeviceIoControl(h, Native.IOCTL_STORAGE_GET_DEVICE_NUMBER, null, 0, outBuf, outBuf.Length, out got, IntPtr.Zero) && got >= 8) {
                            _systemDisk = BitConverter.ToInt32(outBuf, 4);
                            return _systemDisk;
                        }
                    } finally {
                        Native.CloseHandle(h);
                    }
                }
            } catch { }
            try {
                string drive = Path.GetPathRoot(Environment.SystemDirectory).TrimEnd('\\');
                string wql = "ASSOCIATORS OF {Win32_LogicalDisk.DeviceID='" + drive + "'} WHERE AssocClass=Win32_LogicalDiskToPartition";
                using (ManagementObjectSearcher q = new ManagementObjectSearcher("root\\cimv2", wql)) {
                    foreach (ManagementBaseObject o in q.Get()) {
                        _systemDisk = Convert.ToInt32(o["DiskIndex"], CultureInfo.InvariantCulture);
                        break;
                    }
                }
            } catch { }
            return _systemDisk;
        }

        // The disk's own temperature report (NVMe, and SATA drives whose driver passes it on).
        private static double? DiskTemperature(int disk) {
            IntPtr h = OpenDevice("\\\\.\\PhysicalDrive" + disk.ToString(CultureInfo.InvariantCulture));
            if (h == IntPtr.Zero) return null;
            try {
                byte[] query = new byte[12];
                BitConverter.GetBytes(Native.StorageDeviceTemperatureProperty).CopyTo(query, 0);
                byte[] outBuf = new byte[512];
                int got;
                if (!Native.DeviceIoControl(h, Native.IOCTL_STORAGE_QUERY_PROPERTY, query, query.Length, outBuf, outBuf.Length, out got, IntPtr.Zero)) return null;
                if (got < 28 || BitConverter.ToUInt16(outBuf, 12) == 0) return null;
                double t = BitConverter.ToInt16(outBuf, 26); // TemperatureInfo[0].Temperature, Celsius
                return t > 0 && t < 150 ? (double?)t : null;
            } finally {
                Native.CloseHandle(h);
            }
        }

        // The system disk's temperature: asked of the disk itself, which needs no elevation; else
        // the storage reliability counters, which do (and then the hottest disk if the system
        // disk can't be told).
        private double? ReadSsd() {
            int systemDisk = SystemDisk();
            if (systemDisk >= 0) {
                double? own = DiskTemperature(systemDisk);
                if (own.HasValue) return own;
            }
            try {
                int system = SystemDisk();
                double? hottest = null;
                double? sys = null;
                using (ManagementObjectSearcher q = new ManagementObjectSearcher("root\\Microsoft\\Windows\\Storage", "SELECT * FROM MSFT_PhysicalDisk")) {
                    foreach (ManagementObject d in q.Get()) {
                        int id;
                        int.TryParse(Convert.ToString(d["DeviceId"], CultureInfo.InvariantCulture), out id);
                        foreach (ManagementBaseObject r in d.GetRelated("MSFT_StorageReliabilityCounter")) {
                            object raw = r["Temperature"];
                            if (raw == null) continue;
                            double t = Convert.ToDouble(raw, CultureInfo.InvariantCulture);
                            if (t <= 0 || t >= 150) continue;
                            if (!hottest.HasValue || t > hottest.Value) hottest = t;
                            if (id == system) sys = t;
                        }
                    }
                }
                return sys ?? hottest;
            } catch {
                return null;
            }
        }

        private static List<Peripheral> ReadBatteries() {
            List<Peripheral> list = new List<Peripheral>();
            try {
                using (ManagementObjectSearcher q = new ManagementObjectSearcher("root\\cimv2", "SELECT * FROM Win32_PnPEntity WHERE PNPClass = 'Bluetooth' AND Present = TRUE")) {
                    foreach (ManagementObject d in q.Get()) {
                        string name = Convert.ToString(d["Name"], CultureInfo.InvariantCulture) ?? "";
                        string kind = Keyboard.IsMatch(name) ? "keyboard" : Mouse.IsMatch(name) ? "mouse" : Headphones.IsMatch(name) ? "headphones" : null;
                        if (kind == null) continue;
                        try {
                            ManagementBaseObject input = d.GetMethodParameters("GetDeviceProperties");
                            input["devicePropertyKeys"] = new string[] { BatteryKey };
                            ManagementBaseObject output = d.InvokeMethod("GetDeviceProperties", input, null);
                            ManagementBaseObject[] props = output["deviceProperties"] as ManagementBaseObject[];
                            if (props == null) continue;
                            foreach (ManagementBaseObject p in props) {
                                object data = p["Data"];
                                if (data == null) continue;
                                int pct = Convert.ToInt32(data, CultureInfo.InvariantCulture);
                                if (pct < 0 || pct > 100) continue;
                                Peripheral item = new Peripheral();
                                item.Kind = kind;
                                item.Name = name;
                                item.Percent = pct;
                                list.Add(item);
                            }
                        } catch { }
                    }
                }
            } catch { }
            return list;
        }
    }

    public sealed class ProcEntry {
        public int Pid;
        public int Ppid;
        public string Name;
        public long Cpu100Ns;
        public ulong Rss;
    }

    public sealed class TermUsage {
        public string Address;
        public double Cpu;
        public ulong Rss;
        public int Count;
        public string Top;
    }

    public sealed class TopRow {
        public int Pid;
        public string Name;
        public double Cpu;
        public ulong Rss;
    }

    public sealed class Sampler {
        private const int HISTORY = 180;
        private static readonly CultureInfo Inv = CultureInfo.InvariantCulture;
        private static readonly Regex VirtualNic = new Regex(
            @"(loopback|vethernet|hyper-v|wsl|tailscale|wireguard|wintun|zerotier|tap-windows|teredo|isatap|bluetooth|npcap|virtualbox|vmware|pseudo-interface)",
            RegexOptions.IgnoreCase | RegexOptions.Compiled);

        private readonly string _version;
        private readonly string _host;
        private readonly NvmlReader _nvml;
        private readonly AfterburnerReader _afterburner = new AfterburnerReader();
        private readonly SlowSensors _slow = new SlowSensors();
        private double? _cpuTemp;
        private double? _cpuTempAvg;
        private readonly Queue<double> _histCpu = new Queue<double>();
        private readonly Queue<double> _histMem = new Queue<double>();
        private readonly Queue<double> _histGpu = new Queue<double>();
        private readonly Queue<double> _histRx = new Queue<double>();
        private readonly Queue<double> _histTx = new Queue<double>();

        private long[] _prevIdle;
        private long[] _prevKernel;
        private long[] _prevUser;

        private bool _hasNet;
        private long _prevRx;
        private long _prevTx;
        private long _prevNetTick;

        private long _lastDiskTick = -100000;
        private ulong _diskTotal;
        private ulong _diskUsed;
        private ulong _diskAvail;
        private bool _hasDisk;

        private long _lastSlowTick = -100000;
        private double? _gpuTemp;
        private List<double[]> _fans = new List<double[]>();

        private long _lastAttrTick = -100000;
        private readonly Dictionary<int, long> _prevProcCpu = new Dictionary<int, long>();
        private long _prevProcWallNs;
        private List<TermUsage> _terms;
        private List<TopRow> _top;

        private readonly object _termLock = new object();
        private Dictionary<string, int> _terminalPids;
        private bool _hcFailed;
        private volatile bool _stopWatcher;
        private Thread _watcherThread;

        private long _seq;
        private readonly long _startedMs;
        private readonly int _myPid;

        public Sampler(string version, string resumePath, bool useTerminals, string hcPath) {
            _version = version;
            _myPid = Process.GetCurrentProcess().Id;
            _startedMs = NowMs();
            string envHost = Environment.GetEnvironmentVariable("HERDR_STATS_HOST");
            _host = !string.IsNullOrEmpty(envHost) ? envHost : Environment.MachineName;
            _nvml = new NvmlReader();
            _slow.Start();

            if (!string.IsNullOrEmpty(resumePath)) {
                ResumeHistory(resumePath);
            }

            // Seed rate counters so the first published tick has real deltas.
            double dummyTotal, dummyMax;
            SampleCpu(out dummyTotal, out dummyMax);
            double dummyRx, dummyTx;
            SampleNet(out dummyRx, out dummyTx);
            SeedProcs();

            if (useTerminals) {
                string resolvedHc = ResolveHc(hcPath);
                _watcherThread = new Thread(delegate() { WatchTerminals(resolvedHc); });
                _watcherThread.IsBackground = true;
                _watcherThread.Start();
            }
        }

        public void Stop() {
            _stopWatcher = true;
            _slow.Stop();
        }

        public static long NowMs() {
            return (long)(DateTime.UtcNow - new DateTime(1970, 1, 1, 0, 0, 0, DateTimeKind.Utc)).TotalMilliseconds;
        }

        private static string ResolveHc(string hcPath) {
            if (!string.IsNullOrEmpty(hcPath) && hcPath != "hc") return hcPath;
            string local = Path.Combine(
                Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                "Programs", "herdr-core", "hc.exe");
            if (File.Exists(local)) return local;
            return "hc";
        }

        private void ResumeHistory(string path) {
            try {
                if (!File.Exists(path)) return;
                string text = File.ReadAllText(path, Encoding.UTF8);
                JavaScriptSerializer js = new JavaScriptSerializer();
                js.MaxJsonLength = 4 * 1024 * 1024;
                Dictionary<string, object> obj = js.DeserializeObject(text) as Dictionary<string, object>;
                if (obj == null || !obj.ContainsKey("t") || !obj.ContainsKey("hist")) return;
                long t = Convert.ToInt64(obj["t"], Inv);
                long now = NowMs();
                if (t <= 0 || now - t > 60000 || t > now + 5000) return;
                Dictionary<string, object> hist = obj["hist"] as Dictionary<string, object>;
                if (hist == null) return;
                LoadSeries(hist, "cpu", _histCpu);
                LoadSeries(hist, "mem", _histMem);
                LoadSeries(hist, "gpu", _histGpu);
                LoadSeries(hist, "rx", _histRx);
                LoadSeries(hist, "tx", _histTx);
            } catch {
                // Start fresh on torn or unreadable snapshot.
            }
        }

        private static void LoadSeries(Dictionary<string, object> hist, string key, Queue<double> q) {
            if (!hist.ContainsKey(key)) return;
            object[] arr = hist[key] as object[];
            if (arr == null) return;
            int start = Math.Max(0, arr.Length - HISTORY);
            for (int i = start; i < arr.Length; i++) {
                try {
                    double v = Convert.ToDouble(arr[i], Inv);
                    if (!double.IsNaN(v) && !double.IsInfinity(v)) PushHist(q, v);
                } catch { }
            }
        }

        private static void PushHist(Queue<double> q, double val) {
            if (q.Count >= HISTORY) q.Dequeue();
            q.Enqueue(val);
        }

        private double[] SampleCpu(out double totalBusy, out double maxBusy) {
            totalBusy = 0;
            maxBusy = 0;
            int n = Environment.ProcessorCount;
            if (n <= 0) return new double[0];
            int structSize = Marshal.SizeOf(typeof(Native.SYSTEM_PROCESSOR_PERFORMANCE_INFORMATION));
            int bufSize = structSize * n;
            IntPtr buf = Marshal.AllocHGlobal(bufSize);
            try {
                int retLen;
                uint st = Native.NtQuerySystemInformation(Native.SystemProcessorPerformanceInformation, buf, bufSize, out retLen);
                if (st != 0) return new double[0];
                int count = retLen / structSize;
                long[] idle = new long[count];
                long[] kernel = new long[count];
                long[] user = new long[count];
                for (int i = 0; i < count; i++) {
                    IntPtr ptr = new IntPtr(buf.ToInt64() + (long)i * structSize);
                    Native.SYSTEM_PROCESSOR_PERFORMANCE_INFORMATION info =
                        (Native.SYSTEM_PROCESSOR_PERFORMANCE_INFORMATION)Marshal.PtrToStructure(ptr, typeof(Native.SYSTEM_PROCESSOR_PERFORMANCE_INFORMATION));
                    idle[i] = info.IdleTime;
                    kernel[i] = info.KernelTime;
                    user[i] = info.UserTime;
                }
                double[] cores = new double[count];
                if (_prevIdle != null && _prevIdle.Length == count) {
                    double sum = 0;
                    for (int i = 0; i < count; i++) {
                        long dIdle = idle[i] - _prevIdle[i];
                        long dKernel = kernel[i] - _prevKernel[i];
                        long dUser = user[i] - _prevUser[i];
                        long dTotal = dKernel + dUser;
                        double busy = 0;
                        if (dTotal > 0) {
                            busy = (double)(dTotal - dIdle) / (double)dTotal;
                            if (busy < 0) busy = 0;
                            if (busy > 1) busy = 1;
                        }
                        cores[i] = busy;
                        sum += busy;
                        if (busy > maxBusy) maxBusy = busy;
                    }
                    totalBusy = count > 0 ? sum / count : 0;
                }
                _prevIdle = idle;
                _prevKernel = kernel;
                _prevUser = user;
                return cores;
            } finally {
                Marshal.FreeHGlobal(buf);
            }
        }

        private bool SampleMem(out ulong total, out ulong used, out ulong wired, out ulong swap, out double pressure) {
            total = 0; used = 0; wired = 0; swap = 0; pressure = 0;
            Native.MEMORYSTATUSEX ms = new Native.MEMORYSTATUSEX();
            ms.dwLength = (uint)Marshal.SizeOf(typeof(Native.MEMORYSTATUSEX));
            if (!Native.GlobalMemoryStatusEx(ref ms) || ms.ullTotalPhys == 0) return false;
            total = ms.ullTotalPhys;
            used = ms.ullTotalPhys >= ms.ullAvailPhys ? (ms.ullTotalPhys - ms.ullAvailPhys) : 0;
            pressure = Math.Max(0.0, Math.Min(1.0, ms.dwMemoryLoad / 100.0));

            Native.PERFORMANCE_INFORMATION pi;
            if (Native.GetPerformanceInfo(out pi, (uint)Marshal.SizeOf(typeof(Native.PERFORMANCE_INFORMATION)))) {
                ulong pageSize = pi.PageSize.ToUInt64();
                wired = pi.KernelNonpaged.ToUInt64() * pageSize;
                ulong commitBytes = pi.CommitTotal.ToUInt64() * pageSize;
                swap = commitBytes > used ? (commitBytes - used) : 0;
            }
            return true;
        }

        private void SampleDisk() {
            try {
                string root = Path.GetPathRoot(Environment.SystemDirectory);
                if (string.IsNullOrEmpty(root)) root = "C:\\";
                DriveInfo di = new DriveInfo(root);
                if (di.IsReady && di.TotalSize > 0) {
                    _diskTotal = (ulong)di.TotalSize;
                    _diskAvail = (ulong)Math.Max(0L, di.AvailableFreeSpace);
                    _diskUsed = _diskTotal >= _diskAvail ? (_diskTotal - _diskAvail) : 0;
                    _hasDisk = true;
                }
            } catch { }
        }

        private void SampleNet(out double rxRate, out double txRate) {
            rxRate = 0;
            txRate = 0;
            long rx = 0;
            long tx = 0;
            try {
                NetworkInterface[] nics = NetworkInterface.GetAllNetworkInterfaces();
                for (int i = 0; i < nics.Length; i++) {
                    NetworkInterface nic = nics[i];
                    if (nic.OperationalStatus != OperationalStatus.Up) continue;
                    if (nic.NetworkInterfaceType == NetworkInterfaceType.Loopback || nic.NetworkInterfaceType == NetworkInterfaceType.Tunnel) continue;
                    if (VirtualNic.IsMatch(nic.Name) || VirtualNic.IsMatch(nic.Description)) continue;
                    try {
                        IPv4InterfaceStatistics st = nic.GetIPv4Statistics();
                        rx += st.BytesReceived;
                        tx += st.BytesSent;
                    } catch { }
                }
            } catch { }
            long now = (long)Native.GetTickCount64();
            if (_hasNet && now > _prevNetTick) {
                double secs = Math.Max(0.001, (now - _prevNetTick) / 1000.0);
                if (rx >= _prevRx) rxRate = (rx - _prevRx) / secs;
                if (tx >= _prevTx) txRate = (tx - _prevTx) / secs;
            }
            _prevRx = rx;
            _prevTx = tx;
            _prevNetTick = now;
            _hasNet = true;
        }

        public static List<ProcEntry> ListProcesses() {
            List<ProcEntry> result = new List<ProcEntry>();
            int bufSize = 512 * 1024;
            IntPtr buf = IntPtr.Zero;
            try {
                for (int attempt = 0; attempt < 6; attempt++) {
                    buf = Marshal.AllocHGlobal(bufSize);
                    int retLen;
                    uint st = Native.NtQuerySystemInformation(Native.SystemProcessInformation, buf, bufSize, out retLen);
                    if (st == 0) {
                        long offset = 0;
                        while (true) {
                            IntPtr ptr = new IntPtr(buf.ToInt64() + offset);
                            Native.SYSTEM_PROCESS_INFORMATION spi =
                                (Native.SYSTEM_PROCESS_INFORMATION)Marshal.PtrToStructure(ptr, typeof(Native.SYSTEM_PROCESS_INFORMATION));
                            int pid = spi.UniqueProcessId.ToInt32();
                            int ppid = spi.InheritedFromUniqueProcessId.ToInt32();
                            string name = "";
                            if (spi.ImageName.Buffer != IntPtr.Zero && spi.ImageName.Length > 0) {
                                name = Marshal.PtrToStringUni(spi.ImageName.Buffer, spi.ImageName.Length / 2);
                                if (name.EndsWith(".exe", StringComparison.OrdinalIgnoreCase)) {
                                    name = name.Substring(0, name.Length - 4);
                                }
                            }
                            ProcEntry e = new ProcEntry();
                            e.Pid = pid;
                            e.Ppid = ppid;
                            e.Name = name;
                            e.Cpu100Ns = spi.KernelTime + spi.UserTime;
                            e.Rss = spi.WorkingSetSize.ToUInt64();
                            result.Add(e);
                            if (spi.NextEntryOffset == 0) break;
                            offset += spi.NextEntryOffset;
                        }
                        break;
                    }
                    Marshal.FreeHGlobal(buf);
                    buf = IntPtr.Zero;
                    if (st == Native.STATUS_INFO_LENGTH_MISMATCH) {
                        bufSize = Math.Max(bufSize * 2, retLen + 65536);
                    } else {
                        break;
                    }
                }
            } finally {
                if (buf != IntPtr.Zero) Marshal.FreeHGlobal(buf);
            }
            return result;
        }

        private void SeedProcs() {
            List<ProcEntry> procs = ListProcesses();
            _prevProcCpu.Clear();
            for (int i = 0; i < procs.Count; i++) {
                _prevProcCpu[procs[i].Pid] = procs[i].Cpu100Ns;
            }
            _prevProcWallNs = Stopwatch.GetTimestamp();
        }

        private void SampleAttribution(bool wantDetail) {
            Dictionary<string, int> termPids = null;
            bool failed;
            lock (_termLock) {
                failed = _hcFailed;
                if (_terminalPids != null) termPids = new Dictionary<string, int>(_terminalPids);
            }
            if (failed) _terms = null;
            if (termPids == null && !wantDetail) return;

            List<ProcEntry> procs = ListProcesses();
            long nowStamp = Stopwatch.GetTimestamp();
            double wallSecs = (double)(nowStamp - _prevProcWallNs) / (double)Stopwatch.Frequency;
            if (wallSecs < 0.05) wallSecs = 0.05;

            Dictionary<int, double> cpuByPid = new Dictionary<int, double>(procs.Count);
            Dictionary<int, ProcEntry> byPid = new Dictionary<int, ProcEntry>(procs.Count);
            Dictionary<int, List<int>> children = new Dictionary<int, List<int>>();

            for (int i = 0; i < procs.Count; i++) {
                ProcEntry p = procs[i];
                byPid[p.Pid] = p;
                long prev;
                double cores = 0;
                if (_prevProcCpu.TryGetValue(p.Pid, out prev) && p.Cpu100Ns >= prev) {
                    double cpuSecs = (p.Cpu100Ns - prev) / 1e7;
                    cores = cpuSecs / wallSecs;
                    if (cores < 0) cores = 0;
                }
                cpuByPid[p.Pid] = cores;
                if (p.Pid > 0 && p.Ppid > 0 && p.Ppid != p.Pid) {
                    List<int> list;
                    if (!children.TryGetValue(p.Ppid, out list)) {
                        list = new List<int>();
                        children[p.Ppid] = list;
                    }
                    list.Add(p.Pid);
                }
            }

            _prevProcCpu.Clear();
            for (int i = 0; i < procs.Count; i++) {
                _prevProcCpu[procs[i].Pid] = procs[i].Cpu100Ns;
            }
            _prevProcWallNs = nowStamp;

            if (termPids != null) {
                List<TermUsage> rows = new List<TermUsage>();
                foreach (KeyValuePair<string, int> kv in termPids) {
                    int rootPid = kv.Value;
                    double totalCpu = 0;
                    ulong totalRss = 0;
                    int count = 0;
                    string busiest = null;
                    double busiestCpu = -1;
                    ulong busiestRss = 0;

                    HashSet<int> visited = new HashSet<int>();
                    Queue<int> q = new Queue<int>();
                    if (byPid.ContainsKey(rootPid)) {
                        visited.Add(rootPid);
                        q.Enqueue(rootPid);
                    }
                    while (q.Count > 0) {
                        int pid = q.Dequeue();
                        ProcEntry pe;
                        if (byPid.TryGetValue(pid, out pe)) {
                            double c = cpuByPid[pid];
                            totalCpu += c;
                            totalRss += pe.Rss;
                            count++;
                            if (c > busiestCpu || (c == busiestCpu && pe.Rss > busiestRss)) {
                                busiestCpu = c;
                                busiestRss = pe.Rss;
                                if (!string.IsNullOrEmpty(pe.Name)) busiest = pe.Name;
                            }
                        }
                        List<int> kids;
                        if (children.TryGetValue(pid, out kids)) {
                            for (int k = 0; k < kids.Count; k++) {
                                if (visited.Add(kids[k])) q.Enqueue(kids[k]);
                            }
                        }
                    }
                    TermUsage u = new TermUsage();
                    u.Address = kv.Key;
                    u.Cpu = totalCpu;
                    u.Rss = totalRss;
                    u.Count = count;
                    u.Top = busiest;
                    rows.Add(u);
                }
                rows.Sort(delegate(TermUsage a, TermUsage b) {
                    int c = b.Cpu.CompareTo(a.Cpu);
                    return c != 0 ? c : b.Rss.CompareTo(a.Rss);
                });
                _terms = rows;
            }

            if (wantDetail) {
                List<TopRow> topList = new List<TopRow>();
                for (int i = 0; i < procs.Count; i++) {
                    ProcEntry p = procs[i];
                    if (p.Pid <= 0 || string.IsNullOrEmpty(p.Name)) continue;
                    TopRow r = new TopRow();
                    r.Pid = p.Pid;
                    r.Name = p.Name;
                    r.Cpu = cpuByPid[p.Pid];
                    r.Rss = p.Rss;
                    topList.Add(r);
                }
                topList.Sort(delegate(TopRow a, TopRow b) {
                    int c = b.Cpu.CompareTo(a.Cpu);
                    return c != 0 ? c : b.Rss.CompareTo(a.Rss);
                });
                if (topList.Count > 12) topList.RemoveRange(12, topList.Count - 12);
                _top = topList;
            } else {
                _top = null;
            }
        }

        private static string RunHc(string hcPath, string arguments) {
            try {
                ProcessStartInfo psi = new ProcessStartInfo();
                psi.FileName = hcPath;
                psi.Arguments = arguments;
                psi.UseShellExecute = false;
                psi.CreateNoWindow = true;
                psi.RedirectStandardOutput = true;
                psi.RedirectStandardError = true;
                psi.StandardOutputEncoding = Encoding.UTF8;
                using (Process p = Process.Start(psi)) {
                    if (p == null) return null;
                    string stdout = p.StandardOutput.ReadToEnd();
                    if (!p.WaitForExit(5000)) {
                        try { p.Kill(); } catch { }
                        return null;
                    }
                    return p.ExitCode == 0 ? stdout : null;
                }
            } catch {
                return null;
            }
        }

        private static bool PidAlive(int pid) {
            if (pid <= 0) return false;
            IntPtr h = Native.OpenProcess(Native.PROCESS_QUERY_LIMITED_INFORMATION, false, pid);
            if (h == IntPtr.Zero) {
                // ERROR_ACCESS_DENIED (5) means process exists.
                return Marshal.GetLastWin32Error() == 5;
            }
            try {
                uint code;
                return Native.GetExitCodeProcess(h, out code) && code == Native.STILL_ACTIVE;
            } finally {
                Native.CloseHandle(h);
            }
        }

        private void WatchTerminals(string hcPath) {
            JavaScriptSerializer js = new JavaScriptSerializer();
            js.MaxJsonLength = 4 * 1024 * 1024;
            Dictionary<string, int> pids = new Dictionary<string, int>();
            while (!_stopWatcher) {
                string listing = RunHc(hcPath, "ls --json");
                if (listing == null) {
                    lock (_termLock) {
                        _hcFailed = true;
                        _terminalPids = null;
                    }
                    return;
                }
                List<string> live = new List<string>();
                try {
                    object parsed = js.DeserializeObject(listing);
                    object[] arr = parsed as object[];
                    if (arr == null) {
                        Dictionary<string, object> obj = parsed as Dictionary<string, object>;
                        if (obj != null && obj.ContainsKey("terminals")) arr = obj["terminals"] as object[];
                    }
                    if (arr != null) {
                        for (int i = 0; i < arr.Length; i++) {
                            Dictionary<string, object> item = arr[i] as Dictionary<string, object>;
                            if (item == null) continue;
                            string state = item.ContainsKey("state") ? item["state"] as string : "live";
                            if (state != null && state != "live") continue;
                            string addr = item.ContainsKey("address") ? item["address"] as string : null;
                            if (string.IsNullOrEmpty(addr) || addr.IndexOf('/') >= 0) continue;
                            live.Add(addr);
                        }
                    }
                } catch { }

                List<string> drop = new List<string>();
                foreach (KeyValuePair<string, int> kv in pids) {
                    if (!live.Contains(kv.Key) || !PidAlive(kv.Value)) drop.Add(kv.Key);
                }
                for (int i = 0; i < drop.Count; i++) pids.Remove(drop[i]);

                for (int i = 0; i < live.Count; i++) {
                    string addr = live[i];
                    if (pids.ContainsKey(addr)) continue;
                    string detail = RunHc(hcPath, "get " + addr + " --json");
                    if (detail == null) continue;
                    try {
                        Dictionary<string, object> obj = js.DeserializeObject(detail) as Dictionary<string, object>;
                        if (obj != null && obj.ContainsKey("pid") && obj["pid"] != null) {
                            int pid = Convert.ToInt32(obj["pid"], Inv);
                            if (pid > 0) pids[addr] = pid;
                        }
                    } catch { }
                }

                lock (_termLock) {
                    _hcFailed = false;
                    _terminalPids = new Dictionary<string, int>(pids);
                }

                for (int s = 0; s < 40 && !_stopWatcher; s++) {
                    Thread.Sleep(250);
                }
            }
        }

        private static string R3(double v) {
            if (double.IsNaN(v) || double.IsInfinity(v)) return "0";
            return (Math.Round(v * 1000.0) / 1000.0).ToString("0.###", Inv);
        }

        private static string R1(double v) {
            if (double.IsNaN(v) || double.IsInfinity(v)) return "0";
            return (Math.Round(v * 10.0) / 10.0).ToString("0.#", Inv);
        }

        private static string R0(double v) {
            if (double.IsNaN(v) || double.IsInfinity(v)) return "0";
            return Math.Round(v).ToString("0", Inv);
        }

        private static void WriteEscaped(StringBuilder sb, string s) {
            if (s == null) { sb.Append("null"); return; }
            sb.Append('"');
            for (int i = 0; i < s.Length; i++) {
                char c = s[i];
                if (c == '"') sb.Append("\\\"");
                else if (c == '\\') sb.Append("\\\\");
                else if (c == '\b') sb.Append("\\b");
                else if (c == '\f') sb.Append("\\f");
                else if (c == '\n') sb.Append("\\n");
                else if (c == '\r') sb.Append("\\r");
                else if (c == '\t') sb.Append("\\t");
                else if (c < 0x20) sb.AppendFormat(Inv, "\\u{0:x4}", (int)c);
                else sb.Append(c);
            }
            sb.Append('"');
        }

        private static void WriteSeries(StringBuilder sb, Queue<double> q, bool roundInt) {
            sb.Append('[');
            bool first = true;
            foreach (double v in q) {
                if (!first) sb.Append(',');
                first = false;
                sb.Append(roundInt ? R0(v) : R3(v));
            }
            sb.Append(']');
        }

        public string Tick(int intervalMs, bool wantDetail) {
            long tickNow = (long)Native.GetTickCount64();
            _seq++;

            double cpuTotal, cpuMax;
            double[] cores = SampleCpu(out cpuTotal, out cpuMax);

            ulong memTotal, memUsed, memWired, memSwap;
            double memPressure;
            bool hasMem = SampleMem(out memTotal, out memUsed, out memWired, out memSwap, out memPressure);

            double rx, tx;
            SampleNet(out rx, out tx);

            double gpuBusy = 0;
            ulong? gpuMem = null;
            double? gpuTemp = null;
            List<double[]> gpuFans = null;
            bool hasGpu = _nvml.Sample(out gpuBusy, out gpuMem, out gpuTemp, out gpuFans);
            if (tickNow - _lastSlowTick >= 2000) {
                _lastSlowTick = tickNow;
                _gpuTemp = gpuTemp;
                double? cpuT, cpuAvg;
                if (_afterburner.ReadCpuTemp(out cpuT, out cpuAvg)) { _cpuTemp = cpuT; _cpuTempAvg = cpuAvg; }
                else { _cpuTemp = null; _cpuTempAvg = null; }
                _fans = gpuFans ?? new List<double[]>();
            }
            if (tickNow - _lastDiskTick >= 10000) {
                _lastDiskTick = tickNow;
                SampleDisk();
            }
            if (tickNow - _lastAttrTick >= 2000 || wantDetail) {
                if (tickNow - _lastAttrTick >= 1500) {
                    _lastAttrTick = tickNow;
                    SampleAttribution(wantDetail);
                }
            }

            PushHist(_histCpu, cpuTotal);
            if (hasMem && memTotal > 0) PushHist(_histMem, (double)memUsed / (double)memTotal);
            if (hasGpu) PushHist(_histGpu, gpuBusy);
            PushHist(_histRx, rx);
            PushHist(_histTx, tx);

            ulong uptime = Native.GetTickCount64() / 1000UL;
            StringBuilder sb = new StringBuilder(2048);
            sb.Append("{\"v\":1,\"t\":");
            sb.Append(NowMs().ToString(Inv));
            sb.Append(",\"seq\":");
            sb.Append(_seq.ToString(Inv));
            sb.Append(",\"interval\":");
            sb.Append(intervalMs.ToString(Inv));
            sb.Append(",\"pid\":");
            sb.Append(_myPid.ToString(Inv));
            sb.Append(",\"version\":");
            WriteEscaped(sb, _version);
            sb.Append(",\"started\":");
            sb.Append(_startedMs.ToString(Inv));
            sb.Append(",\"os\":\"windows\",\"host\":");
            WriteEscaped(sb, _host);
            sb.Append(",\"uptime\":");
            sb.Append(uptime.ToString(Inv));
            sb.Append(",\"load\":null,\"cpu\":{\"total\":");
            sb.Append(R3(cpuTotal));
            sb.Append(",\"max\":");
            sb.Append(R3(cpuMax));
            sb.Append(",\"p\":null,\"e\":null,\"pcores\":null,\"cores\":[");
            for (int i = 0; i < cores.Length; i++) {
                if (i > 0) sb.Append(',');
                sb.Append(R3(cores[i]));
            }
            sb.Append("]},\"mem\":");
            if (hasMem) {
                sb.Append("{\"total\":"); sb.Append(memTotal.ToString(Inv));
                sb.Append(",\"used\":"); sb.Append(memUsed.ToString(Inv));
                sb.Append(",\"wired\":"); sb.Append(memWired.ToString(Inv));
                sb.Append(",\"compressed\":0,\"swap\":"); sb.Append(memSwap.ToString(Inv));
                sb.Append(",\"pressure\":"); sb.Append(R3(memPressure));
                sb.Append('}');
            } else {
                sb.Append("null");
            }
            sb.Append(",\"disk\":");
            if (_hasDisk) {
                sb.Append("{\"total\":"); sb.Append(_diskTotal.ToString(Inv));
                sb.Append(",\"used\":"); sb.Append(_diskUsed.ToString(Inv));
                sb.Append(",\"available\":"); sb.Append(_diskAvail.ToString(Inv));
                sb.Append('}');
            } else {
                sb.Append("null");
            }
            sb.Append(",\"gpu\":");
            if (hasGpu) {
                sb.Append("{\"busy\":"); sb.Append(R3(gpuBusy));
                sb.Append(",\"memory\":"); sb.Append(gpuMem.HasValue ? gpuMem.Value.ToString(Inv) : "null");
                sb.Append('}');
            } else {
                sb.Append("null");
            }
            sb.Append(",\"net\":{\"rx\":"); sb.Append(R0(rx));
            sb.Append(",\"tx\":"); sb.Append(R0(tx));
            double? ssd = _slow.Ssd;
            sb.Append("},\"temp\":{\"cpu\":");
            sb.Append(_cpuTemp.HasValue ? R1(_cpuTemp.Value) : "null");
            sb.Append(",\"cpu_avg\":");
            sb.Append(_cpuTempAvg.HasValue ? R1(_cpuTempAvg.Value) : "null");
            sb.Append(",\"gpu\":");
            sb.Append(_gpuTemp.HasValue ? R1(_gpuTemp.Value) : "null");
            sb.Append(",\"soc\":null,\"ssd\":");
            sb.Append(ssd.HasValue ? R1(ssd.Value) : "null");
            sb.Append(",\"battery\":null},\"peripherals\":[");
            List<Peripheral> peripherals = _slow.Peripherals;
            for (int i = 0; i < peripherals.Count; i++) {
                if (i > 0) sb.Append(',');
                sb.Append("{\"kind\":"); WriteEscaped(sb, peripherals[i].Kind);
                sb.Append(",\"name\":"); WriteEscaped(sb, peripherals[i].Name);
                sb.Append(",\"percent\":"); sb.Append(peripherals[i].Percent.ToString(Inv));
                sb.Append(",\"state\":\"\",\"charging\":false}");
            }
            sb.Append("],\"fans\":[");
            for (int i = 0; i < _fans.Count; i++) {
                if (i > 0) sb.Append(',');
                sb.Append("{\"rpm\":"); sb.Append(R0(_fans[i][0]));
                sb.Append(",\"fraction\":"); sb.Append(R3(_fans[i][1]));
                sb.Append('}');
            }
            sb.Append("],\"hist\":{\"cpu\":"); WriteSeries(sb, _histCpu, false);
            sb.Append(",\"mem\":"); WriteSeries(sb, _histMem, false);
            sb.Append(",\"gpu\":"); WriteSeries(sb, _histGpu, false);
            sb.Append(",\"rx\":"); WriteSeries(sb, _histRx, true);
            sb.Append(",\"tx\":"); WriteSeries(sb, _histTx, true);
            sb.Append("},\"terms\":");
            if (_terms != null) {
                sb.Append('[');
                for (int i = 0; i < _terms.Count; i++) {
                    if (i > 0) sb.Append(',');
                    TermUsage u = _terms[i];
                    sb.Append("{\"a\":"); WriteEscaped(sb, u.Address);
                    sb.Append(",\"cpu\":"); sb.Append(R3(u.Cpu));
                    sb.Append(",\"rss\":"); sb.Append(u.Rss.ToString(Inv));
                    sb.Append(",\"n\":"); sb.Append(u.Count.ToString(Inv));
                    sb.Append(",\"top\":"); WriteEscaped(sb, u.Top);
                    sb.Append('}');
                }
                sb.Append(']');
            } else {
                sb.Append("null");
            }
            sb.Append(",\"top\":");
            if (_top != null) {
                sb.Append('[');
                for (int i = 0; i < _top.Count; i++) {
                    if (i > 0) sb.Append(',');
                    TopRow r = _top[i];
                    sb.Append("{\"pid\":"); sb.Append(r.Pid.ToString(Inv));
                    sb.Append(",\"name\":"); WriteEscaped(sb, r.Name);
                    sb.Append(",\"cpu\":"); sb.Append(R3(r.Cpu));
                    sb.Append(",\"rss\":"); sb.Append(r.Rss.ToString(Inv));
                    sb.Append('}');
                }
                sb.Append(']');
            } else {
                sb.Append("null");
            }
            sb.Append('}');
            return sb.ToString();
        }

        public static List<int> Lifelines() {
            List<int> outList = new List<int>();
            int me = Process.GetCurrentProcess().Id;
            List<ProcEntry> procs = ListProcesses();
            Dictionary<int, ProcEntry> map = new Dictionary<int, ProcEntry>();
            for (int i = 0; i < procs.Count; i++) map[procs[i].Pid] = procs[i];
            ProcEntry p;
            if (map.TryGetValue(me, out p) && p.Ppid > 0) {
                outList.Add(p.Ppid);
                ProcEntry parent;
                if (map.TryGetValue(p.Ppid, out parent) && parent.Ppid > 0) {
                    string pname = (parent.Name ?? "").ToLowerInvariant();
                    if (pname == "cmd" || pname == "powershell" || pname == "pwsh" || pname == "conhost") {
                        outList.Add(parent.Ppid);
                    }
                }
            }
            return outList;
        }

        public static bool AnyGone(List<int> pids) {
            for (int i = 0; i < pids.Count; i++) {
                if (!PidAlive(pids[i])) return true;
            }
            return false;
        }

        public static bool TouchedWithin(string dir, string name, int ms) {
            try {
                string p = Path.Combine(dir, name);
                if (!File.Exists(p)) return false;
                double ageMs = (DateTime.UtcNow - File.GetLastWriteTimeUtc(p)).TotalMilliseconds;
                return ageMs < ms;
            } catch {
                return false;
            }
        }

        public static void WriteAtomically(string path, string text) {
            string tmp = path + ".tmp";
            File.WriteAllText(tmp, text, new UTF8Encoding(false));
            for (int i = 0; i < 4; i++) {
                if (Native.MoveFileExW(tmp, path, Native.MOVEFILE_REPLACE_EXISTING | Native.MOVEFILE_WRITE_THROUGH)) {
                    return;
                }
                Thread.Sleep(15);
            }
            File.Copy(tmp, path, true);
            try { File.Delete(tmp); } catch { }
        }
    }
}
'@

Add-Type -TypeDefinition $CSharp -ReferencedAssemblies @('System.Web.Extensions', 'System.Core', 'System.Management')

if ($Once) {
    $sampler = New-Object HerdrStatsWin.Sampler($Version, $null, $false, $HcPath)
    Start-Sleep -Milliseconds 500
    $json = $sampler.Tick(500, $true)
    $sampler.Stop()
    [Console]::Out.WriteLine($json)
    exit 0
}

[System.IO.Directory]::CreateDirectory($Dir) | Out-Null

$lockPath = [System.IO.Path]::Combine($Dir, 'sampler.lock')
$lockStream = $null
try {
    $lockStream = [System.IO.File]::Open(
        $lockPath,
        [System.IO.FileMode]::OpenOrCreate,
        [System.IO.FileAccess]::ReadWrite,
        [System.IO.FileShare]::None)
    $lockStream.SetLength(0)
    $pidBytes = [System.Text.Encoding]::ASCII.GetBytes("$PID`n")
    $lockStream.Write($pidBytes, 0, $pidBytes.Length)
    $lockStream.Flush()
} catch [System.IO.IOException] {
    [Console]::Out.WriteLine('running')
    exit 0
} catch {
    [Console]::Error.WriteLine("herdr-stats-sampler: cannot lock ${lockPath}: $($_.Exception.Message)")
    exit 1
}

try {
    $lifelines = [HerdrStatsWin.Sampler]::Lifelines()
    $snapPath = [System.IO.Path]::Combine($Dir, 'snapshot.json')
    $sampler = New-Object HerdrStatsWin.Sampler($Version, $snapPath, $UseTerminals, $HcPath)
    $sw = [System.Diagnostics.Stopwatch]::StartNew()
    $nextMs = [long]$IntervalMs

    while ($true) {
        while ($sw.ElapsedMilliseconds -lt $nextMs) {
            $rem = $nextMs - $sw.ElapsedMilliseconds
            $step = if ($rem -gt 250) { 250 } else { [int]$rem }
            if ($step -gt 0) { [System.Threading.Thread]::Sleep($step) }
            if ([HerdrStatsWin.Sampler]::AnyGone($lifelines)) { break }
        }
        if ([HerdrStatsWin.Sampler]::AnyGone($lifelines)) { break }

        $wantDetail = [HerdrStatsWin.Sampler]::TouchedWithin($Dir, 'want-detail', 15000)
        $json = $sampler.Tick($IntervalMs, $wantDetail)
        try {
            [HerdrStatsWin.Sampler]::WriteAtomically($snapPath, $json)
        } catch {
            [Console]::Error.WriteLine("herdr-stats-sampler: cannot write ${snapPath}: $($_.Exception.Message)")
        }

        if ($sw.ElapsedMilliseconds -ge $LifetimeMs) { break }
        if ($IdleMs -gt 0 -and $sw.ElapsedMilliseconds -ge $IdleMs -and -not [HerdrStatsWin.Sampler]::TouchedWithin($Dir, 'alive', $IdleMs)) {
            break
        }

        $nextMs += $IntervalMs
        if ($nextMs -lt $sw.ElapsedMilliseconds) {
            $nextMs = $sw.ElapsedMilliseconds + $IntervalMs
        }
    }
    $sampler.Stop()
} finally {
    if ($lockStream -ne $null) { $lockStream.Dispose() }
}
