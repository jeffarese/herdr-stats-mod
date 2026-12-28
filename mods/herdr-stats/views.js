// Every way the stats can look. Each view takes `ui` (what to show, how big,
// what clicks do) and returns elements; main.js decides which one a copy is.

import { div, svg, image } from "gpui-kit";
import { h_flex, v_flex, Slider, SliderTrack, SliderIndicator, SliderThumb } from "gpui-base";
import { alpha, sparkline, mirrored, bar, stacked, coreCells, cellsIn } from "./charts.js";
import { bytes, rate, pct, cores as coreLoad, degrees, uptime, rpm } from "./format.js";
import { METRICS, PERIPHERAL_KINDS, FAN_PRESETS, activePreset, poolCores, busiest } from "./model.js";
import { SPOTS } from "./placement.js";

const ICON = (name) => `mods/herdr-stats/${name}.svg`;
const HUE = { cpu: "ansi4", mem: "ansi5", battery: "ansi2", gpu: "ansi2", disk: "ansi6", fan: "ansi6", rx: "ansi6", tx: "ansi4" };
const PERIPHERAL = {
  mouse: { label: "Mouse", icon: "mouse", railSize: 14 },
  keyboard: { label: "Keyboard", icon: "keyboard", railSize: 15 },
  headphones: { label: "Headphones", icon: "headphones", railSize: 14 },
};
const hasTopBorder = (ui) => ui.topBorder ?? ui.spot !== "right";
const peripheralId = (kind, index) => (index === 0 ? kind : `${kind}-${index + 1}`);

export function tone(t, kind, level) {
  if (level === "crit") return t.ansi1 ?? t.blocked;
  if (level === "warn") return t.ansi3 ?? t.working;
  return t[HUE[kind]] ?? t.accent;
}
const textTone = (t, level) => (level === "crit" ? t.ansi1 ?? t.blocked : level === "warn" ? t.ansi3 ?? t.working : t.foreground);
const track = (t) => alpha(t.foreground, 0.09);

function programIcon(p, size, color) {
  if (!p?.icon) return svg(ICON("terminal")).size(size).flex_none().text_color(color);
  return p.tint ? svg(p.icon).size(size).flex_none().text_color(p.color ?? color) : image(p.icon).w(size).h(size).flex_none();
}

// What a copy says while there are no numbers to show.
function waiting(ui) {
  const { t } = ui;
  if (ui.problem) {
    return h_flex()
      .id("problem")
      .gap(8)
      .items_center()
      .text_size(11.5)
      .text_color(t.muted)
      .cursor_pointer()
      .on_click(() => ui.act.dashboard())
      .tooltip(ui.problem.detail ?? ui.problem.text)
      .child(div().size(7).rounded(4).flex_none().bg(t.ansi3 ?? t.working))
      .child(div().min_w(0).truncate().child(ui.problem.text));
  }
  return h_flex()
    .gap(8)
    .items_center()
    .text_size(11.5)
    .text_color(t.dim)
    .child(div().size(7).rounded(4).flex_none().bg(t.accent).loop("opacity", { from: 0.25, to: 1, period: 1200 }))
    .child("Reading the machine…");
}

// ---------------------------------------------------------------------------
// The sidebar panel: a header like Herdr's own lists, then one line per reading.

const PANEL = { pad: 16, header: 41, row: 22, rowGap: 3, coreRow: 11, label: 50, value: 44, gap: 8, icon: 13, bottom: 10 };

function panelRows(ui) {
  const { r, metrics } = ui;
  const rows = [];
  for (const m of metrics) {
    if (m === "cpu") {
      rows.push({ id: "cpu", h: PANEL.row });
      if (r.cpu.cores.length > 1) rows.push({ id: "cores", h: PANEL.coreRow, optional: true });
    } else if (m === "mem" && r.mem) rows.push({ id: "mem", h: PANEL.row });
    else if (m === "battery" && r.battery) rows.push({ id: "battery", h: PANEL.row });
    else if (PERIPHERAL_KINDS.includes(m) && r[m]?.length) {
      r[m].forEach((dev, i) => rows.push({ id: peripheralId(m, i), kind: "peripheral", dev, h: PANEL.row }));
    } else if (m === "gpu" && r.gpu) rows.push({ id: "gpu", h: PANEL.row });
    else if (m === "net" && r.net) rows.push({ id: "net", h: PANEL.row });
    else if (m === "disk") r.disks.forEach((disk) => rows.push({ id: disk.id, kind: "disk", disk, h: PANEL.row }));
    else if (m === "temp" && (r.battery || r.temp || r.fan)) rows.push({ id: "temp", h: PANEL.row });
    else if (m === "fan" && r.fan) rows.push({ id: "fan", h: PANEL.row });
    else if (m === "top" && ui.top) rows.push({ id: "top", h: PANEL.row });
  }
  return rows;
}

/** The rows that fit in `height`, in the person's order; when not all fit, the core cells go first. */
export function fitRows(rows, height) {
  const room = height - PANEL.header - PANEL.bottom;
  const need = (list) => list.reduce((a, r) => a + r.h + PANEL.rowGap, 0);
  const list = need(rows) <= room ? rows : rows.filter((r) => !r.optional);
  const out = [];
  let used = 0;
  for (const row of list) {
    if (used + row.h + PANEL.rowGap > room) break;
    used += row.h + PANEL.rowGap;
    out.push(row);
  }
  return out;
}

/** The height the panel needs for every row it would show: for sizing its block. */
export function panelHeight(ui) {
  return PANEL.header + PANEL.bottom + panelRows(ui).reduce((a, r) => a + r.h + PANEL.rowGap, 0);
}

export function panel(ui) {
  const { t, r, mono } = ui;
  const inner = Math.max(80, ui.width - PANEL.pad * 2);
  const labels = ui.width >= 236;
  const chartW = Math.max(16, inner - PANEL.icon - PANEL.gap - (labels ? PANEL.label + PANEL.gap : 0) - PANEL.gap - PANEL.value);
  const lead = PANEL.icon + PANEL.gap + (labels ? PANEL.label + PANEL.gap : 0);

  const line = (id, icon, label, chart, value, valueColor, tooltip, onClick = () => ui.act.dashboard()) =>
    h_flex()
      .id(`row-${id}`)
      .h(PANEL.row)
      .flex_none()
      .items_center()
      .gap(PANEL.gap)
      .rounded(6)
      .cursor_pointer()
      .on_click(onClick)
      .when(Boolean(tooltip), (el) => el.tooltip(tooltip))
      .child(icon)
      .when(labels, (el) => el.child(div().w(PANEL.label).flex_none().truncate().text_size(11.5).text_color(t.muted).child(label)))
      .child(h_flex().w(chartW).flex_none().items_center().child(chart))
      .child(div().w(PANEL.value).flex_none().text_right().font_family(mono).text_size(11.5).text_color(valueColor).child(value));
  const glyph = (name) => svg(ICON(name)).size(PANEL.icon).flex_none().text_color(t.dim);

  const draw = {
    cpu: () =>
      line(
        "cpu",
        glyph("cpu"),
        "CPU",
        sparkline(r.cpu.hist, { width: chartW, height: 14, color: tone(t, "cpu", r.cpu.level) }),
        pct(r.cpu.value),
        textTone(t, r.cpu.level),
        cpuTip(r),
      ),
    cores: () => {
      const { cells, split } = poolCores(r.cpu.cores, cellsIn(chartW, 3, 2), r.cpu.pcores);
      return h_flex()
        .h(PANEL.coreRow)
        .flex_none()
        .items_center()
        .child(div().w(lead).flex_none())
        .child(coreCells(cells, split, { width: chartW, height: 8, gap: 2, clusterGap: 5, track: track(t), colorOf: (v) => alpha(tone(t, "cpu", v >= 0.9 ? "crit" : v >= 0.7 ? "warn" : "ok"), 0.9) }));
    },
    mem: () =>
      line(
        "mem",
        glyph("memory"),
        "Memory",
        memoryBar(t, r.mem, chartW, 5),
        bytes(r.mem.used, { compact: true }),
        textTone(t, r.mem.level),
        memTip(r.mem),
      ),
    battery: () => line("battery", glyph(batteryIcon(r.battery)), "Battery", batteryBar(t, r.battery, chartW), `${r.battery.percent}%`, t.foreground, batteryTip(r.battery)),
    gpu: () =>
      line("gpu", glyph("gpu"), "GPU", sparkline(r.gpu.hist, { width: chartW, height: 14, color: tone(t, "gpu", r.gpu.level) }), pct(r.gpu.value), textTone(t, r.gpu.level), gpuTip(r.gpu)),
    net: () =>
      line(
        "net",
        glyph("net"),
        "Network",
        mirrored(r.net.rxHist, r.net.txHist, { width: chartW, height: 15, upColor: tone(t, "rx"), downColor: tone(t, "tx") }),
        rate(Math.max(r.net.rx, r.net.tx), { compact: true }),
        t.foreground,
        `↓ ${rate(r.net.rx)}  ↑ ${rate(r.net.tx)}`,
      ),
    fan: () =>
      line(
        "fan",
        svg(ICON("fan")).size(PANEL.icon).flex_none().text_color(r.fan.manual ? t.accent : t.dim),
        "Fans",
        bar(r.fan.fraction, { width: chartW, height: 5, color: tone(t, "fan", r.fan.level), track: track(t) }),
        rpm(r.fan.rpm).replace(" rpm", ""),
        textTone(t, r.fan.level),
        `${fanTip(r.fan)} · Click to control`,
        () => ui.act.fans(),
      ),
    // No label or value column here: the icon, then each sensor as "CPU 82°", as many as fit.
    temp: () =>
      h_flex()
        .id("row-temp")
        .h(PANEL.row)
        .flex_none()
        .items_center()
        .gap(PANEL.gap)
        .rounded(6)
        .cursor_pointer()
        .on_click(() => ui.act.dashboard())
        .tooltip(sensorTip(r))
        .child(glyph("temp"))
        .child(h_flex().flex_1().min_w(0).gap(SENSOR_GAP).items_center().children(sensorReadings(ui, inner - PANEL.icon - PANEL.gap))),
    top: () => {
      const b = ui.top;
      return h_flex()
        .id("row-top")
        .h(PANEL.row)
        .flex_none()
        .items_center()
        .gap(PANEL.gap)
        .rounded(6)
        .cursor_pointer()
        .hover((s) => s.bg(t.hover))
        .on_click(() => ui.act.go(b))
        .tooltip(terminalTip(b))
        .child(programIcon(b.program, PANEL.icon, t.muted))
        .child(
          h_flex()
            .flex_1()
            .min_w(0)
            .gap(5)
            .items_center()
            .text_size(11.5)
            .child(div().flex_none().max_w(110).truncate().text_color(t.foreground).child(b.name))
            .when(Boolean(b.where), (el) => el.child(div().min_w(0).truncate().text_color(t.dim).child(b.where))),
        )
        .child(div().w(PANEL.value).flex_none().text_right().font_family(mono).text_size(11.5).text_color(textTone(t, b.cpu >= 2 ? "warn" : "ok")).child(coreLoad(b.cpu)));
    },
  };

  const header = h_flex()
    .px(PANEL.pad)
    .h(PANEL.header)
    .pt(14)
    .pb(5)
    .flex_none()
    .items_center()
    .gap(6)
    .child(div().text_size(11.5).font_medium().text_color(t.dim).child("System"))
    .when(Boolean(ui.stale && r), (el) => el.child(div().text_size(10.5).text_color(t.dim).child("· paused")))
    .child(div().flex_1())
    .when(ui.fold, el => el.child(ui.fold))
    .child(iconButton(ui, "open-dashboard", "expand", `Open the dashboard${ui.dashKey ? `  ${ui.dashKey}` : ""}`, () => ui.act.dashboard()))
    .child(iconButton(ui, "panel-menu", "more", "Show in… and readings", () => ui.act.menu()));

  const body = v_flex().px(PANEL.pad).gap(PANEL.rowGap).flex_1().min_h(0).overflow_hidden();
  const drawRow = (row) => {
    if (row.kind === "peripheral") {
      const d = row.dev;
      const meta = PERIPHERAL[d.kind];
      const icon = svg(ICON(meta.icon)).size(PANEL.icon).flex_none().text_color(d.charging ? tone(t, "battery") : t.dim);
      return line(row.id, icon, meta.label, peripheralBar(t, d, chartW), `${d.percent}%`, textTone(t, d.level), peripheralTip(d));
    }
    if (row.kind === "disk") {
      const d = row.disk;
      return line(d.id, glyph(diskIcon(d)), d.label, bar(d.fraction, { width: chartW, height: 5, color: tone(t, "disk", d.level), track: track(t) }), pct(d.fraction), textTone(t, d.level), diskTip(d));
    }
    return draw[row.id]();
  };
  const content = r ? fitRows(panelRows(ui), ui.height).map(drawRow) : [waiting(ui)];
  return v_flex()
    .id("root")
    .size_full()
    .min_h(0)
    .bg(t.chrome)
    .when(hasTopBorder(ui), (el) => el.border_t(1).border_color(t.border))
    .on_size_change((size, cx) => ui.act.resized(size, cx))
    .child(header)
    .child(body.when(ui.stale && Boolean(r), (el) => el.opacity(0.55)).children(content));
}

function iconButton(ui, id, icon, tip, onClick) {
  const { t } = ui;
  return div()
    .id(id)
    .size(20)
    .flex_none()
    .rounded(5)
    .flex()
    .items_center()
    .justify_center()
    .text_color(t.dim)
    .cursor_pointer()
    .hover((s) => s.bg(t.hover).text_color(t.foreground))
    .on_click((_e, cx) => {
      cx.stop_propagation();
      onClick();
    })
    .tooltip(tip)
    .child(svg(ICON(icon)).size(13));
}

function memoryBar(t, m, width, height) {
  const base = tone(t, "mem", m.level);
  return stacked(
    [
      { fraction: m.app / m.total, color: base },
      { fraction: m.wired / m.total, color: alpha(base, 0.7) },
      { fraction: m.compressed / m.total, color: alpha(base, 0.42) },
    ],
    { width, height, track: track(t) },
  );
}

const cpuTip = (r) => {
  const parts = [`CPU ${pct(r.cpu.value)}`, `busiest core ${pct(r.cpu.max)}`];
  if (r.cpu.p !== null && r.cpu.e !== null) parts.push(`performance ${pct(r.cpu.p)}`, `efficiency ${pct(r.cpu.e)}`);
  if (r.load) parts.push(`load ${r.load.map((v) => v.toFixed(2)).join(" ")}`);
  return `${parts.join(" · ")} · ${r.cpu.cores.length} cores`;
};
const terminalTip = (b) =>
  `Busiest terminal: ${b.name}${b.where ? ` in ${b.where}` : ""} · ${coreLoad(b.cpu)} CPU · ${bytes(b.rss)} · ${b.procs} processes. Click to go to it.`;
const memTip = (m) =>
  [`${bytes(m.used)} of ${bytes(m.total)}`, `app ${bytes(m.app)}`, `wired ${bytes(m.wired)}`, `compressed ${bytes(m.compressed)}`, m.swap ? `swap ${bytes(m.swap)}` : null, m.pressure !== null ? `pressure ${pct(m.pressure)}` : null]
    .filter(Boolean)
    .join(" · ");
const gpuTip = (g) => [`GPU ${pct(g.value)}`, g.memory ? `${bytes(g.memory)} in use` : null].filter(Boolean).join(" · ");
// The startup disk is a drive; the others go by the folder they are mounted at.
const diskIcon = (d) => (d.mount ? "folder" : "disk");
const diskTip = (d) => `${d.label === "Disk" ? "" : `${d.label} · `}${bytes(d.used)} used of ${bytes(d.total)} · ${bytes(d.available)} free`;
const fanTip = (f) => {
  const parts = (f.fans ?? []).map((x, i) => `Fan ${i + 1} ${rpm(x.rpm)}${x.mode === "manual" ? " (manual)" : ""}`);
  if (!parts.length) return f.count > 1 ? `Fastest fan ${rpm(f.rpm)}` : `Fan ${rpm(f.rpm)}`;
  return parts.join(" · ");
};
const exactRpm = (r) => (Number.isFinite(r) ? `${String(Math.round(r)).replace(/\B(?=(\d{3})+(?!\d))/g, ",")} rpm` : "–");
const SHORT = { Battery: "Bat" };
const SENSOR_GAP = 10;

/**
 * The panel's sensor line: "▯ 71%  CPU 82°  GPU 61°  SoC 56°  SSD 38°  Bat 37°  ⟳ 3.0k", left to
 * right in that order, ending where `width` runs out. Each value takes its own severity
 * color. Widths are estimated from character counts (11 px UI, 11.5 px terminal font).
 */
export function sensorReadings(ui, width) {
  const { t, r, mono } = ui;
  const items = (r.temp?.sensors ?? []).map((s) => ({ id: s.name.toLowerCase(), name: SHORT[s.name] ?? s.name, value: degrees(s.value), level: s.level }));
  if (r.battery) items.unshift({ id: "charge", icon: batteryIcon(r.battery), value: `${r.battery.percent}%`, level: "ok" });
  if (r.fan) items.push({ id: "fan", icon: "fan", value: rpm(r.fan.rpm).replace(" rpm", ""), level: r.fan.level, manual: r.fan.manual, interactive: true });
  const out = [];
  let used = 0;
  for (const it of items) {
    const w = (it.icon ? 11 + 3 : it.name.length * 6.2 + 3) + it.value.length * 7;
    if (used + (out.length ? SENSOR_GAP : 0) + w > width) break;
    used += (out.length ? SENSOR_GAP : 0) + w;
    out.push(
      h_flex()
        .id(`sensor-${it.id}`)
        .flex_none()
        .gap(3)
        .items_center()
        .when(it.interactive, (el) =>
          el
            .rounded(4)
            .px(2)
            .cursor_pointer()
            .hover((s) => s.bg(t.hover))
            .tooltip(`${fanTip(r.fan)} · Click to control`)
            .on_click((_e, cx) => {
              cx.stop_propagation();
              ui.act.fans?.();
            }),
        )
        .child(it.icon ? svg(ICON(it.icon)).size(11).flex_none().text_color(it.manual ? t.accent : t.dim) : div().text_size(11).text_color(t.dim).child(it.name))
        .child(div().font_family(mono).text_size(11.5).text_color(textTone(t, it.level)).child(it.value)),
    );
  }
  if (!out.length) out.push(div().text_size(11).text_color(t.dim).child("No sensors"));
  return out;
}

function chargeText(battery) {
  return [`${battery.percent}%`, battery.state].filter(Boolean).join(" · ");
}

const batteryIcon = (battery) => battery.state.toLowerCase() === "charging" ? "battery-charging" : "battery";
const batteryTip = (battery) => `Battery ${chargeText(battery)}`;
const batteryBar = (t, battery, width) => bar(battery.percent / 100, { width, height: 5, color: tone(t, "battery"), track: track(t) });
const peripheralTip = (dev) => [dev.name || PERIPHERAL[dev.kind].label, chargeText(dev)].filter(Boolean).join(" · ");
const peripheralBar = (t, dev, width) => bar(dev.percent / 100, { width, height: 5, color: tone(t, "battery", dev.level), track: track(t) });

function sensorHeadline(ui) {
  const { r } = ui;
  if (r.temp?.headline != null) return { icon: "temp", value: degrees(r.temp.headline), level: r.temp.level };
  if (r.battery && !ui.metrics.includes("battery")) return { icon: batteryIcon(r.battery), value: `${r.battery.percent}%`, level: "ok" };
  return null;
}

function sensorTip(r) {
  const parts = (r.temp?.sensors ?? []).map((s) => `${s.name} ${degrees(s.value)}`);
  if (r.temp?.avg !== null && r.temp?.avg !== undefined) parts.splice(1, 0, `CPU average ${degrees(r.temp.avg)}`);
  if (r.fan) parts.push(r.fan.count > 1 ? `fastest fan ${rpm(r.fan.rpm)}` : `fan ${rpm(r.fan.rpm)}`);
  if (r.battery) parts.unshift(`Battery charge ${chargeText(r.battery)}`);
  return parts.join(" · ") || "No sensors";
}

// ---------------------------------------------------------------------------
// The rail uses the panel's metric icons above their values.

export function rail(ui) {
  const { t, r, mono } = ui;
  const items = [];
  const add = (id, icon, value, fraction, kind, level, tip, { iconSize = 13, iconColor = t.muted, onClick = () => ui.act.dashboard(), actionLabel = "open System dashboard" } = {}) =>
    items.push(
      v_flex()
        .id(`rail-${id}`)
        .w_full().items_center().flex_none()
        .py(2).rounded(6).hover((s) => s.bg(t.hover))
        .gap(3)
        .role("button").accessibility_label(`${tip}, ${actionLabel}`).tooltip(tip)
        .cursor_pointer()
        .on_click(onClick)
        .child(svg(ICON(icon)).size(iconSize).flex_none().text_color(iconColor))
        .child(div().font_family(mono).text_size(10.5).text_color(textTone(t, level)).child(value))
        .when(fraction !== null, (el) => el.child(bar(fraction, { width: 22, height: 3, color: tone(t, kind, level), track: track(t) }))),
    );
  if (r) {
    for (const m of ui.metrics) {
      if (m === "cpu") add("cpu", "cpu", pct(r.cpu.value).replace("%", ""), r.cpu.value, "cpu", r.cpu.level, cpuTip(r));
      if (m === "mem" && r.mem) add("mem", "memory", bytes(r.mem.used, { compact: true }).replace(/G$/, ""), r.mem.fraction, "mem", r.mem.level, `Memory · ${memTip(r.mem)}`);
      if (m === "battery" && r.battery) {
        const icon = batteryIcon(r.battery);
        add("battery", icon, `${r.battery.percent}%`, r.battery.percent / 100, "battery", "ok", batteryTip(r.battery), {
          iconSize: 17,
          iconColor: icon === "battery-charging" ? tone(t, "battery") : t.muted,
        });
      }
      if (PERIPHERAL_KINDS.includes(m) && r[m]?.length) {
        const meta = PERIPHERAL[m];
        r[m].forEach((dev, i) => {
          add(peripheralId(m, i), meta.icon, `${dev.percent}%`, dev.percent / 100, "battery", dev.level, peripheralTip(dev), {
            iconSize: meta.railSize,
            iconColor: dev.charging ? tone(t, "battery") : t.muted,
          });
        });
      }
      if (m === "gpu" && r.gpu) add("gpu", "gpu", pct(r.gpu.value).replace("%", ""), r.gpu.value, "gpu", r.gpu.level, gpuTip(r.gpu));
      if (m === "net" && r.net) add("net", "net", rate(r.net.rx, { compact: true }), null, "rx", "ok", `Network ↓ ${rate(r.net.rx)}  ↑ ${rate(r.net.tx)}`);
      if (m === "disk") r.disks.forEach((d) => add(d.id, diskIcon(d), pct(d.fraction), d.fraction, "disk", d.level, `Disk · ${diskTip(d)}`));
      if (m === "top" && ui.top) {
        const top = ui.top;
        add("top", "terminal", coreLoad(top.cpu), null, "cpu", top.cpu >= 2 ? "warn" : "ok", terminalTip(top), {
          onClick: () => ui.act.go(top),
          actionLabel: top.pane ? "focus terminal" : "peek at terminal",
        });
      }
      if (m === "temp") {
        const s = sensorHeadline(ui);
        if (s) add("temp", s.icon, s.value, null, "temp", s.level, sensorTip(r), {
          iconColor: s.icon === "battery-charging" ? tone(t, "battery") : t.muted,
        });
      }
      if (m === "fan" && r.fan) {
        add("fan", "fan", rpm(r.fan.rpm).replace(" rpm", ""), r.fan.fraction, "fan", r.fan.level, `${fanTip(r.fan)} · Click to control`, {
          iconColor: r.fan.manual ? t.accent : t.muted,
          onClick: () => ui.act.fans(),
          actionLabel: "control fans",
        });
      }
    }
  }
  return v_flex()
    .id("root")
    .size_full()
    .bg(t.chrome)
    .when(hasTopBorder(ui), (el) => el.border_t(1).border_color(t.border))
    .items_center()
    .min_h(0).pt(4)
    .when(ui.fold, el => el.child(ui.fold))
    .on_size_change((size, cx) => ui.act.resized(size, cx))
    .when(!items.length, el => el.child(iconButton(ui, "rail-dashboard", "activity",
      ui.problem?.text ?? (r ? "Open System dashboard" : "Reading the machine…"), () => ui.act.dashboard())))
    .when(ui.stale && Boolean(r), (el) => el.opacity(0.55))
    .child(v_flex().id("stats-rail").w_full().flex_1().min_h(0).items_center().gap(4).px(3).py(2).overflow_y_scroll().children(items));
}

// ---------------------------------------------------------------------------
// The strip: one line, for the status bar or the end of the tab bar. Readings
// that don't fit the width are left out from the end of the person's order.

const STRIP_WIDTH = { cpu: 84, mem: 58, battery: 62, mouse: 58, keyboard: 58, headphones: 58, gpu: 52, net: 112, disk: 50, temp: 46, fan: 54, top: 150 };
const STRIP_DISK = 34; // each disk after the first adds its percent to the same chip

export function stripItems(ui, width) {
  let room = width - 24;
  const out = [];
  for (const m of ui.metrics) {
    if (!STRIP_WIDTH[m]) continue;
    const w = STRIP_WIDTH[m] + (m === "disk" ? Math.max(0, ui.r.disks.length - 1) * STRIP_DISK : 0);
    if (m === "mem" && !ui.r.mem) continue;
    if (m === "battery" && !ui.r.battery) continue;
    if (PERIPHERAL_KINDS.includes(m) && !ui.r[m]?.length) continue;
    if (m === "gpu" && !ui.r.gpu) continue;
    if (m === "net" && !ui.r.net) continue;
    if (m === "disk" && !ui.r.disks.length) continue;
    if (m === "temp" && !sensorHeadline(ui)) continue;
    if (m === "fan" && !ui.r.fan) continue;
    if (m === "top" && !ui.top) continue;
    if (room - w < 0) continue;
    room -= w + 14;
    out.push(m);
  }
  return out;
}

export function strip(ui) {
  const { t, r, mono } = ui;
  const status = ui.spot === "status";
  const chip = (id, icon, kids, tip) =>
    h_flex()
      .id(`strip-${id}`)
      .h(20)
      .px(4)
      .gap(5)
      .flex_none()
      .items_center()
      .rounded(5)
      .cursor_pointer()
      .hover((s) => s.bg(t.hover))
      .on_click(() => (id === "top" ? ui.act.go(ui.top) : id === "fan" ? ui.act.fans() : ui.act.dashboard()))
      .tooltip(tip)
      .when(Boolean(icon), (el) => el.child(icon))
      .children(kids);
  const glyph = (name) => svg(ICON(name)).size(12).flex_none().text_color(t.dim);
  const val = (text, level) => div().font_family(mono).text_size(11.5).text_color(textTone(t, level)).child(text);
  const make = {
    cpu: () => chip("cpu", glyph("cpu"), [sparkline(r.cpu.hist, { width: 26, height: 11, color: tone(t, "cpu", r.cpu.level) }), val(pct(r.cpu.value), r.cpu.level)], cpuTip(r)),
    battery: () => chip("battery", glyph(batteryIcon(r.battery)), [val(`${r.battery.percent}%`, "ok")], batteryTip(r.battery)),
    ...Object.fromEntries(
      PERIPHERAL_KINDS.map((kind) => [
        kind,
        () => {
          const list = r[kind];
          const lowest = list.reduce((a, b) => (b.percent < a.percent ? b : a), list[0]);
          const icon = svg(ICON(PERIPHERAL[kind].icon)).size(12).flex_none().text_color(lowest.charging ? tone(t, "battery") : t.dim);
          return chip(kind, icon, [val(`${lowest.percent}%`, lowest.level)], list.map(peripheralTip).join("  ·  "));
        },
      ]),
    ),
    mem: () => chip("mem", glyph("memory"), [val(bytes(r.mem.used, { compact: true }), r.mem.level)], memTip(r.mem)),
    gpu: () => chip("gpu", glyph("gpu"), [val(pct(r.gpu.value), r.gpu.level)], gpuTip(r.gpu)),
    net: () =>
      chip(
        "net",
        null,
        [
          div().text_size(11).text_color(tone(t, "rx")).child("↓"),
          val(rate(r.net.rx, { compact: true }), "ok"),
          div().text_size(11).text_color(tone(t, "tx")).child("↑"),
          val(rate(r.net.tx, { compact: true }), "ok"),
        ],
        `↓ ${rate(r.net.rx)}  ↑ ${rate(r.net.tx)}`,
      ),
    disk: () => chip("disk", glyph("disk"), r.disks.map((d) => val(pct(d.fraction), d.level)), r.disks.map(diskTip).join("  ·  ")),
    temp: () => {
      const s = sensorHeadline(ui);
      return chip("temp", glyph(s.icon), [val(s.value, s.level)], sensorTip(r));
    },
    fan: () =>
      chip(
        "fan",
        svg(ICON("fan")).size(12).flex_none().text_color(r.fan.manual ? t.accent : t.dim),
        [val(rpm(r.fan.rpm).replace(" rpm", ""), r.fan.level)],
        `${fanTip(r.fan)} · Click to control`,
      ),
    top: () =>
      chip(
        "top",
        programIcon(ui.top.program, 12, t.muted),
        [div().max_w(84).truncate().text_size(11.5).text_color(t.muted).child(ui.top.name), val(coreLoad(ui.top.cpu), ui.top.cpu >= 2 ? "warn" : "ok")],
        `Busiest terminal: ${ui.top.name}${ui.top.where ? ` in ${ui.top.where}` : ""} · ${bytes(ui.top.rss)}. Click to go to it.`,
      ),
  };
  const items = r ? stripItems(ui, ui.width).map((m) => make[m]()) : [waiting(ui)];
  return h_flex()
    .id("root")
    .size_full()
    .px(10)
    .gap(9)
    .items_center()
    .justify_end()
    .bg(t.chrome)
    .when(status, (el) => el.border_t(1).border_color(t.border))
    .on_size_change((size, cx) => ui.act.resized(size, cx))
    .when(ui.stale && Boolean(r), (el) => el.opacity(0.55))
    .children(items)
    .when(ui.fold, el => el.child(ui.fold))
    .child(iconButton(ui, "strip-menu", "more", "Show in… and readings", () => ui.act.menu()));
}

// ---------------------------------------------------------------------------
// The floating drawer: chips on the edge side peek out; the details slide out on hover.

export function drawer(ui) {
  const { t, r, mono } = ui;
  const at = ui.placement;
  if (!at?.vertical) return strip({ ...ui, spot: "float", width: 420 });
  const right = at.edge === "right";
  const rows = [];
  const add = (id, label, value, level, detail, icon, onClick = () => ui.act.dashboard()) => {
    const chip = v_flex()
      .w(46)
      .flex_none()
      .items_center()
      .child(div().font_family(mono).text_size(11.5).text_color(textTone(t, level)).child(value))
      .child(icon ? svg(ICON(icon)).size(13).text_color(t.muted) : div().text_size(9).text_color(t.dim).child(label));
    const more = h_flex().w(132).flex_none().items_center().child(detail);
    rows.push(
      h_flex()
        .id(`drawer-${id}`)
        .h(32)
        .gap(10)
        .items_center()
        .cursor_pointer()
        .on_click(onClick)
        // Herdr shows only `peek` px beside the edge: the figures go on that side.
        .children(right ? [more, chip] : [chip, more]),
    );
  };
  if (r) {
    for (const m of ui.metrics) {
      if (m === "cpu") add("cpu", "cpu", pct(r.cpu.value), r.cpu.level, sparkline(r.cpu.hist, { width: 132, height: 18, color: tone(t, "cpu", r.cpu.level) }));
      if (m === "mem" && r.mem) add("mem", "mem", bytes(r.mem.used, { compact: true }), r.mem.level, memoryBar(t, r.mem, 132, 6));
      if (m === "battery" && r.battery) add("battery", "battery", `${r.battery.percent}%`, "ok", div().text_size(11).text_color(t.dim).child(r.battery.state), batteryIcon(r.battery));
      if (PERIPHERAL_KINDS.includes(m) && r[m]?.length) {
        const meta = PERIPHERAL[m];
        r[m].forEach((dev, i) => {
          const detail = [dev.name, dev.state].filter(Boolean).join(" · ");
          add(peripheralId(m, i), m, `${dev.percent}%`, dev.level, div().text_size(11).text_color(t.dim).child(detail).truncate(), meta.icon);
        });
      }
      if (m === "gpu" && r.gpu) add("gpu", "gpu", pct(r.gpu.value), r.gpu.level, sparkline(r.gpu.hist, { width: 132, height: 18, color: tone(t, "gpu", r.gpu.level) }));
      if (m === "net" && r.net) add("net", "net", rate(Math.max(r.net.rx, r.net.tx), { compact: true }), "ok", mirrored(r.net.rxHist, r.net.txHist, { width: 132, height: 20, upColor: tone(t, "rx"), downColor: tone(t, "tx") }));
      if (m === "temp") {
        const s = sensorHeadline(ui);
        if (s) add("temp", s.icon === "temp" ? "temp" : "battery", s.value, s.level, div().text_size(11).text_color(t.dim).child(sensorTip(r)).truncate());
      }
      if (m === "fan" && r.fan) {
        add(
          "fan",
          "fan",
          rpm(r.fan.rpm).replace(" rpm", ""),
          r.fan.level,
          div().text_size(11).text_color(t.dim).child(r.fan.manual ? "Manual · click to control" : "Auto · click to control").truncate(),
          "fan",
          () => ui.act.fans(),
        );
      }
    }
  }
  return v_flex()
    .id("root")
    .py(4)
    .px(6)
    .gap(2)
    .when(!r, (el) => el.child(waiting(ui)))
    .when(ui.stale && Boolean(r), (el) => el.opacity(0.55))
    .children(rows);
}

// ---------------------------------------------------------------------------
// The dashboard: every reading with room to read it, and who is using the machine.

function section(t, title, value, valueLevel, detail, body, icon) {
  return v_flex()
    .gap(8)
    .child(
      h_flex()
        .gap(8)
        .items_center()
        .when(Boolean(icon), el => el.child(svg(ICON(icon)).size(16).flex_none().text_color(t.foreground)))
        .child(div().text_size(12.5).font_semibold().text_color(t.foreground).child(title))
        .when(value !== null && value !== undefined, (el) => el.child(div().text_size(12.5).font_semibold().text_color(textTone(t, valueLevel)).child(value)))
        .child(div().flex_1().min_w(0).truncate().text_size(11.5).text_color(t.dim).child(detail ?? "")),
    )
    .children(body);
}

function legend(t, items) {
  return h_flex()
    .flex_wrap()
    .gap_x(12)
    .gap_y(4)
    .text_size(11)
    .text_color(t.muted)
    .children(items.map(([color, label, value]) => h_flex().gap(5).items_center().child(div().size(7).rounded(2).bg(color)).child(label).child(div().text_color(t.foreground).child(value))));
}

function chartFrame(t, width, height, chart, marks = [0.5]) {
  return div()
    .relative()
    .w(width)
    .h(height)
    .flex_none()
    .children(marks.map((m) => div().absolute().left(0).top(Math.round(height * (1 - m))).w(width).h(1).bg(alpha(t.foreground, 0.06))))
    .child(chart);
}

export function cpuSection(ui, width) {
  const { t, r } = ui;
  const detail = [r.cpu.p !== null && r.cpu.e !== null ? `performance ${pct(r.cpu.p)} · efficiency ${pct(r.cpu.e)}` : null, `busiest core ${pct(r.cpu.max)}`, r.load ? `load ${r.load.map((v) => v.toFixed(2)).join(" ")}` : null]
    .filter(Boolean)
    .join(" · ");
  const { cells, split } = poolCores(r.cpu.cores, cellsIn(width, 8, 3), r.cpu.pcores);
  const colorOf = (v) => tone(t, "cpu", v >= 0.9 ? "crit" : v >= 0.7 ? "warn" : "ok");
  return section(t, "CPU", pct(r.cpu.value), r.cpu.level, detail, [
    chartFrame(t, width, 64, sparkline(r.cpu.hist, { width, height: 64, bar: 3, gap: 1, color: tone(t, "cpu", r.cpu.level) }), [0.5, 1]),
    coreCells(cells, split, { width, height: 22, gap: 3, clusterGap: 10, track: track(t), colorOf }),
    split
      ? h_flex()
          .text_size(10.5)
          .text_color(t.dim)
          .child(div().w(Math.round((width * split) / cells.length)).flex_none().child(`${r.cpu.pcores} performance`))
          .child(div().child(`${r.cpu.cores.length - r.cpu.pcores} efficiency`))
      : div().text_size(10.5).text_color(t.dim).child(`${r.cpu.cores.length} cores`),
  ]);
}

export function memSection(ui, width) {
  const { t } = ui;
  const m = ui.r.mem;
  const base = tone(t, "mem", m.level);
  const free = Math.max(0, m.total - m.used);
  return section(t, "Memory", `${bytes(m.used)} of ${bytes(m.total)}`, m.level, m.pressure !== null ? `pressure ${pct(m.pressure)}` : "", [
    memoryBar(t, m, width, 8),
    legend(t, [
      [base, "App", bytes(m.app)],
      [alpha(base, 0.7), "Wired", bytes(m.wired)],
      [alpha(base, 0.42), "Compressed", bytes(m.compressed)],
      [track(t), "Free", bytes(free)],
      ...(m.swap ? [[alpha(t.ansi3 ?? t.working, 0.8), "Swap", bytes(m.swap)]] : []),
    ]),
    chartFrame(t, width, 28, sparkline(m.hist, { width, height: 28, bar: 3, gap: 1, color: alpha(base, 0.9) })),
  ]);
}

export function gpuSection(ui, width) {
  const { t } = ui;
  const g = ui.r.gpu;
  return section(t, "GPU", pct(g.value), g.level, g.memory ? `${bytes(g.memory)} in use` : "", [
    chartFrame(t, width, 36, sparkline(g.hist, { width, height: 36, bar: 3, gap: 1, color: tone(t, "gpu", g.level) })),
  ]);
}

export function netSection(ui, width) {
  const { t } = ui;
  const n = ui.r.net;
  const peak = Math.max(64 * 1024, ...n.rxHist, ...n.txHist);
  return section(t, "Network", null, "ok", `peak ${rate(peak)}`, [
    h_flex()
      .gap(16)
      .text_size(11.5)
      .child(h_flex().gap(5).child(div().text_color(tone(t, "rx")).child("↓")).child(div().font_family(ui.mono).text_color(t.foreground).child(rate(n.rx))).child(div().text_color(t.dim).child("in")))
      .child(h_flex().gap(5).child(div().text_color(tone(t, "tx")).child("↑")).child(div().font_family(ui.mono).text_color(t.foreground).child(rate(n.tx))).child(div().text_color(t.dim).child("out"))),
    mirrored(n.rxHist, n.txHist, { width, height: 44, bar: 3, gap: 1, upColor: tone(t, "rx"), downColor: tone(t, "tx"), scale: peak }),
  ]);
}

export function diskSection(ui, width, d) {
  const { t } = ui;
  return section(t, d.label === "Disk" ? "Disk" : `Disk · ${d.label}`, `${bytes(d.used)} of ${bytes(d.total)}`, d.level, `${bytes(d.available)} free`, [
    bar(d.fraction, { width, height: 8, color: tone(t, "disk", d.level), track: track(t) }),
  ]);
}

export function sensorSection(ui, width) {
  const { t, r } = ui;
  const chips = (r.temp?.sensors ?? []).map((s) => ({ name: s.name, value: degrees(s.value), level: s.level }));
  if (r.temp?.avg !== null && r.temp?.avg !== undefined && chips.length) chips.splice(1, 0, { name: "CPU average", value: degrees(r.temp.avg), level: "ok" });
  if (r.fan) {
    chips.push({
      id: "sensor-fan-chip",
      icon: "fan",
      manual: r.fan.manual,
      name: r.fan.manual ? (r.fan.count > 1 ? "Fans · Manual" : "Fan · Manual") : r.fan.count > 1 ? "Fastest fan" : "Fan",
      value: rpm(r.fan.rpm),
      level: r.fan.level,
      tip: `${fanTip(r.fan)} · Click to control`,
      onClick: () => ui.act?.fans?.(),
    });
  }
  if (r.battery) chips.unshift({ name: "Battery charge", value: chargeText(r.battery), level: "ok" });
  return section(t, "Sensors", null, "ok", "", [
    h_flex()
      .w(width)
      .flex_wrap()
      .gap(6)
      .children(
        chips.map((c) =>
          h_flex()
            .when(Boolean(c.id), (el) => el.id(c.id))
            .h(26)
            .px(9)
            .gap(6)
            .items_center()
            .rounded(7)
            .bg(c.manual ? alpha(t.accent, 0.14) : alpha(t.foreground, 0.05))
            .text_size(11.5)
            .when(Boolean(c.onClick), (el) =>
              el
                .cursor_pointer()
                .hover((s) => s.bg(t.hover))
                .tooltip(c.tip)
                .on_click(c.onClick),
            )
            .when(Boolean(c.icon), (el) => el.child(svg(ICON(c.icon)).size(12).flex_none().text_color(c.manual ? t.accent : t.muted)))
            .child(div().text_color(c.manual ? t.foreground : t.muted).child(c.name))
            .child(div().font_family(ui.mono).text_color(textTone(t, c.level)).child(c.value)),
        ),
      ),
  ]);
}

export function fanSection(ui, width) {
  const { t, r, mono } = ui;
  const f = r.fan;
  const rows = (f.fans?.length ? f.fans : [{ id: 0, rpm: f.rpm, fraction: f.fraction, mode: f.manual ? "manual" : "auto", level: f.level }]).map((fan, i) =>
    v_flex()
      .gap(4)
      .child(
        h_flex()
          .items_center()
          .justify_between()
          .text_size(11.5)
          .child(div().text_color(t.muted).child(`Fan ${i + 1}${fan.mode === "manual" ? " · manual" : ""}`))
          .child(div().font_family(mono).text_color(textTone(t, fan.level)).child(exactRpm(fan.rpm))),
      )
      .child(bar(fan.fraction, { width, height: 6, color: tone(t, "fan", fan.level), track: track(t) })),
  );
  const controlBtn = h_flex()
    .id("fan-section-control")
    .h(26)
    .px(9)
    .gap(6)
    .items_center()
    .rounded(7)
    .border(1)
    .border_color(t.border)
    .text_size(11.5)
    .text_color(t.muted)
    .cursor_pointer()
    .hover((s) => s.bg(t.hover).text_color(t.foreground))
    .on_click(() => ui.act?.fans?.())
    .child(svg(ICON("fan")).size(12).flex_none().text_color(f.manual ? t.accent : t.muted))
    .child("Control fans…");
  return section(t, "Fans", rpm(f.rpm), f.level, f.manual ? "manual" : "auto", [...rows, h_flex().child(controlBtn)], "fan");
}

const COLS = { cpu: 56, mem: 64, procs: 40 };

export function terminalSection(ui, width) {
  const { t, mono } = ui;
  const rows = ui.rows;
  if (!ui.r.terms) {
    return section(t, "Terminals", null, "ok", "", [div().text_size(11.5).text_color(t.dim).child(ui.r.os === "linux" && ui.source === "proc" ? "Per-terminal use needs the sampler." : "Waiting for herdr-core…")]);
  }
  const total = rows.reduce((a, x) => ({ cpu: a.cpu + x.cpu, rss: a.rss + x.rss }), { cpu: 0, rss: 0 });
  // Narrow (a right sidebar): CPU only, so the names keep their room; the rest is in the tooltip.
  const wide = width >= 380;
  const head = h_flex()
    .h(22)
    .px(8)
    .items_center()
    .text_size(10.5)
    .text_color(t.dim)
    .child(div().flex_1().child("By CPU"))
    .child(div().w(COLS.cpu).text_right().child("CPU"))
    .when(wide, (el) => el.child(div().w(COLS.mem).text_right().child("Memory")).child(div().w(COLS.procs).text_right().child("Procs")));
  const list = rows.slice(0, 14).map((x, i) =>
    h_flex()
      .id(`term-${x.address}`)
      .h(30)
      .px(8)
      .gap(8)
      .items_center()
      .rounded(7)
      .text_size(12)
      .cursor_pointer()
      .when(i === ui.sel, (el) => el.bg(t.selected))
      .when(x.focused && i !== ui.sel, (el) => el.bg(alpha(t.foreground, 0.04)))
      .hover((s) => s.bg(t.hover))
      .on_click(() => ui.act.go(x))
      .tooltip(`${x.name}${x.title ? ` — ${x.title}` : ""} · ${coreLoad(x.cpu)} CPU · ${bytes(x.rss)} · ${x.procs} processes${x.process ? ` · busiest: ${x.process}` : ""}`)
      .child(programIcon(x.program, 14, t.muted))
      .child(
        h_flex()
          .flex_1()
          .min_w(0)
          .overflow_hidden()
          .gap(6)
          .items_center()
          // The name keeps its room; "space › tab", then the title, give way (ellipsis) first.
          .child(div().flex_shrink_0().max_w(140).truncate().text_color(t.foreground).child(x.name))
          .when(Boolean(x.where), (el) => el.child(div().flex_shrink_1().min_w(0).max_w(150).truncate().text_color(t.muted).child(x.where)))
          .when(Boolean(x.title), (el) => el.child(div().flex_1().min_w(0).truncate().text_color(t.dim).child(x.title))),
      )
      .child(div().w(COLS.cpu).flex_none().text_right().font_family(mono).text_color(textTone(t, x.cpu >= 2 ? "warn" : "ok")).child(coreLoad(x.cpu)))
      .when(wide, (el) =>
        el
          .child(div().w(COLS.mem).flex_none().text_right().font_family(mono).text_color(t.muted).child(bytes(x.rss, { compact: true })))
          .child(div().w(COLS.procs).flex_none().text_right().font_family(mono).text_color(t.dim).child(String(x.procs))),
      ),
  );
  return section(t, "Terminals", null, "ok", rows.length ? `${rows.length} · ${coreLoad(total.cpu)} CPU · ${bytes(total.rss)}` : "none running", [
    v_flex().w(width).child(head).children(list).when(!rows.length, (el) => el.child(div().px(8).text_size(11.5).text_color(t.dim).child("No terminals on this computer."))),
  ]);
}

export function processSection(ui, width) {
  const { t, mono } = ui;
  const top = ui.r.top;
  const body = !top
    ? [div().text_size(11.5).text_color(t.dim).child(ui.source === "proc" ? "Needs the sampler." : "Gathering…")]
    : [
        v_flex()
          .w(width)
          .children(
            top.slice(0, 10).map((p) =>
              h_flex()
                .h(24)
                .px(8)
                .gap(8)
                .items_center()
                .text_size(11.5)
                .child(div().flex_1().min_w(0).truncate().text_color(t.foreground).child(p.name))
                .child(div().w(COLS.cpu).flex_none().text_right().font_family(mono).text_color(textTone(t, p.cpu >= 2 ? "warn" : "ok")).child(coreLoad(p.cpu)))
                .child(div().w(COLS.mem).flex_none().text_right().font_family(mono).text_color(t.muted).child(bytes(p.rss, { compact: true })))
                .child(div().w(COLS.procs).flex_none().text_right().font_family(mono).text_color(t.dim).child(String(p.pid))),
            ),
          ),
      ];
  return section(t, "Busiest processes", null, "ok", "yours, by CPU", body);
}

function sections(ui, width, which) {
  const { r } = ui;
  const out = [];
  for (const s of which) {
    if (s === "cpu") out.push(cpuSection(ui, width));
    if (s === "mem" && r.mem) out.push(memSection(ui, width));
    if (s === "battery" && r.battery) {
      out.push(section(ui.t, "Battery", `${r.battery.percent}%`, "ok", r.battery.state, [batteryBar(ui.t, r.battery, width)], batteryIcon(r.battery)));
    }
    if (PERIPHERAL_KINDS.includes(s) && r[s]?.length) {
      const meta = PERIPHERAL[s];
      for (const dev of r[s]) {
        const detail = [dev.name, dev.state].filter(Boolean).join(" · ");
        out.push(section(ui.t, meta.label, `${dev.percent}%`, dev.level, detail, [peripheralBar(ui.t, dev, width)], meta.icon));
      }
    }
    if (s === "gpu" && r.gpu) out.push(gpuSection(ui, width));
    if (s === "net" && r.net) out.push(netSection(ui, width));
    if (s === "disk") r.disks.forEach((d) => out.push(diskSection(ui, width, d)));
    if (s === "temp" && (r.battery || r.temp || r.fan)) out.push(sensorSection(ui, width));
    if (s === "fan" && r.fan) out.push(fanSection(ui, width));
    if (s === "terms") out.push(terminalSection(ui, width));
    if (s === "procs") out.push(processSection(ui, width));
  }
  return out;
}

export function dashboard(ui) {
  const { t, r } = ui;
  const pad = 22;
  const twoColumns = ui.width >= 760;
  const inner = Math.max(200, ui.width - pad * 2);
  const leftW = twoColumns ? Math.floor((inner - 28) * 0.5) : inner;
  const rightW = twoColumns ? inner - 28 - leftW : inner;
  const subtitle = r ? [r.host, r.uptime !== null ? `up ${uptime(r.uptime)}` : null, ui.stale ? "paused" : "live"].filter(Boolean).join(" · ") : "";
  const header = h_flex()
    .h(56)
    .px(pad)
    .flex_none()
    .gap(10)
    .items_center()
    .border_b(1)
    .border_color(t.border)
    .child(svg(ICON("activity")).size(16).flex_none().text_color(t.muted))
    .child(div().text_size(15).font_semibold().text_color(t.foreground).child("System"))
    .child(div().flex_1().min_w(0).truncate().text_size(12).text_color(t.dim).child(subtitle))
    .child(
      h_flex()
        .id("show-in")
        .h(28)
        .px(10)
        .gap(6)
        .items_center()
        .rounded(7)
        .text_size(12)
        .cursor_pointer()
        // Not placed anywhere yet (just installed): this is the next step, so it's the filled button.
        .when(ui.placed !== false, (el) => el.border(1).border_color(t.border).text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground)))
        .when(ui.placed === false, (el) => el.bg(t.solid ?? t.accent).text_color(t.solid_foreground ?? t.background).font_medium())
        .on_click(() => ui.act.menu())
        .tooltip(ui.placed === false ? "Keep the stats in a sidebar, a bar or a drawer" : "Where the stats show, and which readings")
        .child(svg(ICON("panel-left")).size(13))
        .child("Show in…"),
    )
    .when(ui.fold, el => el.child(ui.fold))
    .when(Boolean(ui.overlay), (el) => el.child(iconButton(ui, "close", "x", "Close  esc", () => ui.act.close())));
  const left = ["cpu", "mem", "battery", "mouse", "keyboard", "headphones", "gpu", "net", "disk", "temp"];
  const right = ["terms", "procs"];
  const body = !r
    ? [v_flex().p(pad).child(waiting(ui))]
    : twoColumns
      ? [h_flex().px(pad).py(18).gap(28).items_start().child(v_flex().w(leftW).flex_none().gap(22).children(sections(ui, leftW, left))).child(v_flex().w(rightW).flex_none().gap(22).children(sections(ui, rightW, right)))]
      : [v_flex().px(pad).py(18).gap(22).children(sections(ui, inner, [...left.slice(0, 2), "terms", ...left.slice(2), "procs"]))];
  const footer = h_flex()
    .h(34)
    .px(pad)
    .flex_none()
    .gap(14)
    .items_center()
    .border_t(1)
    .border_color(t.border)
    .text_size(11)
    .text_color(t.dim)
    .child(div().child("↑↓ choose"))
    .child(div().child("⏎ go to it"))
    .when(Boolean(ui.overlay), (el) => el.child(div().child("esc close")))
    .child(div().flex_1())
    .child(div().child(ui.footnote ?? ""));
  return v_flex()
    .id("root")
    .size_full()
    .min_h(0)
    .bg(ui.overlay ? t.popover ?? t.background : t.background)
    .track_focus(ui.handle)
    .on_key_down((e, cx) => ui.act.key(e, cx))
    .on_size_change((size, cx) => ui.act.resized(size, cx))
    .child(header)
    .child(v_flex().id("dash-scroll").flex_1().min_h(0).overflow_y_scrollbar().when(ui.stale && Boolean(r), (el) => el.opacity(0.6)).children(body))
    .child(footer);
}

/** A tall column (a right sidebar of its own, a pane): the dashboard's sections, one under another. */
export function column(ui) {
  const { t, r } = ui;
  const pad = 16;
  const inner = Math.max(120, ui.width - pad * 2);
  return v_flex()
    .id("root")
    .size_full()
    .min_h(0)
    .bg(t.chrome)
    .on_size_change((size, cx) => ui.act.resized(size, cx))
    .child(
      h_flex()
        .px(pad)
        .h(41)
        .pt(14)
        .pb(5)
        .flex_none()
        .items_center()
        .gap(6)
        .child(div().text_size(11.5).font_medium().text_color(t.dim).child("System"))
        .when(Boolean(r?.host), (el) => el.child(div().min_w(0).truncate().text_size(10.5).text_color(t.dim).child(`· ${r.host}`)))
        .child(div().flex_1())
        .when(ui.fold, el => el.child(ui.fold))
        .child(iconButton(ui, "open-dashboard", "expand", `Open the dashboard${ui.dashKey ? `  ${ui.dashKey}` : ""}`, () => ui.act.dashboard()))
        .child(iconButton(ui, "panel-menu", "more", "Show in… and readings", () => ui.act.menu())),
    )
    .child(
      v_flex()
        .id("column-scroll")
        .flex_1()
        .min_h(0)
        .px(pad)
        .pb(14)
        .gap(20)
        .overflow_y_scrollbar()
        .when(ui.stale && Boolean(r), (el) => el.opacity(0.55))
        .children(r ? sections(ui, inner, [...ui.metrics.filter((m) => m !== "top"), ...(ui.metrics.includes("top") ? ["terms"] : [])]) : [waiting(ui)]),
    );
}

// ---------------------------------------------------------------------------
// The menu: where the stats show (each place on or off) and which readings.

export function menu(ui) {
  const { t } = ui;
  const title = (text) => div().px(8).pt(6).pb(4).text_size(11).text_color(t.dim).child(text);
  const check = (on) => (on ? svg(ICON("check")).size(13).flex_none().text_color(t.foreground) : div().size(13).flex_none());
  const item = (id, icon, label, on, enabled, tip, click, hint) =>
    h_flex()
      .id(id)
      .h(29)
      .px(8)
      .gap(9)
      .flex_none()
      .rounded(7)
      .items_center()
      .text_size(12.5)
      .text_color(enabled ? t.foreground : t.dim)
      .when(enabled, (el) => el.cursor_pointer().hover((s) => s.bg(t.hover)).on_click((_e, cx) => click(cx)))
      .when(Boolean(tip), (el) => el.tooltip(tip))
      .when(Boolean(icon), (el) => el.child(svg(ICON(icon)).size(14).flex_none().text_color(enabled ? t.muted : t.dim)))
      .child(div().flex_1().min_w(0).truncate().child(label))
      .when(Boolean(hint), (el) => el.child(div().text_size(11).text_color(t.dim).child(hint)))
      .child(check(on));
  const spots = SPOTS.map((s) => {
    const state = ui.spots[s.id];
    return item(`spot-${s.id}`, s.icon, s.label, state.on, state.enabled, state.enabled ? s.about : state.why, () => ui.act.place(s.id));
  });
  const readings = METRICS.map((m) => item(`metric-${m.id}`, null, m.label, ui.metrics.includes(m.id), true, m.about, () => ui.act.metric(m.id)));
  return v_flex()
    .id("root")
    .when(!ui.width, (el) => el.w_full())
    .when(Boolean(ui.width), (el) => el.w(ui.width))
    .p(5)
    .bg(t.popover)
    .child(title("Show system stats in"))
    .children(spots)
    .when(Boolean(ui.note), (el) => el.child(div().px(8).pt(4).pb(2).text_size(11).text_color(t.dim).child(ui.note)))
    .child(div().h(1).mx(4).my(5).bg(t.border))
    .child(title("Readings"))
    .children(readings)
    .child(div().h(1).mx(4).my(5).bg(t.border))
    .when(Boolean(ui.canControlFans), (el) => el.child(item("menu-fans", "fan", "Fan control…", false, true, "Adjust fan speeds and presets", () => ui.act.fans())))
    .child(item("menu-dashboard", "expand", "Open dashboard", false, true, null, () => ui.act.dashboard(), ui.dashKey));
}

// ---------------------------------------------------------------------------
// The fan control popup: presets, linked or per-fan RPM sliders, and one-time helper setup.

function fanSlider(ui, state, id, accent) {
  const { t } = ui;
  return Slider.new(state).w_full().child(
    SliderTrack.new(state)
      .flex()
      .items_center()
      .h(18)
      .w_full()
      .cursor_pointer()
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .child(
        SliderIndicator.new(state)
          .relative()
          .w_full()
          .h(4)
          .rounded(2)
          .bg(alpha(t.foreground, 0.14))
          .range_style((fill) => fill.rounded(2).bg(accent))
          .child(SliderThumb.new(state).id(`${id}-thumb`).size(12).rounded(6).bg(t.foreground).ml(-6).mt(-4).shadow_sm()),
      ),
  );
}

export function fansPopup(ui) {
  const { t, r, mono } = ui;
  const fans = ui.fans ?? [];
  const state = ui.fanState ?? { linked: true, busy: null, error: null, safety: null, dragging: {} };
  const manual = fans.some((f) => f.mode === "manual");
  const currentPreset = activePreset(fans);
  const accent = manual ? t.accent : tone(t, "fan", r?.fan?.level ?? "ok");

  const header = h_flex()
    .h(44)
    .px(12)
    .gap(8)
    .flex_none()
    .items_center()
    .border_b(1)
    .border_color(t.border)
    .child(svg(ICON("fan")).size(14).flex_none().text_color(manual ? t.accent : t.muted))
    .child(div().text_size(13).font_semibold().text_color(t.foreground).child("Fans"))
    .child(
      div()
        .px(6)
        .py(2)
        .rounded(5)
        .text_size(10.5)
        .font_medium()
        .bg(manual ? alpha(t.accent, 0.16) : alpha(t.foreground, 0.06))
        .text_color(manual ? t.accent : t.muted)
        .child(manual ? "Manual" : "Auto"),
    )
    .child(div().flex_1())
    .when(r?.temp?.headline != null, (el) =>
      el.child(
        h_flex()
          .gap(4)
          .items_center()
          .text_size(11.5)
          .child(div().text_color(t.dim).child("CPU"))
          .child(div().font_family(mono).text_color(textTone(t, r.temp.level)).child(degrees(r.temp.headline))),
      ),
    )
    .when(Boolean(ui.overlay), (el) => el.child(iconButton(ui, "fans-close", "x", "Close  esc", () => ui.act.close())));

  const body = [];

  if (!ui.fanSupported) {
    body.push(div().text_size(12).text_color(t.muted).child("Native fan control is available on macOS."));
  } else if (!fans.length) {
    body.push(div().text_size(12).text_color(t.muted).child(r ? "No controllable fans were detected on this Mac." : "Reading the machine…"));
  } else if (!ui.fanInstalled) {
    // Live read-only speeds + one-click helper setup.
    const list = v_flex()
      .gap(8)
      .children(
        fans.map((f, i) =>
          v_flex()
            .gap(4)
            .child(
              h_flex()
                .items_center()
                .justify_between()
                .text_size(11.5)
                .child(div().text_color(t.muted).child(`Fan ${i + 1}`))
                .child(div().font_family(mono).text_color(textTone(t, f.level)).child(exactRpm(f.rpm))),
            )
            .child(bar(f.fraction, { width: 300, height: 5, color: tone(t, "fan", f.level), track: track(t) })),
        ),
      );
    const explain = div()
      .p(10)
      .rounded(8)
      .bg(alpha(t.foreground, 0.04))
      .border(1)
      .border_color(t.border)
      .text_size(11.5)
      .text_color(t.muted)
      .child("Writing AppleSMC fan speeds needs a small one-time root helper. It stays idle at 0% CPU in Auto and returns fans to Auto at 98°C or quit.");
    const busy = Boolean(state.busy);
    const installBtn = h_flex()
      .id("fans-install")
      .h(32)
      .w_full()
      .items_center()
      .justify_center()
      .gap(7)
      .rounded(7)
      .bg(t.solid ?? t.accent)
      .text_color(t.solid_foreground ?? t.background)
      .text_size(12)
      .font_medium()
      .when(busy, (el) => el.opacity(0.65))
      .when(!busy, (el) => el.cursor_pointer().on_click((_e, cx) => ui.act.fanInstall(cx)))
      .child(svg(ICON("fan")).size(13))
      .child(state.busy || "Enable fan control");
    body.push(list, explain, installBtn);
    if (state.error) {
      body.push(div().id("fans-error").text_size(11).text_color(t.ansi1 ?? t.blocked).child(state.error));
    }
  } else {
    // Installed: presets, link switch, live RPM sliders.
    const busy = Boolean(state.busy);
    const presets = h_flex()
      .gap(4)
      .children(
        FAN_PRESETS.map((p) => {
          const active = currentPreset === p.id;
          return h_flex()
            .id(`fan-preset-${p.id}`)
            .flex_1()
            .h(28)
            .items_center()
            .justify_center()
            .rounded(6)
            .text_size(11.5)
            .font_medium()
            .when(active, (el) => el.bg(t.solid ?? t.accent).text_color(t.solid_foreground ?? t.background))
            .when(!active, (el) =>
              el
                .bg(alpha(t.foreground, 0.05))
                .text_color(t.muted)
                .when(!busy, (b) => b.hover((s) => s.bg(t.hover).text_color(t.foreground))),
            )
            .when(busy, (el) => el.opacity(0.65))
            .when(!busy, (el) => el.cursor_pointer().on_click((_e, cx) => ui.act.fanPreset(p.id, cx)))
            .child(p.label);
        }),
      );
    body.push(presets);

    if (state.busy) {
      body.push(
        h_flex()
          .id("fans-busy")
          .gap(7)
          .items_center()
          .text_size(11)
          .text_color(t.muted)
          .child(div().size(6).rounded(3).flex_none().bg(t.accent).loop("opacity", { from: 0.25, to: 1, period: 900 }))
          .child(state.busy),
      );
    }
    if (state.safety) {
      body.push(
        div()
          .id("fans-safety")
          .px(9)
          .py(6)
          .rounded(6)
          .bg(alpha(t.ansi3 ?? t.working, 0.14))
          .text_size(11)
          .text_color(t.ansi3 ?? t.working)
          .child(state.safety),
      );
    }
    if (state.error) {
      body.push(
        div()
          .id("fans-error")
          .px(9)
          .py(6)
          .rounded(6)
          .bg(alpha(t.ansi1 ?? t.blocked, 0.14))
          .text_size(11)
          .text_color(t.ansi1 ?? t.blocked)
          .child(state.error),
      );
    }

    if (fans.length > 1) {
      const linked = state.linked;
      body.push(
        h_flex()
          .items_center()
          .justify_between()
          .child(div().text_size(11.5).text_color(t.muted).child("Link all fans"))
          .child(
            h_flex()
              .id("fan-link-toggle")
              .w(30)
              .h(17)
              .px(2)
              .items_center()
              .rounded(9)
              .bg(linked ? t.accent : alpha(t.foreground, 0.16))
              .cursor_pointer()
              .on_click((_e, cx) => ui.act.fanLink(cx))
              .when(linked, (el) => el.child(div().flex_1()))
              .child(div().size(13).rounded(7).bg(t.foreground)),
          ),
      );
    }

    if (state.linked || fans.length === 1) {
      const range = ui.fanRange ?? { min: fans[0].min ?? 0, max: fans[0].max ?? 6000 };
      const draggingRpm = state.dragging.all;
      const avgRpm = fans.reduce((a, f) => a + f.rpm, 0) / fans.length;
      const targetRpm = draggingRpm ?? (manual ? fans[0].target : null);
      const sliderBlock = v_flex()
        .gap(4)
        .child(
          h_flex()
            .items_center()
            .justify_between()
            .text_size(11.5)
            .child(div().text_color(t.foreground).font_medium().child(fans.length > 1 ? "All fans" : "Fan 1"))
            .child(
              h_flex()
                .gap(6)
                .items_center()
                .font_family(mono)
                .child(div().text_color(t.foreground).child(exactRpm(avgRpm)))
                .when(targetRpm != null, (el) => el.child(div().text_color(t.accent).child(`→ ${Math.round(targetRpm)}`))),
            ),
        )
        .when(Boolean(ui.linkedSlider), (el) => el.child(fanSlider(ui, ui.linkedSlider, "fan-slider-all", accent)))
        .child(
          h_flex()
            .items_center()
            .justify_between()
            .font_family(mono)
            .text_size(10)
            .text_color(t.dim)
            .child(rpm(range.min).replace(" rpm", ""))
            .child(pct(range.max > 0 ? avgRpm / range.max : 0))
            .child(rpm(range.max).replace(" rpm", "")),
        );
      body.push(sliderBlock);

      if (fans.length > 1) {
        body.push(
          h_flex()
            .gap(6)
            .children(
              fans.map((f, i) =>
                h_flex()
                  .flex_1()
                  .h(26)
                  .px(8)
                  .items_center()
                  .justify_between()
                  .rounded(6)
                  .bg(alpha(t.foreground, 0.04))
                  .text_size(11)
                  .child(div().text_color(t.muted).child(`Fan ${i + 1}`))
                  .child(div().font_family(mono).text_color(textTone(t, f.level)).child(exactRpm(f.rpm))),
              ),
            ),
        );
      }
    } else {
      fans.forEach((f, i) => {
        const drag = state.dragging[f.id];
        const targetRpm = drag ?? (f.mode === "manual" ? f.target : null);
        const s = ui.fanSliders?.[i];
        body.push(
          v_flex()
            .gap(3)
            .child(
              h_flex()
                .items_center()
                .justify_between()
                .text_size(11.5)
                .child(div().text_color(t.foreground).font_medium().child(`Fan ${i + 1}`))
                .child(
                  h_flex()
                    .gap(6)
                    .items_center()
                    .font_family(mono)
                    .child(div().text_color(t.foreground).child(exactRpm(f.rpm)))
                    .when(targetRpm != null, (el) => el.child(div().text_color(t.accent).child(`→ ${Math.round(targetRpm)}`))),
                ),
            )
            .when(Boolean(s), (el) => el.child(fanSlider(ui, s, `fan-slider-${f.id}`, accent)))
            .child(
              h_flex()
                .items_center()
                .justify_between()
                .font_family(mono)
                .text_size(10)
                .text_color(t.dim)
                .child(rpm(f.min ?? 0).replace(" rpm", ""))
                .child(pct(f.fraction))
                .child(rpm(f.max ?? 0).replace(" rpm", "")),
            ),
        );
      });
    }
  }

  const footer = h_flex()
    .h(32)
    .px(12)
    .flex_none()
    .items_center()
    .justify_between()
    .border_t(1)
    .border_color(t.border)
    .text_size(10.5)
    .text_color(t.dim)
    .child(div().child("Auto-resets at 98°C or quit"))
    .when(Boolean(ui.fanInstalled), (el) =>
      el.child(
        div()
          .id("fans-uninstall")
          .px(6)
          .py(2)
          .rounded(4)
          .text_color(t.muted)
          .cursor_pointer()
          .hover((s) => s.bg(t.hover).text_color(t.foreground))
          .tooltip("Return fans to Auto and remove the privileged helper")
          .on_click((_e, cx) => ui.act.fanUninstall(cx))
          .child("Uninstall"),
      ),
    );

  return v_flex()
    .id("root")
    .when(!ui.width, (el) => el.size_full())
    .when(Boolean(ui.width), (el) => el.w(ui.width))
    .min_h(0)
    .bg(t.popover)
    .track_focus(ui.handle)
    .on_key_down((e, cx) => ui.act.key(e, cx))
    .child(header)
    .child(v_flex().id("fans-body").flex_1().min_h(0).p(12).gap(12).overflow_y_scrollbar().children(body))
    .child(footer);
}

export { busiest };
