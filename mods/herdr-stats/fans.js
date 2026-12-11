// Talks to the privileged herdr-stats-fan helper over its Unix socket via the
// bundled `bin/herdr-stats-fan` client, and installs/uninstalls the LaunchDaemon
// on request using macOS's standard administrator prompt.

function parseReply(result) {
  const out = (result?.stdout ?? "").trim();
  if (out) {
    try {
      const data = JSON.parse(out);
      if (data && typeof data === "object") return data;
    } catch {
      // fall through to stderr/exit reporting
    }
  }
  const err = (result?.stderr ?? "").trim() || (result?.code ? `exit ${result.code}` : "no response from fan helper");
  return { ok: false, error: err };
}

function isCancelled(message) {
  return /user cancel|-128/i.test(String(message ?? ""));
}

/**
 * deps: { exec, bin, platform }
 */
export function createFanClient(deps) {
  const supported = () => deps.platform === "macos" && Boolean(deps.bin);

  async function call(args, timeout = 12_000) {
    if (!supported()) return { ok: false, error: "Fan control is supported on macOS only." };
    try {
      const res = await deps.exec(deps.bin, ["client", ...args], { timeout });
      return parseReply(res);
    } catch (e) {
      return { ok: false, error: String(e?.message ?? e) };
    }
  }

  async function runElevated(subcommand) {
    if (!supported()) return { ok: false, error: "Fan control is supported on macOS only." };
    const script = `on run argv
  do shell script (quoted form of (item 1 of argv)) & " ${subcommand}" with administrator privileges
end run`;
    try {
      const res = await deps.exec("osascript", ["-e", script, "--", deps.bin], { timeout: 60_000 });
      if (res?.code === 0) return parseReply(res);
      const err = (res?.stderr ?? "").trim() || `exit ${res?.code ?? 1}`;
      if (isCancelled(err)) return { ok: false, cancelled: true, error: null };
      return { ok: false, error: err };
    } catch (e) {
      const msg = String(e?.message ?? e);
      if (isCancelled(msg)) return { ok: false, cancelled: true, error: null };
      return { ok: false, error: msg };
    }
  }

  return {
    supported,
    status: () => call(["status"], 5_000),
    setAuto: () => call(["auto"], 10_000),
    setPreset: (name) => call(["preset", String(name)], 12_000),
    setAll: (rpm) => call(["set_all", String(Math.round(rpm))], 12_000),
    setTargets: (targets) => {
      const flat = [];
      for (const t of targets) flat.push(String(t.id), String(Math.round(t.rpm)));
      return call(["set", ...flat], 12_000);
    },
    install: () => runElevated("install"),
    uninstall: () => runElevated("uninstall"),
  };
}
