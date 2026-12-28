// The real views and their handlers, drawn into an in-memory builder (tests/stubs).
// This checks what is drawn and what clicks do; `herdr-app check` and a look in the
// app check that GPUI accepts it.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { world } from "herdr";
import { byId, ids, text, nodes } from "gpui-kit";
import Stats from "../mods/herdr-stats/main.js";
import * as views from "../mods/herdr-stats/views.js";
import { readings } from "../mods/herdr-stats/model.js";

const SNAP_TEXT = readFileSync(new URL("./fixtures/snapshot.json", import.meta.url), "utf8");
const MAIN = JSON.parse(readFileSync(new URL("./fixtures/layout-main.json", import.meta.url), "utf8"));
const SNAP_PATH = "/home/me/Library/Caches/herdr-stats/snapshot.json";

function reset(props = {}) {
  Object.assign(world, {
    props,
    checking: false,
    placement: null,
    layout: structuredClone(MAIN),
    layoutName: "mine",
    layouts: ["main", "mine"],
    shared: {},
    runs: [],
    overlays: [],
    closed: [],
    execs: [],
    files: { [SNAP_PATH]: SNAP_TEXT.replace(/"t": \d+/, `"t": ${Date.now()}`) },
    window: { platform: "macos", active: true },
    spaces: [{ id: "s1", name: "api", tabs: [{ id: "tb1", name: "tests" }] }],
    panes: [{ pane: "p1", terminal: "t4", tab: "tb1", title: "Retry the flaky auth test", program: { name: "Claude Code", agent: true }, focused: false }],
    agents: [{ address: "t4", pane: "p1", tab: "tb1", title: "Retry the flaky auth test", status: "working", program: { name: "Claude Code", agent: true } }],
    terminals: [{ address: "t7", parent: "t4", name: "build", program: { name: "cargo" } }],
    exec: async () => ({ code: 0, stdout: "", stderr: "" }),
  });
}

function cx() {
  const c = {
    tasks: [],
    notified: 0,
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
    for (let i = 0; i < 5; i++) await Promise.all(c.tasks.splice(0));
  };
  return c;
}

async function mount(props = {}, size = null) {
  reset(props);
  const view = new Stats();
  const c = cx();
  view.init(props, c);
  await c.settle();
  if (size) view.size = size;
  return { view, c, draw: () => view.render(c) };
}

test("a sidebar panel shows one line per reading, in the person's order", async () => {
  const { draw } = await mount({ spot: "left" }, { width: 268, height: 260 });
  const tree = draw();
  assert.deepEqual(ids(tree).filter((i) => i.startsWith("row-")), ["row-cpu", "row-mem", "row-gpu", "row-net", "row-temp", "row-top"]);
  assert.match(text(byId(tree, "row-cpu")), /37%/);
  assert.match(text(byId(tree, "row-mem")), /42\.4G/);
  assert.match(byId(tree, "row-cpu").tip, /busiest core 92% · performance 42% · efficiency 31%/);
});

test("the busiest-terminal line names it and goes there on click", async () => {
  const { draw } = await mount({ spot: "left" }, { width: 268, height: 260 });
  const top = byId(draw(), "row-top");
  assert.match(text(top), /cargo/);
  assert.match(text(top), /214%/);
  top.handlers.on_click();
  assert.deepEqual(world.runs.at(-1), ["terminal.peek", { terminal: "t7" }], "a sub-agent has no pane: peek");
});

test("a short panel drops the lines that don't fit, the core cells first", async () => {
  // 130 px leaves 79 for lines: three readings (75) fit only without the core cells (+14).
  const { draw } = await mount({ spot: "left" }, { width: 268, height: 130 });
  const tree = draw();
  assert.deepEqual(ids(tree).filter((i) => i.startsWith("row-")), ["row-cpu", "row-mem", "row-gpu"]);
  assert.ok(![...nodes(tree)].some((n) => n.calls.some((c) => c[0] === "h" && c[1] === 11)), "no core-cell row");
});

test("zoom is divided out of the reported size", async () => {
  const { view, draw } = await mount({ spot: "left" }, { width: 268 * 0.5, height: 130 * 0.5 });
  world.settings = { ...world.settings, zoom: 0.5 };
  try {
    const rows = ids(draw()).filter((i) => i.startsWith("row-"));
    assert.ok(rows.length >= 2, "at zoom 0.5 a 134x65 report is a 268x130 panel");
    assert.equal(view.variant(268, 130), "panel");
  } finally {
    world.settings = { ...world.settings, zoom: 1 };
  }
});

test("the look follows the room: rail, strip, panel, column, dashboard", async () => {
  const { view } = await mount({ spot: "left" });
  assert.equal(view.variant(60, 600), "rail");
  assert.equal(view.variant(400, 30), "strip");
  assert.equal(view.variant(268, 220), "panel");
  assert.equal(view.variant(300, 700), "column");
  assert.equal(view.variant(900, 600), "dashboard");
  const bar = await mount({ spot: "status" });
  assert.equal(bar.view.variant(380, 400), "strip", "a bar spot is a strip whatever its size");
  reset({ spot: "float" });
  world.placement = { edge: "right", align: "end", vertical: true, hovered: false, dragging: false };
  assert.equal(view.variant(200, 200), "drawer");
  world.placement = null;
});

test("the strip fits what the width allows, in order", async () => {
  const { draw, view } = await mount({ spot: "status" }, { width: 380, height: 28 });
  const tree = draw();
  const chips = ids(tree).filter((i) => i.startsWith("strip-") && i !== "strip-menu");
  assert.deepEqual(chips.slice(0, 3), ["strip-cpu", "strip-mem", "strip-gpu"]);
  view.size = { width: 150, height: 28 };
  assert.deepEqual(ids(draw()).filter((i) => i.startsWith("strip-") && i !== "strip-menu"), ["strip-cpu"]);
});

test("the rail shows each selected metric's icon above its compact value", async () => {
  const { draw } = await mount({ spot: "right" }, { width: 44, height: 500 });
  world.shared["herdr-stats.metrics"] = ["cpu", "mem", "gpu", "net", "disk", "temp", "top"];
  const tree = draw();
  const icons = { cpu: "cpu", mem: "memory", gpu: "gpu", net: "net", disk: "disk", temp: "temp", top: "terminal" };
  assert.deepEqual(ids(tree).filter(id => id.startsWith("rail-")), Object.keys(icons).map(id => `rail-${id}`));
  for (const [id, icon] of Object.entries(icons)) {
    const cell = byId(tree, `rail-${id}`);
    assert.equal(cell.kids[0].arg, `mods/herdr-stats/${icon}.svg`);
    assert.ok(cell.tip);
    assert.ok(cell.calls.some(([name]) => name === "w_full"));
    assert.ok(cell.calls.some(([name]) => name === "hover"));
  }
  assert.equal(text(byId(tree, "rail-cpu")), "37");
  assert.equal(text(byId(tree, "rail-mem")), "42.4");
  assert.match(byId(tree, "rail-mem").tip, /42\.4 GB of 64\.0 GB/);
});

test("the rail keeps units when RAM isn't measured in gigabytes", async () => {
  const { draw, view } = await mount({ spot: "right" }, { width: 44, height: 500 });
  const mem = view.feed.snap.mem;
  view.feed.snap.mem = { ...mem, used: 512 * 1024 ** 2 };
  assert.equal(text(byId(draw(), "rail-mem")), "512M");
  view.feed.snap.mem = { ...mem, used: 1024 ** 4, total: 2 * 1024 ** 4 };
  assert.equal(text(byId(draw(), "rail-mem")), "1.0T");
  view.feed.snap.mem = mem;
});

test("the busiest terminal opens directly from the rail and the column still lists all terminals", async () => {
  const { draw, view } = await mount({ spot: "right" }, { width: 44, height: 500 });
  const cell = byId(draw(), "rail-top");
  assert.match(cell.tip, /cargo in sub-agent · 214% CPU/);
  cell.handlers.on_click();
  assert.deepEqual(world.runs.at(-1), ["terminal.peek", { terminal: "t7" }]);
  assert.equal(view.ui({}).rows.length, 1);
  view.size = { width: 320, height: 500 };
  assert.deepEqual(view.ui({}).rows.map(row => row.address), ["t7", "t4", "t9"]);
});

test("the dashboard lists terminals by CPU; arrows choose and enter goes there", async () => {
  const { draw, view, c } = await mount({ overlay: "o9" }, { width: 860, height: 640 });
  const tree = draw();
  assert.ok(byId(tree, "term-t7") && byId(tree, "term-t4"));
  const order = ids(tree).filter((i) => i.startsWith("term-"));
  assert.deepEqual(order.slice(0, 2), ["term-t7", "term-t4"]);
  const root = byId(tree, "root");
  root.handlers.on_key_down({ key: "down" }, c);
  assert.equal(view.sel, 1);
  root.handlers.on_key_down({ key: "enter" }, c);
  assert.deepEqual(world.runs.at(-1), ["pane.focus", { terminal: "t4" }]);
  assert.deepEqual(world.closed, ["o9"], "going there closes the dashboard");
});

test("the dashboard asks the sampler for the process list", async () => {
  const { c, view } = await mount({ overlay: "o1" }, { width: 860, height: 640 });
  const { createFeed } = await import("../mods/herdr-stats/feed.js");
  view.feed = createFeed(view.deps()); // the shared one already asked, in an earlier test
  world.execs = [];
  c.timers[0].fn(c);
  await c.settle();
  assert.ok(world.execs.some(([cmd, args]) => cmd === "touch" && args[0].endsWith("/want-detail")));
});

test("the menu shows where the stats are, and a click puts them there", async () => {
  const { draw } = await mount({ view: "menu" });
  let tree = draw();
  assert.ok(byId(tree, "spot-left"));
  byId(tree, "spot-status").handlers.on_click(null, cx());
  const [name, args] = world.runs.at(-1);
  assert.equal(name, "layout.set");
  assert.ok(JSON.stringify(args.layout).includes('"stats-status"'));
  tree = draw();
  const checked = (id) => [...nodes(byId(tree, id))].some((n) => n.arg === "mods/herdr-stats/check.svg");
  assert.equal(checked("spot-status"), true);
  assert.equal(checked("spot-left"), false);
  byId(tree, "spot-status").handlers.on_click(null, cx());
  assert.ok(!JSON.stringify(world.layout).includes("stats-status"), "a second click takes it out");
});

test("on one of Herdr's own layouts the menu copies it first, and says so", async () => {
  const { draw, view } = await mount({ view: "menu" });
  world.layoutName = "main";
  view.shipped = new Set(["main"]);
  const tree = draw();
  assert.match(text(tree), /makes a copy \(main-stats\)/);
  byId(tree, "spot-left").handlers.on_click(null, cx());
  assert.deepEqual(world.runs.map((r) => r[0]), ["layout.clone", "layout.set"]);
  assert.deepEqual(world.runs[0][1], { name: "main", as: "main-stats" });
});

test("readings are chosen once for every copy, in a fixed order", async () => {
  const { draw } = await mount({ view: "menu" });
  byId(draw(), "metric-gpu").handlers.on_click(null, cx());
  assert.deepEqual(world.shared["herdr-stats.metrics.v3"], ["cpu", "mem", "battery", "mouse", "keyboard", "headphones", "net", "temp", "top"]);
  byId(draw(), "metric-disk").handlers.on_click(null, cx());
  assert.deepEqual(world.shared["herdr-stats.metrics.v3"], ["cpu", "mem", "battery", "mouse", "keyboard", "headphones", "net", "disk", "temp", "top"]);
});

test("toggling a reading resizes a sidebar panel to fit", async () => {
  const { draw } = await mount({ view: "menu" });
  world.layout.children[0].children.splice(2, 0, { id: "stats-left", type: "block", size: { px: 216 }, content: { mod: "herdr-stats", props: { spot: "left" } } });
  byId(draw(), "metric-disk").handlers.on_click(null, cx());
  const resize = world.runs.find((r) => r[0] === "layout.resize");
  assert.equal(resize[1].id, "stats-left");
  assert.ok(resize[1].px > 216);
});

test("panel height is the header and every line it would show", () => {
  const r = readings(JSON.parse(SNAP_TEXT));
  const h6 = views.panelHeight({ r, metrics: ["cpu", "mem", "gpu", "net", "temp", "top"], top: {} });
  const h1 = views.panelHeight({ r, metrics: ["cpu"], top: {} });
  assert.equal(h1, 41 + 10 + 25 + 14);
  assert.equal(h6, h1 + 5 * 25);
});

test("every place shows each disk", () => {
  const snap = { ...JSON.parse(SNAP_TEXT), volumes: [{ name: "workspace", mount: "/Users/sam/workspace", total: 2e12, used: 1e11, available: 1.9e12 }] };
  const one = readings(JSON.parse(SNAP_TEXT));
  const two = readings(snap);
  const height = (r) => views.panelHeight({ r, metrics: ["disk"], top: null });
  assert.equal(height(two) - height(one), 25, "one more line in the panel");
  const fits = (r, width) => views.stripItems({ r, metrics: ["disk"] }, width);
  assert.deepEqual([fits(one, 80), fits(two, 80), fits(two, 110)], [["disk"], [], ["disk"]]);
});

test("the rail and the dashboard tell the disks apart", async () => {
  const volumes = [{ name: "workspace", mount: "/Users/sam/workspace", total: 2e12, used: 1e11, available: 1.9e12 }];
  const rail = await mount({ spot: "left" }, { width: 60, height: 500 });
  world.shared["herdr-stats.metrics"] = ["disk"];
  rail.view.feed.snap.volumes = volumes;
  const tree = rail.draw();
  assert.deepEqual(ids(tree).filter((id) => id.startsWith("rail-")), ["rail-disk", "rail-disk-2"]);
  assert.equal(byId(tree, "rail-disk-2").kids[0].arg, "mods/herdr-stats/folder.svg");
  assert.match(byId(tree, "rail-disk-2").tip, /Workspace · .* free/);
  const ui = { t: new Proxy({}, { get: () => "#808080" }), mono: "m", r: readings({ ...JSON.parse(SNAP_TEXT), volumes }) };
  assert.deepEqual(ui.r.disks.map((d) => /Disk · (Internal|Workspace)/.exec(text(views.diskSection(ui, 320, d)))[1]), ["Internal", "Workspace"]);
  delete rail.view.feed.snap.volumes;
});

test("while the sampler starts, and when it can't, the panel says so", async () => {
  reset({ spot: "left" });
  world.files = {};
  world.exec = () => Promise.reject(new Error("No such file or directory (os error 2)"));
  const view = new Stats();
  const c = cx();
  view.init({ spot: "left" }, c);
  view.size = { width: 268, height: 216 };
  // A feed shared by every copy outlives this test's mount: give this one a feed of its own.
  const { createFeed } = await import("../mods/herdr-stats/feed.js");
  view.feed = createFeed({ ...view.deps(), now: () => Date.now() });
  assert.match(text(view.render(c)), /Reading the machine/);
  view.feed.ensure((body) => c.spawn(body));
  await c.settle();
  const tree = view.render(c);
  assert.match(text(tree), /The sampler didn't start/);
  assert.match(byId(tree, "problem").tip, /No such file/);
});

test("in the background a sidebar redraws at most every 5 s; the dashboard keeps up", async () => {
  const { c, view } = await mount({ spot: "left" });
  const before = c.notified;
  world.window = { platform: "macos", active: false };
  view.seen = "something-else";
  view.readAt = Date.now();
  world.files[SNAP_PATH] = SNAP_TEXT.replace(/"t": \d+/, `"t": ${Date.now() + 1}`);
  let reads = 0;
  view.feed = { read: async () => { reads++; return JSON.parse(world.files[SNAP_PATH]); }, checkIn() {}, ensure() {}, stale: () => false };
  view.tick(c);
  await c.settle();
  assert.equal(c.notified, before, "skipped: read less than 5 s ago");
  assert.equal(reads, 0);
  view.readAt = Date.now() - 6000;
  view.tick(c);
  await c.settle();
  assert.equal(c.notified, before + 1);
});

test("the drawer puts its figures on the edge side, where they peek", async () => {
  const { view, c } = await mount({ spot: "float" });
  const row = (edge) => {
    world.placement = { edge, align: "end", vertical: true, hovered: false, dragging: false };
    const kids = byId(view.render(c), "drawer-cpu").kids;
    return kids.map((k) => (/%/.test(text(k)) && text(k).length < 12 ? "figure" : "chart"));
  };
  try {
    assert.deepEqual(row("right"), ["chart", "figure"]);
    assert.deepEqual(row("left"), ["figure", "chart"]);
  } finally {
    world.placement = null;
  }
});

test("the sensor line is the icon and each reading, in order, as many as fit", async () => {
  const { draw, view } = await mount({ spot: "left" }, { width: 268, height: 260 });
  const row = byId(draw(), "row-temp");
  const shown = (tree) => ids(tree).filter((i) => i.startsWith("sensor-"));
  assert.deepEqual(shown(row), ["sensor-cpu", "sensor-soc", "sensor-ssd", "sensor-battery"]);
  assert.match(text(row), /^CPU 41° SoC 38° SSD 34° Bat 29°$/);
  assert.doesNotMatch(text(row), /Sensors/, "no label: the icon says it");
  assert.match(row.tip, /Battery 29° · fastest fan 2\.4k rpm/, "the tooltip still has everything");
  view.size = { width: 400, height: 260 };
  assert.deepEqual(shown(byId(draw(), "row-temp")).at(-1), "sensor-fan", "wider: the fan joins");
  view.size = { width: 150, height: 260 };
  assert.deepEqual(shown(byId(draw(), "row-temp")), ["sensor-cpu", "sensor-soc"]);
});

test("in a narrow column the terminal table keeps only CPU, so names have room", async () => {
  const { terminalSection } = views;
  const ui = { t: new Proxy({}, { get: () => "#808080" }), mono: "m", r: readings(JSON.parse(SNAP_TEXT)), sel: 0, act: {} };
  ui.rows = [{ address: "t7", name: "cargo", where: "shop › build", title: "", cpu: 2.1, rss: 1e8, procs: 3, program: null }];
  const narrow = text(terminalSection(ui, 280));
  assert.match(narrow, /CPU/);
  assert.doesNotMatch(narrow, /Memory|Procs/);
  assert.match(text(terminalSection(ui, 420)), /Memory.*Procs/);
});

test("folding the right sidebar respects a larger layout minimum and saves the open width", async () => {
  const { draw, c } = await mount({ spot: "right" }, { width: 302, height: 500 });
  const sidebar = { id: "sidebar-right", type: "column", size: { px: 302 }, min: 44, children: [
    { id: "stats-right", content: { mod: "herdr-stats", props: { spot: "right" } } },
  ] };
  world.layout.children.push(sidebar);
  for (const min of [44, 60]) {
    sidebar.min = min;
    byId(draw(), "collapse").handlers.on_click(null, c);
    assert.deepEqual(world.runs.at(-1), ["layout.resize", { id: sidebar.id, px: min }]);
    assert.equal(world.shared["sidebar.width.sidebar-right"], 302);
  }
});

test("a short folded System panel keeps its expand button and accepts the width saved by a sibling", async () => {
  const { draw, c } = await mount({ spot: "right" }, { width: 52, height: 48 });
  world.layout.children.push({ id: "sidebar-right", type: "column", size: { px: 52 }, children: [
    { id: "prs", hidden: true, content: { mod: "github-prs" } },
    { id: "stats-right", content: { mod: "herdr-stats", props: { spot: "right" } } },
    { id: "running-right", content: { mod: "running", props: { spot: "right" } } },
  ] });
  world.shared["sidebar.width.sidebar-right"] = 425;
  byId(draw(), "rail-cpu").handlers.on_click(null, c);
  assert.deepEqual(world.runs, [["mod.open", { name: "herdr-stats" }]]);
  byId(draw(), "expand").handlers.on_click(null, c);
  assert.deepEqual(world.runs.at(-1), ["layout.resize", { id: "sidebar-right", px: 425 }]);
});

test("battery charge stays visible in a narrow sensor row and in a battery-only dashboard", () => {
  const ui = { t: new Proxy({}, { get: () => "#808080" }), mono: "m", metrics: ["temp"] };
  for (const temp of [{ cpu: 45, battery: 29 }, {}]) {
    ui.r = readings({ temp, battery: { percent: 0, state: "charging" } });
    assert.equal(text(views.sensorReadings(ui, 48)[0]), "0%");
    assert.match(text(views.sensorSection(ui, 320)), /Battery charge 0% · charging/);
    assert.deepEqual(views.stripItems(ui, 120), ["temp"]);
  }
  assert.equal(readings({}).battery, null);
  assert.equal(readings({ battery: { percent: 101 } }).battery, null);
});

test("the folded sidebar shows Battery independently of Sensors and remembers an explicit opt-out", async () => {
  const { draw, view } = await mount({ spot: "right" }, { width: 52, height: 400 });
  const snapshot = { ...JSON.parse(SNAP_TEXT), battery: { percent: 0, state: "charging" } };
  view.feed = { snap: snapshot, stale: () => false };
  world.shared["herdr-stats.metrics"] = ["mem", "temp"];
  let cell = byId(draw(), "rail-battery");
  assert.equal(text(cell), "0%");
  assert.equal(cell.kids[0].arg, "mods/herdr-stats/battery-charging.svg");
  for (const state of ["discharging", "charged", "AC attached"]) {
    snapshot.battery.state = state;
    assert.equal(byId(draw(), "rail-battery").kids[0].arg, "mods/herdr-stats/battery.svg");
  }
  assert.match(cell.tip, /charging/);
  assert.ok(byId(draw(), "rail-temp"));
  view.toggleMetric("temp");
  assert.ok(byId(draw(), "rail-battery"));
  assert.ok(!byId(draw(), "rail-temp"));
  view.toggleMetric("battery");
  assert.ok(!byId(draw(), "rail-battery"));
  view.toggleMetric("battery");
  delete snapshot.battery;
  assert.ok(!byId(draw(), "rail-battery"));
});

test("the right sidebar omits the top border in both rail and panel views, while the left sidebar keeps it", async () => {
  const hasBorderT = (tree) => (tree.calls ?? []).some((c) => c[0] === "border_t");
  const rightRail = await mount({ spot: "right" }, { width: 52, height: 400 });
  assert.equal(hasBorderT(rightRail.draw()), false);
  const rightPanel = await mount({ spot: "right" }, { width: 268, height: 260 });
  assert.equal(hasBorderT(rightPanel.draw()), false);
  const leftRail = await mount({ spot: "left" }, { width: 52, height: 400 });
  assert.equal(hasBorderT(leftRail.draw()), true);
  const leftPanel = await mount({ spot: "left" }, { width: 268, height: 260 });
  assert.equal(hasBorderT(leftPanel.draw()), true);
});

test("the folded sidebar and panel show mouse, keyboard, and headphones battery levels and respect opt-outs", async () => {
  const { draw, view } = await mount({ spot: "right" }, { width: 52, height: 500 });
  const snapshot = {
    ...JSON.parse(SNAP_TEXT),
    battery: { percent: 100, state: "charged" },
    peripherals: [
      { kind: "mouse", name: "MX Master 3S", percent: 30, state: "charging", charging: true },
      { kind: "keyboard", name: "Keychron V2 Max", percent: 84, state: "discharging", charging: false },
      { kind: "headphones", name: "AirPods Pro", percent: 15, state: "L 15% · R 20%", charging: false },
    ],
  };
  view.feed = { snap: snapshot, stale: () => false };
  world.shared["herdr-stats.metrics"] = ["cpu", "mem", "temp", "top"];
  const tree = draw();
  const mouse = byId(tree, "rail-mouse");
  const keyboard = byId(tree, "rail-keyboard");
  const headphones = byId(tree, "rail-headphones");
  assert.equal(text(mouse), "30%");
  assert.equal(mouse.kids[0].arg, "mods/herdr-stats/mouse.svg");
  assert.match(mouse.tip, /MX Master 3S · 30% · charging/);
  assert.equal(text(keyboard), "84%");
  assert.equal(keyboard.kids[0].arg, "mods/herdr-stats/keyboard.svg");
  assert.match(keyboard.tip, /Keychron V2 Max · 84%/);
  assert.equal(text(headphones), "15%");
  assert.equal(headphones.kids[0].arg, "mods/herdr-stats/headphones.svg");
  assert.match(headphones.tip, /AirPods Pro · 15% · L 15% · R 20%/);

  // Toggling off keyboard hides only keyboard and persists in v3.
  view.toggleMetric("keyboard");
  assert.ok(byId(draw(), "rail-mouse"));
  assert.ok(!byId(draw(), "rail-keyboard"));
  assert.ok(byId(draw(), "rail-headphones"));
});

test("check mode does not start a helper, sampler or heartbeat", async () => {
  for (const props of [{spot:"right"}, {view:"fans"}, {overlay:"dashboard"}]) {
    reset(props);
    world.checking = true;
    const c = cx();
    const view = new Stats();
    view.init(props, c);
    await c.settle();
    assert.equal(world.execs.length, 0);
    assert.equal(c.timers.length, 0);
    assert.ok(view.render(c));
  }
});

test("hidden ancestors pause the sampler lease and background throttling runs before reading", async () => {
  const { c, view } = await mount({ spot: "right" });
  const col = { id: "sidebar-right", hidden: true, type: "column", children: [
    { id: "stats-right", content: { mod: "herdr-stats", props: {spot:"right"} } },
  ] };
  world.layout = { type: "row", children: [col] };
  const events = [];
  view.feed = {
    read: async () => { events.push("read"); return { t: Date.now() }; },
    checkIn() { events.push("alive"); }, ensure() { events.push("ensure"); }, stale: () => false,
  };
  view.tick(c);
  await c.settle();
  assert.deepEqual(events, []);
  col.hidden = false;
  world.window.active = false;
  view.tick(c);
  await c.settle();
  view.tick(c);
  await c.settle();
  assert.deepEqual(events, ["alive", "read", "ensure", "alive"]);
  world.window.active = true;
  view.tick(c);
  await c.settle();
  assert.equal(events.filter(x => x === "read").length, 2);
});

test("one minute of folded Stats reads 12 times in background and does no work in focus mode", async t => {
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const { view, c } = await mount({ spot: "right" }, { width: 52, height: 480 });
  const column = { id: "sidebar-right", type: "column", children: [
    { id: "stats-right", content: { mod: "herdr-stats", props: { spot: "right" } } },
  ] };
  world.layout = { type: "row", children: [column] };
  world.window.active = false;
  let reads = 0;
  let checks = 0;
  view.feed = {
    read: async () => { reads++; return { t: now }; },
    checkIn() { checks++; }, ensure() {}, stale: () => false,
  };
  const timer = c.timers[0];
  const minute = async () => {
    for (let elapsed = 0; elapsed < 60_000; elapsed += timer.ms) {
      now += timer.ms;
      timer.fn(c);
      await c.settle();
    }
  };
  await minute();
  assert.equal(reads, 12);
  column.hidden = true;
  const before = checks;
  await minute();
  assert.equal(reads, 12);
  assert.equal(checks, before);
  column.hidden = false;
  world.window.active = true;
  now += timer.ms;
  timer.fn(c);
  await c.settle();
  assert.equal(reads, 13);
});
