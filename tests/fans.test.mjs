// Fan control model helpers, client protocol, popup views, and entry points.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { world } from "herdr";
import { byId, text } from "gpui-kit";
import Stats from "../mods/herdr-stats/main.js";
import { createFanClient } from "../mods/herdr-stats/fans.js";
import { presetRpm, sliderToRpm, rpmToSlider, activePreset, readings } from "../mods/herdr-stats/model.js";

const SNAP_BASE = JSON.parse(readFileSync(new URL("./fixtures/snapshot.json", import.meta.url), "utf8"));
const MAIN = JSON.parse(readFileSync(new URL("./fixtures/layout-main.json", import.meta.url), "utf8"));
const SNAP_PATH = "/home/me/Library/Caches/herdr-stats/snapshot.json";

function makeSnap(overrides = {}) {
  return {
    ...SNAP_BASE,
    t: Date.now(),
    fans: [
      { id: 0, rpm: 2800, min: 2300, max: 7800, target: 2800, fraction: 2800 / 7800, mode: "auto" },
      { id: 1, rpm: 3100, min: 2300, max: 7800, target: 3100, fraction: 3100 / 7800, mode: "auto" },
    ],
    fan_control: { installed: true, socket: true },
    ...overrides,
  };
}

function reset(props = {}, snap = makeSnap()) {
  Object.assign(world, {
    props,
    placement: null,
    layout: structuredClone(MAIN),
    layoutName: "mine",
    layouts: ["main", "mine"],
    shared: {},
    runs: [],
    overlays: [],
    closed: [],
    execs: [],
    files: { [SNAP_PATH]: JSON.stringify(snap) },
    window: { platform: "macos", active: true },
    spaces: [],
    panes: [],
    agents: [],
    terminals: [],
    exec: async () => ({ code: 0, stdout: "", stderr: "" }),
  });
}

function cx() {
  const c = {
    tasks: [],
    notified: 0,
    stopped: false,
    timers: [],
    spawn(body) {
      const p = Promise.resolve().then(() => body(c));
      c.tasks.push(p);
      return { cancel() {}, is_done: () => false };
    },
    timer: { every: (ms, fn) => c.timers.push({ ms, fn }), after: () => {} },
    focus_handle: () => ({ focus() {} }),
    notify() {
      c.notified++;
    },
    sleep: async () => {},
    stop_propagation() {
      c.stopped = true;
    },
  };
  c.settle = async () => {
    for (let i = 0; i < 6; i++) await Promise.all(c.tasks.splice(0));
  };
  return c;
}

async function mount(props = {}, { size = null, snap = makeSnap(), exec = null } = {}) {
  reset(props, snap);
  if (exec) world.exec = exec;
  const view = new Stats();
  const c = cx();
  view.init(props, c);
  if (size) view.size = size;
  await c.settle();
  return { view, c, draw: () => view.render(c) };
}

test("presetRpm, slider mapping, and activePreset stay within hardware bounds", () => {
  assert.equal(presetRpm(2300, 7800, "low"), 2300);
  assert.equal(presetRpm(2300, 7800, "medium"), 4775);
  assert.equal(presetRpm(2300, 7800, "high"), 6425);
  assert.equal(presetRpm(2300, 7800, "max"), 7800);
  assert.equal(presetRpm(2300, 7800, "auto"), null);

  assert.equal(sliderToRpm(0, 2300, 7800), 2300);
  assert.equal(sliderToRpm(1000, 2300, 7800), 7800);
  assert.equal(sliderToRpm(500, 2300, 7800), 5050);
  assert.equal(rpmToSlider(2300, 2300, 7800), 0);
  assert.equal(rpmToSlider(7800, 2300, 7800), 1000);
  assert.equal(rpmToSlider(5050, 2300, 7800), 500);

  const autoFans = [
    { min: 2300, max: 7800, rpm: 2800, target: 2800, mode: "auto" },
    { min: 2300, max: 7800, rpm: 3100, target: 3100, mode: "system" },
  ];
  assert.equal(activePreset(autoFans), "auto");
  assert.equal(activePreset(autoFans.map((f) => ({ ...f, mode: "manual", target: 7800 }))), "max");
  assert.equal(activePreset(autoFans.map((f) => ({ ...f, mode: "manual", target: 4000 }))), null);
});

test("readings expose detailed fans and fanControl status", () => {
  const r = readings(makeSnap({
    fans: [{ id: 0, rpm: 4500, min: 2300, max: 7800, target: 4500, fraction: 0.577, mode: "manual" }],
    fan_control: { installed: true, socket: true },
  }));
  assert.equal(r.fan.manual, true);
  assert.equal(r.fan.fans.length, 1);
  assert.equal(r.fan.fans[0].min, 2300);
  assert.equal(r.fan.fans[0].max, 7800);
  assert.deepEqual(r.fanControl, { installed: true, socket: true });
});

test("fanClient talks to herdr-stats-fan client and uses quoted osascript argv for install", async () => {
  const calls = [];
  const client = createFanClient({
    platform: "macos",
    bin: "/Users/me/mods/herdr-stats/bin/herdr-stats-fan",
    exec: async (cmd, args) => {
      calls.push([cmd, args]);
      if (cmd === "osascript") {
        if (args[1].includes("uninstall")) return { code: 1, stdout: "", stderr: "User canceled. (-128)" };
        return { code: 0, stdout: JSON.stringify({ ok: true, mode: "auto", fans: [] }), stderr: "" };
      }
      return { code: 0, stdout: JSON.stringify({ ok: true, mode: "manual", fans: [] }), stderr: "" };
    },
  });

  assert.equal((await client.setPreset("max")).ok, true);
  assert.deepEqual(calls.at(-1), ["/Users/me/mods/herdr-stats/bin/herdr-stats-fan", ["client", "preset", "max"]]);

  assert.equal((await client.setTargets([{ id: 0, rpm: 4200.4 }, { id: 1, rpm: 4600.6 }])).ok, true);
  assert.deepEqual(calls.at(-1), ["/Users/me/mods/herdr-stats/bin/herdr-stats-fan", ["client", "set", "0", "4200", "1", "4601"]]);

  const installed = await client.install();
  assert.equal(installed.ok, true);
  assert.equal(calls.at(-1)[0], "osascript");
  assert.equal(calls.at(-1)[1].at(-1), "/Users/me/mods/herdr-stats/bin/herdr-stats-fan");

  const cancelled = await client.uninstall();
  assert.equal(cancelled.ok, false);
  assert.equal(cancelled.cancelled, true);
  assert.equal(cancelled.error, null);
});

test("clicking the fan item in panel, dashboard, rail, strip, and menu opens the fan popup", async () => {
  // Panel: sensor-fan stops propagation so row-temp does not open the dashboard.
  const panel = await mount({ spot: "left" }, { size: { width: 420, height: 260 } });
  const fanNode = byId(panel.draw(), "sensor-fan");
  assert.ok(fanNode);
  const clickCx = cx();
  fanNode.handlers.on_click(null, clickCx);
  assert.equal(clickCx.stopped, true);
  assert.deepEqual(world.overlays.at(-1).props, { view: "fans" });

  // Dashboard: sensor-fan-chip opens the fan popup.
  const dash = await mount({ overlay: "o1" }, { size: { width: 860, height: 640 } });
  const chip = byId(dash.draw(), "sensor-fan-chip");
  assert.ok(chip);
  chip.handlers.on_click();
  assert.deepEqual(world.overlays.at(-1).props, { view: "fans" });

  // Rail with optional "fan" metric enabled.
  const rail = await mount({ spot: "right" }, { size: { width: 52, height: 500 } });
  world.shared["herdr-stats.metrics.v3"] = ["cpu", "fan"];
  const railFan = byId(rail.draw(), "rail-fan");
  assert.ok(railFan);
  railFan.handlers.on_click();
  assert.deepEqual(world.overlays.at(-1).props, { view: "fans" });

  // Strip with optional "fan" metric enabled.
  const strip = await mount({ spot: "status" }, { size: { width: 400, height: 28 } });
  world.shared["herdr-stats.metrics.v3"] = ["cpu", "fan"];
  const stripFan = byId(strip.draw(), "strip-fan");
  assert.ok(stripFan);
  stripFan.handlers.on_click();
  assert.deepEqual(world.overlays.at(-1).props, { view: "fans" });

  // Menu shows Fan control… and opens the fan popup.
  const menu = await mount({ view: "menu", overlay: "om" });
  const menuFans = byId(menu.draw(), "menu-fans");
  assert.ok(menuFans);
  menuFans.handlers.on_click(null, cx());
  assert.deepEqual(world.closed, ["om"]);
  assert.deepEqual(world.overlays.at(-1).props, { view: "fans" });
});

test("fan popup prompts to install the helper when not installed, and runs osascript on click", async () => {
  const snap = makeSnap({ fan_control: { installed: false, socket: false } });
  const { draw, c } = await mount({ view: "fans", overlay: "of" }, {
    snap,
    exec: async (cmd, args) => {
      if (cmd === "osascript") {
        return { code: 0, stdout: JSON.stringify({ ok: true, mode: "auto", fans: snap.fans }), stderr: "" };
      }
      return { code: 1, stdout: JSON.stringify({ ok: false, error: "cannot connect" }), stderr: "" };
    },
  });
  let tree = draw();
  const btn = byId(tree, "fans-install");
  assert.ok(btn, "install button shown when helper is missing");
  assert.match(text(tree), /Enable fan control/);

  btn.handlers.on_click(null, c);
  await c.settle();
  assert.ok(world.execs.some(([cmd]) => cmd === "osascript"));
  tree = draw();
  assert.ok(byId(tree, "fan-preset-auto"), "switches straight to controls after install");
});

test("fan popup presets, linked slider, and per-fan sliders drive herdr-stats-fan", async () => {
  const snap = makeSnap({ fan_control: { installed: true, socket: true } });
  const { view, draw, c } = await mount({ view: "fans", overlay: "of" }, {
    snap,
    exec: async (cmd, args) => {
      if (args?.[0] === "client" && args[1] === "preset" && args[2] === "max") {
        return {
          code: 0,
          stdout: JSON.stringify({
            ok: true,
            mode: "manual",
            fans: snap.fans.map((f) => ({ ...f, rpm: 7800, target: 7800, fraction: 1, mode: "manual" })),
          }),
          stderr: "",
        };
      }
      if (args?.[0] === "client" && args[1] === "set_all") {
        const rpm = Number(args[2]);
        return {
          code: 0,
          stdout: JSON.stringify({
            ok: true,
            mode: "manual",
            fans: snap.fans.map((f) => ({ ...f, rpm, target: rpm, fraction: rpm / f.max, mode: "manual" })),
          }),
          stderr: "",
        };
      }
      if (args?.[0] === "client" && args[1] === "set") {
        const id = Number(args[2]);
        const rpm = Number(args[3]);
        return {
          code: 0,
          stdout: JSON.stringify({
            ok: true,
            mode: "manual",
            fans: snap.fans.map((f) => (f.id === id ? { ...f, rpm, target: rpm, fraction: rpm / f.max, mode: "manual" } : f)),
          }),
          stderr: "",
        };
      }
      if (args?.[0] === "client" && args[1] === "status") {
        return { code: 0, stdout: JSON.stringify({ ok: true, mode: "auto", fans: snap.fans }), stderr: "" };
      }
      return { code: 0, stdout: JSON.stringify({ ok: true, mode: "auto", fans: snap.fans }), stderr: "" };
    },
  });

  // Click Max preset.
  byId(draw(), "fan-preset-max").handlers.on_click(null, c);
  await c.settle();
  assert.ok(world.execs.some(([, args]) => args?.[1] === "preset" && args?.[2] === "max"));
  assert.match(text(draw()), /Manual/);

  // Drag linked slider to 50% (5050 RPM).
  view.linkedSlider.drag(500, c);
  await c.settle();
  assert.ok(world.execs.some(([, args]) => args?.[1] === "set_all" && args?.[2] === "5050"));

  // Unlink fans and drag Fan 2 independently to 75% (6450 RPM).
  byId(draw(), "fan-link-toggle").handlers.on_click(null, c);
  assert.equal(view.fanState.linked, false);
  assert.ok(byId(draw(), "fan-slider-0-thumb") && byId(draw(), "fan-slider-1-thumb"));
  view.fanSliders[1].drag(750, c);
  await c.settle();
  assert.ok(world.execs.some(([, args]) => args?.[1] === "set" && args?.[2] === "1" && args?.[3] === "6450"));

  // Esc closes the popup.
  byId(draw(), "root").handlers.on_key_down({ key: "escape" }, c);
  assert.deepEqual(world.closed, ["of"]);
});
