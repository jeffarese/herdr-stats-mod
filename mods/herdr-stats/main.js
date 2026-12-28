// herdr-stats: this machine's CPU, memory, GPU, network, disk and sensors, and which
// terminal is using them. One mod, many looks: it reads where it was put (a
// sidebar, a bar, a drawer, a dialog) and how much room it has, and draws to fit.

import { currentSidebar, sidebarButton } from "./sidebar-rail.js";
import { View } from "gpui-kit";
import { SliderState } from "gpui-base";
import {
  exec,
  checking,
  readTextFile,
  appHome,
  home,
  theme,
  settings,
  props,
  placement,
  window,
  layout,
  layouts,
  shared,
  setShared,
  run,
  openOverlay,
  closeOverlay,
  panes,
  agents,
  spaces,
  terminals,
  keys,
} from "herdr";
import { sharedFeed } from "./feed.js";
import { createFanClient } from "./fans.js";
import { readings, terminalRows, busiest, DEFAULT_METRICS, METRICS, sliderToRpm, rpmToSlider } from "./model.js";
import { MOD, SPOTS, SIZES, spotsIn, available, toggleSpot, copyName, blockId, findNode, spotHidden } from "./placement.js";
import { chord } from "./format.js";
import * as views from "./views.js";

const METRICS_KEY = "herdr-stats.metrics.v3";
const FAN_LINKED_KEY = "herdr-stats.fans.linked";
const SHIPPED = ["main", "terminals", "win98"]; // until installed.json says otherwise
const MENU = { width: 270, height: 662 };
const FANS_POPUP = { width: 332, height: 372 };
const MAX_FAN_SLIDERS = 4;
const DEFAULT_SIZE = { left: [268, SIZES.left], right: [300, SIZES.right], status: [SIZES.status, 28], tabs: [SIZES.tabs, 42], float: [200, 200] };

function dashboardShortcut() {
  const binding = keys().find((k) => k.section === "global" && k.action === `mod.open:${MOD}`);
  return binding ? chord(binding.keys, window()?.platform === "macos") : "";
}

export function chosenMetrics() {
  let saved = shared(METRICS_KEY);
  if (!Array.isArray(saved)) {
    const v2 = shared("herdr-stats.metrics.v2");
    if (Array.isArray(v2)) {
      saved = v2.includes("battery") || v2.includes("temp") ? [...v2, "mouse", "keyboard", "headphones"] : v2;
    } else {
      const v1 = shared("herdr-stats.metrics");
      // Upgrades start with Battery and peripheral batteries enabled for people already showing Sensors.
      saved = Array.isArray(v1) && v1.includes("temp") ? [...v1, "battery", "mouse", "keyboard", "headphones"] : v1;
    }
  }
  if (!Array.isArray(saved)) return DEFAULT_METRICS.slice();
  return METRICS.map((m) => m.id).filter((id) => saved.includes(id));
}

export default class Stats extends View {
  init(_props, cx) {
    const p = props() ?? {};
    this.view = p.view ?? (p.overlay ? "dashboard" : null);
    this.size = null;
    this.sel = 0;
    this.seen = null;
    this.readAt = -Infinity;
    this.spot = p.spot;
    this.shipped = new Set(SHIPPED);
    cx.spawn(async () => {
      const text = await readTextFile(`${appHome()}/installed.json`).catch(() => null);
      try {
        if (text) this.shipped = new Set(Object.keys(JSON.parse(text)).filter((k) => k.startsWith("layout:")).map((k) => k.slice(7)));
      } catch {
        // keep the fallback list
      }
    });
    // The menu reads the feed (to size panels to their readings) but doesn't keep it running.
    this.feed = sharedFeed(() => this.deps());
    if (this.view === "menu") return;

    this.handle = cx.focus_handle();
    if (this.view === "fans") {
      this.initFans(cx);
    }
    if (checking()) return;
    if (this.view === "dashboard" || this.view === "fans") {
      cx.spawn(async (cx) => {
        await cx.sleep(30);
        this.handle.focus();
      });
    }
    cx.timer.every(1000, (cx) => this.tick(cx));
    this.tick(cx);
  }

  initFans(cx) {
    const platform = window()?.platform ?? "macos";
    this.fanClient = createFanClient({
      exec,
      platform,
      bin: platform === "macos" ? `${appHome()}/mods/herdr-stats/bin/herdr-stats-fan` : null,
    });
    const savedLinked = shared(FAN_LINKED_KEY);
    this.fanState = {
      linked: typeof savedLinked === "boolean" ? savedLinked : true,
      busy: null,
      error: null,
      safety: null,
      installed: null,
      overrideFans: null,
      dragging: {},
    };
    this.linkedSlider = SliderState.new({ min: 0, max: 1000, step: 1, value: 0 });
    this.linkedSlider.on("change", (v, cx) => {
      const fans = this.currentFans();
      if (!fans.length) return;
      const range = this.linkedRange(fans);
      this.fanState.dragging.all = sliderToRpm(v, range.min, range.max);
      cx.notify();
    });
    this.linkedSlider.on("release", (v, cx) => {
      const fans = this.currentFans();
      delete this.fanState.dragging.all;
      if (!fans.length) return;
      const range = this.linkedRange(fans);
      const rpm = sliderToRpm(v, range.min, range.max);
      this.runFanAction(cx, "Applying…", () => this.fanClient.setAll(rpm));
    });
    this.fanSliders = Array.from({ length: MAX_FAN_SLIDERS }, (_, idx) => {
      const s = SliderState.new({ min: 0, max: 1000, step: 1, value: 0 });
      s.on("change", (v, cx) => {
        const fan = this.currentFans()[idx];
        if (!fan) return;
        this.fanState.dragging[fan.id] = sliderToRpm(v, fan.min, fan.max);
        cx.notify();
      });
      s.on("release", (v, cx) => {
        const fan = this.currentFans()[idx];
        if (!fan) return;
        delete this.fanState.dragging[fan.id];
        const rpm = sliderToRpm(v, fan.min, fan.max);
        this.runFanAction(cx, "Applying…", () => this.fanClient.setTargets([{ id: fan.id, rpm }]));
      });
      return s;
    });
    if (!checking()) cx.spawn(async (cx) => {
      await this.refreshFanHelper(cx);
    });
  }

  currentFans() {
    const snapFans = readings(this.feed?.snap ?? null)?.fan?.fans ?? [];
    const helperFans = this.fanState?.overrideFans;
    if (!helperFans?.length) return snapFans;
    // Prefer fresh RPM from the 1s snapshot while keeping helper mode/target when newer.
    return helperFans.map((hf, i) => {
      const sf = snapFans.find((f) => f.id === hf.id) ?? snapFans[i];
      return {
        ...hf,
        rpm: sf ? sf.rpm : hf.rpm,
        fraction: sf ? sf.fraction : hf.fraction,
      };
    });
  }

  linkedRange(fans) {
    const mins = fans.map((f) => f.min).filter(Number.isFinite);
    const maxs = fans.map((f) => f.max).filter(Number.isFinite);
    const min = mins.length ? Math.max(...mins) : 0;
    const max = maxs.length ? Math.min(...maxs) : 6000;
    return { min, max: max > min ? max : min + 1000 };
  }

  syncFanSliders() {
    if (this.view !== "fans" || !this.fanState) return;
    const fans = this.currentFans();
    if (!fans.length) return;
    if (this.fanState.dragging.all === undefined && this.linkedSlider) {
      const range = this.linkedRange(fans);
      const ref = fans.reduce((a, f) => a + (Number.isFinite(f.target) ? f.target : f.rpm), 0) / fans.length;
      this.linkedSlider.set_value(rpmToSlider(ref, range.min, range.max));
    }
    fans.slice(0, MAX_FAN_SLIDERS).forEach((fan, idx) => {
      if (this.fanState.dragging[fan.id] !== undefined) return;
      const ref = Number.isFinite(fan.target) ? fan.target : fan.rpm;
      this.fanSliders?.[idx]?.set_value(rpmToSlider(ref, fan.min, fan.max));
    });
  }

  async refreshFanHelper(cx) {
    if (!this.fanClient?.supported()) return;
    const snapCtrl = this.feed?.snap?.fan_control;
    if (snapCtrl && !snapCtrl.installed && !snapCtrl.socket) {
      this.fanState.installed = false;
      cx.notify();
      return;
    }
    const res = await this.fanClient.status();
    if (res?.ok) {
      this.fanState.installed = true;
      this.fanState.error = null;
      this.fanState.safety = res.safety_tripped ?? null;
      if (Array.isArray(res.fans) && res.fans.length) {
        this.fanState.overrideFans = readings({ fans: res.fans })?.fan?.fans ?? null;
      }
      this.syncFanSliders();
    } else if (snapCtrl && !snapCtrl.installed) {
      this.fanState.installed = false;
    } else if (/cannot connect|no such file|ENOENT/i.test(res?.error ?? "")) {
      this.fanState.installed = false;
    }
    cx.notify();
  }

  runFanAction(cx, label, fn) {
    if (!this.fanState || this.fanState.busy) return;
    this.fanState.busy = label;
    this.fanState.error = null;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const res = await fn();
        if (res?.ok) {
          this.fanState.error = null;
          this.fanState.safety = res.safety_tripped ?? null;
          if (res.uninstalled) {
            this.fanState.installed = false;
            this.fanState.overrideFans = null;
          } else {
            this.fanState.installed = true;
            if (Array.isArray(res.fans) && res.fans.length) {
              this.fanState.overrideFans = readings({ fans: res.fans })?.fan?.fans ?? null;
            }
          }
          this.syncFanSliders();
        } else if (!res?.cancelled) {
          this.fanState.error = res?.error ?? "Fan control failed";
        }
      } finally {
        this.fanState.busy = null;
        cx.notify();
      }
    });
  }

  deps() {
    const platform = window()?.platform ?? "macos";
    const win = platform === "windows";
    return {
      exec,
      readTextFile,
      now: () => Date.now(),
      platform,
      interval: 1000,
      dir:
        platform === "macos"
          ? `${home()}/Library/Caches/herdr-stats`
          : win
            ? `${home()}\\.cache\\herdr-stats`
            : `${home()}/.cache/herdr-stats`,
      // macOS uses the bundled Apple Silicon binary; Windows runs the PowerShell/Win32 sampler; Linux reads /proc.
      bin: platform === "macos" ? `${appHome()}/mods/herdr-stats/bin/herdr-stats-sampler` : win ? "powershell.exe" : null,
      binArgs: win
        ? ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-ExecutionPolicy", "Bypass", "-File", `${appHome()}\\mods\\herdr-stats\\bin\\herdr-stats-sampler.ps1`]
        : [],
    };
  }

  // Once a second: start the sampler if it went quiet, read the snapshot, and
  // redraw only when there is something new to draw. With the window in the
  // background a sidebar redraws at most every 5 s: every redraw repaints the
  // whole window, and nobody is reading it.
  tick(cx) {
    const win = window();
    const detail = this.view === "dashboard" || this.view === "fans";
    if (!detail && (win?.visible === false || spotHidden(layout(), this.spot))) {
      this.readAt = -Infinity;
      return;
    }
    this.feed.checkIn();
    const now = Date.now();
    if (!detail && win?.active === false && now >= this.readAt && now - this.readAt < 5000) return;
    this.readAt = now;
    cx.spawn(async (cx) => {
      const snap = await this.feed.read();
      // A five-second gap makes a cached snapshot appear stale even while
      // the sampler is healthy. Decide whether to launch after reading.
      this.feed.ensure((body) => cx.spawn(body));
      if (this.view === "dashboard") this.feed.wantDetail();
      if (this.view === "fans") {
        // Clear optimistic helper override once the 1s snapshot catches up.
        if (snap?.fans?.length && !this.fanState?.busy) this.fanState.overrideFans = null;
        this.syncFanSliders();
      }
      const key = snap ? `${snap.t}:${this.feed.stale()}` : `none:${this.feed.error ?? ""}:${this.feed.launches}`;
      if (key === this.seen) return;
      this.seen = key;
      cx.notify();
    });
  }

  // No close(): the sampler exits by itself 30 s after the last copy stops checking in.

  // ---- what to draw -------------------------------------------------------

  variant(width, height) {
    if (this.view === "menu") return "menu";
    if (this.view === "fans") return "fans";
    if (this.view === "dashboard") return "dashboard";
    if (placement()) return "drawer";
    const spot = props()?.spot;
    if (spot === "status" || spot === "tabs") return "strip";
    if (width < 150) return "rail";
    if (height < 64) return "strip";
    if (width >= 640 && height >= 380) return "dashboard";
    if (height >= 440) return "column";
    return "panel";
  }

  problem() {
    const f = this.feed;
    if (!f) return null;
    if (f.source === "none") return { text: "Needs macOS, Linux or Windows", detail: "There is no sampler for this system yet." };
    if (f.error && f.stale()) return { text: "The sampler didn't start", detail: f.error };
    return null;
  }

  ui(t) {
    const s = settings() ?? {};
    const zoom = Number(s.zoom) > 0 ? Number(s.zoom) : 1;
    const spot = props()?.spot;
    const [dw, dh] = DEFAULT_SIZE[spot] ?? [this.view === "dashboard" ? 860 : 268, this.view === "dashboard" ? 640 : SIZES.left];
    const width = this.size ? this.size.width / zoom : dw;
    const height = this.size ? this.size.height / zoom : dh;
    const snap = this.feed?.snap ?? null;
    const r = readings(snap);
    const metrics = chosenMetrics();
    const variant = this.variant(width, height);
    const needsRows = variant === "dashboard" || (variant !== "fans" && (variant !== "drawer" || !placement()?.vertical) && metrics.includes("top"));
    let rows = [];
    if (needsRows && r?.terms?.length) {
      // Only the dashboard and tall column display the whole table.
      const terms = variant === "dashboard" || variant === "column" ? r.terms : [busiest(r.terms)];
      rows = terminalRows(terms, { panes: panes(), agents: agents(), spaces: spaces(), terminals: terminals() });
    }
    if (this.sel >= rows.length) this.sel = Math.max(0, rows.length - 1);
    return {
      t,
      mono: s.font_family ?? s.font ?? "JetBrains Mono",
      r,
      rows,
      top: busiest(rows),
      width,
      height,
      spot,
      stale: this.feed ? this.feed.stale() : false,
      problem: this.problem(),
      source: this.feed?.source,
      metrics,
      variant,
      dashKey: variant === "panel" || variant === "column" ? dashboardShortcut() : "",
      placement: placement(),
      placed: this.view === "dashboard" ? spotsIn(layout()).size > 0 : true,
      overlay: props()?.overlay ?? null,
      sel: this.sel,
      handle: this.handle,
      footnote: snap?.version ? `herdr-stats-sampler ${snap.version} · every ${Math.round((snap.interval ?? 1000) / 1000)} s` : this.feed?.source === "proc" ? "read from /proc" : "",
      act: this.actions(rows),
    };
  }

  actions(rows) {
    return {
      dashboard: () => this.openDashboard(),
      fans: () => this.openFans(),
      menu: () => this.openMenu(),
      close: () => props()?.overlay && closeOverlay(props().overlay),
      go: (row) => this.go(row),
      key: (e, cx) => this.key(e, cx, rows),
      resized: (size, cx) => {
        const old = this.size;
        if (old && Math.abs(old.width - size.width) < 1 && Math.abs(old.height - size.height) < 1) return;
        this.size = size;
        cx.notify();
      },
      place: (spot) => this.place(spot),
      metric: (id) => this.toggleMetric(id),
      fanPreset: (id, cx) => {
        if (id === "auto") return this.runFanAction(cx, "Restoring Auto…", () => this.fanClient.setAuto());
        const wasAuto = !this.currentFans().some((f) => f.mode === "manual");
        return this.runFanAction(cx, wasAuto ? "Unlocking fans…" : "Applying…", () => this.fanClient.setPreset(id));
      },
      fanLink: (cx) => {
        if (!this.fanState) return;
        this.fanState.linked = !this.fanState.linked;
        setShared(FAN_LINKED_KEY, this.fanState.linked);
        this.syncFanSliders();
        cx.notify();
      },
      fanInstall: (cx) => this.runFanAction(cx, "Installing helper…", () => this.fanClient.install()),
      fanUninstall: (cx) => this.runFanAction(cx, "Removing helper…", () => this.fanClient.uninstall()),
    };
  }

  openDashboard() {
    if (this.view === "dashboard") return;
    if ((this.view === "menu" || this.view === "fans") && props()?.overlay) closeOverlay(props().overlay);
    run("mod.open", { name: MOD });
  }

  openFans() {
    if (this.view === "fans") return;
    if (this.view === "menu" && props()?.overlay) closeOverlay(props().overlay);
    openOverlay({ mod: MOD, kind: "popup", width: FANS_POPUP.width, height: FANS_POPUP.height, at: "pointer", props: { view: "fans" } });
  }

  openMenu() {
    openOverlay({ mod: MOD, kind: "popup", width: MENU.width, height: MENU.height, props: { view: "menu" } });
  }

  go(row) {
    if (!row) return;
    if (row.pane) run("pane.focus", { terminal: row.address });
    else run("terminal.peek", { terminal: row.address });
    if (this.view === "dashboard" && props()?.overlay) closeOverlay(props().overlay);
  }

  key(e, cx, rows) {
    const k = e.key;
    if (k === "escape") return props()?.overlay && closeOverlay(props().overlay);
    if (this.view === "fans") return;
    if (k === "down" || k === "j") this.sel = Math.min(rows.length - 1, this.sel + 1);
    else if (k === "up" || k === "k") this.sel = Math.max(0, this.sel - 1);
    else if (k === "enter") return this.go(rows[this.sel]);
    else return;
    cx.stop_propagation();
    cx.notify();
  }

  // ---- where it shows -----------------------------------------------------

  spotStates() {
    const tree = layout();
    const on = spotsIn(tree);
    const out = {};
    for (const s of SPOTS) {
      const enabled = on.has(s.id) || available(tree, s.id);
      out[s.id] = { on: on.has(s.id), enabled, why: enabled ? null : "This layout has no place for it" };
    }
    return out;
  }

  place(spot) {
    const name = shared("layout");
    let tree = layout();
    const adding = !spotsIn(tree).has(spot);
    // Herdr's own layouts are replaced on every start: the stats go into a copy.
    if (typeof name === "string" && this.shipped.has(name)) {
      if (!adding) return;
      run("layout.clone", { name, as: copyName(name, layouts()) });
      tree = layout();
    }
    const next = toggleSpot(tree, spot);
    if (next) run("layout.set", { layout: next });
  }

  toggleMetric(id) {
    const now = chosenMetrics();
    const next = now.includes(id) ? now.filter((m) => m !== id) : [...now, id];
    setShared(METRICS_KEY, METRICS.map((m) => m.id).filter((m) => next.includes(m)));
    this.fitPanels();
  }

  // The left panel grows or shrinks to the readings it now shows. Not the right one:
  // it draws the scrolling column and shares its sidebar by weight (placement.js).
  fitPanels() {
    const tree = layout();
    const r = readings(this.feed?.snap ?? null);
    if (!r) return;
    for (const spot of ["left"]) {
      const id = blockId(spot);
      const hit = findNode(tree, (n) => n.id === id);
      if (!hit || hit.parent?.type !== "column" || hit.parent.children.length < 2) continue;
      const px = views.panelHeight({ r, metrics: chosenMetrics(), top: r.terms ? {} : null });
      run("layout.resize", { id, px });
    }
  }

  render() {
    const t = theme();
    if (this.view === "menu") {
      const name = shared("layout");
      const copying = typeof name === "string" && this.shipped.has(name);
      const snap = this.feed?.snap ?? null;
      const r = readings(snap);
      return views.menu({
        t,
        // In its popup the menu fills it; placed anywhere else (a floating block) it keeps its width.
        width: props()?.overlay ? null : MENU.width,
        spots: this.spotStates(),
        metrics: chosenMetrics(),
        canControlFans: window()?.platform === "macos" && Boolean(r?.fan),
        note: copying ? `Herdr's own layouts are read-only, so your first pick makes a copy (${copyName(name, layouts())}) and shows it.` : null,
        dashKey: dashboardShortcut(),
        act: {
          place: (spot) => this.place(spot),
          metric: (id) => this.toggleMetric(id),
          dashboard: () => this.openDashboard(),
          fans: () => this.openFans(),
        },
      });
    }
    const ui = this.ui(t);
    if (this.view === "fans") {
      const fans = this.currentFans();
      const installed = this.fanState?.installed ?? ui.r?.fanControl?.installed ?? false;
      return views.fansPopup({
        ...ui,
        width: props()?.overlay ? null : FANS_POPUP.width,
        fans,
        fanRange: fans.length ? this.linkedRange(fans) : null,
        fanInstalled: Boolean(installed),
        fanSupported: window()?.platform === "macos",
        fanState: this.fanState,
        linkedSlider: this.linkedSlider,
        fanSliders: this.fanSliders ?? [],
      });
    }
    const variant = ui.variant;
    if (!this.view && !ui.placement && !["status", "tabs"].includes(ui.spot)) {
      const dock = currentSidebar(MOD);
      if (dock?.side === "right") ui.topBorder = false;
      ui.fold = sidebarButton(MOD, ui.width, { dock });
    }
    switch (variant) {
      case "dashboard":
        return views.dashboard(ui);
      case "drawer":
        return views.drawer(ui);
      case "strip":
        return views.strip(ui);
      case "rail":
        return views.rail(ui);
      case "column":
        return views.column(ui);
      default:
        return views.panel(ui);
    }
  }
}
