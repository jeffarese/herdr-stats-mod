// The snapshot every copy of the mod shows, and the sampler that writes it.
//
// One sampler serves every copy (a sidebar panel, a status line, an open
// dashboard): it takes a lock, so a second start exits at once. Copies share
// one feed per source version, so the file is read once per tick however many
// copies are showing. Host functions are passed in, which is what lets the
// tests run this under node.

import { parse, isStale, linuxSnapshot } from "./model.js";

export const SAMPLER_LIFETIME = 540_000; // under the 600 s Herdr allows an exec
const RELAUNCH_AFTER = 5_000;
const DETAIL_EVERY = 5_000;
// Copies check in this often; the sampler exits 30 s (`--idle`) after the last one.
export const CHECK_IN_EVERY = 10_000;
export const SAMPLER_IDLE = 30_000;

/**
 * deps: { exec, readTextFile, now, bin, dir, platform, interval }
 * `bin` null: no sampler binary for this machine (then Linux reads /proc itself).
 */
export function createFeed(deps) {
  const interval = deps.interval ?? 1000;
  const win = deps.platform === "windows";
  const joinPath = (name) => (win ? `${deps.dir.replace(/\//g, "\\")}\\${name}` : `${deps.dir}/${name}`);
  const file = joinPath("snapshot.json");
  const state = {
    snap: null,
    readAt: -Infinity,
    reading: null,
    generation: 0,
    launchedAt: -Infinity,
    launches: 0,
    running: false,
    error: null,
    detailAt: 0,
    aliveAt: 0,
    linux: null, // counters carried between /proc reads
    dfAt: 0,
    battery: null,
    peripherals: [],
  };

  async function readFile() {
    const text = await deps.readTextFile(file).catch(() => null);
    const snap = parse(text);
    // Only ever forwards: a torn or older file keeps what was shown.
    if (snap && (!state.snap || snap.t >= state.snap.t)) state.snap = snap;
  }

  function classifyLinuxPeripheral(name, model) {
    const lower = `${name} ${model}`.toLowerCase();
    if (/(keyboard|keypad|numpad|keychron|hhkb|nuphy)/.test(lower)) return "keyboard";
    if (/(mouse|trackpad|trackball|mx master|mx anywhere|mx vertical|mx ergo)/.test(lower)) return "mouse";
    if (/(headphone|headset|airpod|earbud|earphone|buds|beats|shokz|arctis|jabra)/.test(lower)) return "headphones";
    return null;
  }

  async function linuxPowerSupplies(read) {
    const dir = "/sys/class/power_supply";
    const supplies = await deps.exec("ls", ["-1", dir], { timeout: 5000 }).catch(() => null);
    if (supplies?.code !== 0) return { battery: null, peripherals: [] };
    let battery = null;
    const peripherals = [];
    for (const name of supplies.stdout.trim().split("\n").filter(Boolean)) {
      const info = await read(`${dir}/${name}/uevent`);
      if (!info || !/^POWER_SUPPLY_TYPE=Battery$/m.test(info)) continue;
      if (/^POWER_SUPPLY_PRESENT=0$/m.test(info)) continue;
      const capacity = /^POWER_SUPPLY_CAPACITY=(\d+)$/m.exec(info);
      if (!capacity || Number(capacity[1]) > 100) continue;
      const percent = Number(capacity[1]);
      const status = /^POWER_SUPPLY_STATUS=(.+)$/m.exec(info)?.[1].trim().toLowerCase() ?? "";
      if (/^POWER_SUPPLY_SCOPE=Device$/m.test(info)) {
        const model = /^POWER_SUPPLY_MODEL_NAME=(.+)$/m.exec(info)?.[1].trim() ?? name;
        const kind = classifyLinuxPeripheral(name, model);
        if (kind) peripherals.push({ kind, name: model, percent, state: status, charging: status === "charging" });
      } else if (!battery) {
        battery = { percent, state: status };
      }
    }
    return { battery, peripherals };
  }

  async function readProc(generation) {
    const now = deps.now();
    const read = (p) => deps.readTextFile(p).catch(() => null);
    const [stat, meminfo, netdev, loadavg, uptime, hostname] = await Promise.all(
      ["/proc/stat", "/proc/meminfo", "/proc/net/dev", "/proc/loadavg", "/proc/uptime", "/proc/sys/kernel/hostname"].map(read),
    );
    if (!stat || generation !== state.generation) return;
    let df = null;
    if (now - state.dfAt > 30_000) {
      const [power, dfOut] = await Promise.all([
        linuxPowerSupplies(read),
        deps.exec("df", ["-kP", "/"], { timeout: 5000 }).then((r) => r.stdout, () => null),
      ]);
      if (generation !== state.generation) return;
      state.dfAt = now;
      state.battery = power.battery;
      state.peripherals = power.peripherals;
      df = dfOut;
    }
    state.linux = linuxSnapshot(state.linux, { stat, meminfo, netdev, loadavg, uptime, hostname, df, battery: state.battery, peripherals: state.peripherals }, now);
    state.snap = state.linux.snap;
  }

  const useProc = () => !deps.bin && deps.platform === "linux";

  /** The latest snapshot; reads at most about once per interval, whoever asks. */
  async function read() {
    // When the owning view closes, Herdr may drop a read without settling it.
    // Allow slower Linux power and disk probes their full timeout before retrying.
    const age = deps.now() - state.readAt;
    if (state.reading && age >= 0 && age < (useProc() ? 12000 : 5000)) return state.reading;
    if (age >= 0 && age < interval * 0.6) return state.snap;
    state.readAt = deps.now();
    const generation = ++state.generation;
    state.reading = (useProc() ? readProc(generation) : readFile())
      .then(() => state.snap)
      .finally(() => {
        if (generation === state.generation) state.reading = null;
      });
    return state.reading;
  }

  function stale() {
    return isStale(state.snap, deps.now(), interval);
  }

  /**
   * Starts a sampler when the snapshot has gone quiet. `spawn` runs the async
   * body on the calling copy's context (cx.spawn). When that copy closes, its
   * task can be dropped without `finally` ever running, so `running` is not
   * trusted: a stale file 5 s after the last start means start again. The
   * sampler's lock turns a needless start into an instant exit.
   */
  function ensure(spawn) {
    if (useProc() || !deps.bin) return false;
    if (!stale()) return false;
    if (deps.now() - state.launchedAt < RELAUNCH_AFTER) return false;
    state.launchedAt = deps.now();
    const launch = ++state.launches;
    state.running = true;
    spawn(async () => {
      try {
        const dir = win ? deps.dir.replace(/\//g, "\\") : deps.dir;
        const args = [...(deps.binArgs ?? []), "--dir", dir, "--interval", String(interval), "--lifetime", String(SAMPLER_LIFETIME), "--idle", String(SAMPLER_IDLE)];
        const r = await deps.exec(deps.bin, args, {
          timeout: SAMPLER_LIFETIME + 45_000,
        });
        if (state.launches !== launch) return;
        state.error = r.code === 0 ? null : (r.stderr || `exit ${r.code}`).trim();
      } catch (e) {
        if (state.launches === launch) state.error = String(e?.message ?? e);
      } finally {
        if (state.launches === launch) {
          state.running = false;
          // Retire cleanly without a gap. A missing or broken sampler should
          // not spawn a failing process on every one-second tick.
          state.launchedAt = state.error ? deps.now() : -Infinity;
        }
      }
    });
    return true;
  }

  function touch(name) {
    const target = joinPath(name);
    if (win) {
      return deps.exec("cmd.exe", ["/d", "/c", "copy", "/y", "/b", "NUL", target], { timeout: 5000 }).catch(() => null);
    }
    return deps.exec("touch", [target], { timeout: 5000 }).catch(() => null);
  }

  /**
   * The dashboard asks for the per-process list while it is open: the sampler
   * lists processes only while `want-detail` is fresh. `touch` rather than a
   * file write, because a mod writes only under Herdr's own folder, which Herdr
   * watches; a file changing there every few seconds would wake it for nothing.
   */
  async function wantDetail() {
    if (!deps.bin || deps.now() - state.detailAt < DETAIL_EVERY) return;
    state.detailAt = deps.now();
    await touch("want-detail");
  }

  /**
   * Tells the sampler someone is still showing the stats. Every copy calls it
   * each tick; one `touch` per 10 s goes out however many copies there are. When
   * the last copy closes the sampler notices within 30 s and exits: close()
   * can't wait for a kill (Herdr cancels it after 250 ms), and a layout switch
   * closes every copy just before opening the new ones.
   */
  async function checkIn() {
    if (!deps.bin || deps.now() - state.aliveAt < CHECK_IN_EVERY) return;
    state.aliveAt = deps.now();
    await touch("alive");
  }

  return {
    read,
    ensure,
    stale,
    wantDetail,
    checkIn,
    get snap() {
      return state.snap;
    },
    get error() {
      return state.error;
    },
    get launches() {
      return state.launches;
    },
    get running() {
      return state.running;
    },
    get source() {
      return useProc() ? "proc" : deps.bin ? "sampler" : "none";
    },
  };
}

// One feed per source version, shared by every copy (created on first use, in init).
let shared = null;
export function sharedFeed(make) {
  shared ??= createFeed(make());
  return shared;
}
