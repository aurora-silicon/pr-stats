// SPDX-License-Identifier: MIT
// PR stats dashboard: reads data/prs.json (written by gen.py) and draws the
// tiles, three by-day charts and the weekly table for the selected repository.

const TARGET_H = 6;
const DAY = 86400e3;
const SERIES = [
  { key: "p50", label: "median", color: "var(--series-1)" },
  { key: "p90", label: "p90", color: "var(--series-2)" },
];
const SVGNS = "http://www.w3.org/2000/svg";
const $ = (id) => document.getElementById(id);
const tooltip = $("tooltip");

function pct(sorted, p) {
  if (!sorted.length) return null;
  const i = (sorted.length - 1) * p, lo = Math.floor(i), hi = Math.ceil(i);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (i - lo);
}
const median = (xs) => pct([...xs].sort((a, b) => a - b), 0.5);
const fmtTick = (h) => (h < 1 ? `${Math.round(h * 60)} min` : h < 24 ? `${h} h` : h % 168 === 0 ? `${h / 168} w` : `${h / 24} d`);
const hoursOpen = (r) => (Date.parse(r.m) - Date.parse(r.o)) / 3600e3;
const utcDay = (t) => Math.floor(t / DAY) * DAY;

function fmtHours(h) {
  if (h == null) return "–";
  if (h < 1) return `${Math.round(h * 60)} min`;
  if (h < 48) return `${h < 10 ? h.toFixed(1) : Math.round(h)} h`;
  return `${(h / 24).toFixed(1)} d`;
}
const fmtNum = (x) => (x == null ? "–" : x < 10 && x % 1 ? x.toFixed(1) : Math.round(x).toLocaleString("en"));
const fmtDay = (t) => new Date(t).toLocaleDateString("en", { day: "numeric", month: "short", timeZone: "UTC" });

function el(tag, attrs = {}, parent) {
  const e = document.createElementNS(SVGNS, tag);
  for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
  if (parent) parent.appendChild(e);
  return e;
}

function niceTicks(max, count = 4) {
  if (max <= 0) return [0, 1];
  const raw = max / count, mag = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((s) => s >= raw);
  const ticks = [];
  for (let v = 0; v <= max + step * 0.001; v += step) ticks.push(+v.toFixed(6));
  if (ticks[ticks.length - 1] < max) ticks.push(ticks[ticks.length - 1] + step);
  return ticks;
}

// One point per UTC merge day: count, median and p90 of the metric.
function byDay(merged, metric, start, end) {
  const buckets = new Map();
  for (const r of merged) {
    const d = utcDay(Date.parse(r.m));
    if (!buckets.has(d)) buckets.set(d, []);
    buckets.get(d).push(metric(r));
  }
  const days = [];
  for (let d = start; d <= end; d += DAY) {
    const xs = (buckets.get(d) || []).sort((a, b) => a - b);
    days.push({ t: d, n: xs.length, p50: pct(xs, 0.5), p90: pct(xs, 0.9) });
  }
  return days;
}

// Durations span minutes to weeks, so the latency chart uses a log scale
// with fixed time ticks; counts use a linear scale from zero.
const LOG_TICKS = [0.25, 1, 6, 24, 72, 168, 336, 720];
const LOG_FLOOR = 0.1;

function drawChart(host, days, fmt, target, log = false) {
  host.replaceChildren();
  const legend = document.createElement("div");
  legend.className = "legend";
  for (const s of SERIES) {
    const span = document.createElement("span");
    span.innerHTML = `<i style="background:${s.color}"></i>${s.label}`;
    legend.appendChild(span);
  }
  host.appendChild(legend);

  const W = 1000, H = 260, m = { l: 56, r: 56, t: 10, b: 26 };
  const svg = el("svg", { viewBox: `0 0 ${W} ${H}`, role: "img" }, host);
  const vals = days.flatMap((d) => [d.p50, d.p90]).filter((v) => v != null);
  const top = Math.max(target || 0, ...vals, 1);
  let ticks, y;
  const x = (i) => m.l + (i / Math.max(days.length - 1, 1)) * (W - m.l - m.r);
  if (log) {
    const lo = Math.min(...vals, 1);
    ticks = LOG_TICKS.filter((t) => t >= Math.min(lo, 1) / 4);
    while (ticks.length > 1 && ticks[ticks.length - 2] >= top) ticks.pop();
    const a = Math.log(Math.max(ticks[0], LOG_FLOOR)), b = Math.log(ticks[ticks.length - 1]);
    y = (v) => H - m.b - ((Math.log(Math.max(v, ticks[0])) - a) / (b - a)) * (H - m.t - m.b);
  } else {
    ticks = niceTicks(top);
    const ymax = ticks[ticks.length - 1];
    y = (v) => H - m.b - (v / ymax) * (H - m.t - m.b);
  }
  svg.setAttribute("aria-label", `Median and p90 by merge day, ${fmtDay(days[0].t)} to ${fmtDay(days[days.length - 1].t)}`);

  const grid = el("g", { class: "grid" }, svg);
  for (const v of ticks) {
    el("line", { x1: m.l, x2: W - m.r, y1: y(v), y2: y(v) }, grid);
    el("text", { x: m.l - 8, y: y(v) + 4, "text-anchor": "end" }, svg).textContent = log ? fmtTick(v) : fmt(v);
  }
  const axis = el("g", { class: "axis" }, svg);
  el("line", { x1: m.l, x2: W - m.r, y1: H - m.b, y2: H - m.b }, axis);
  // Day labels every few days, counted back from the newest so it is always labelled.
  const every = Math.ceil(days.length / 8);
  days.forEach((d, i) => {
    if ((days.length - 1 - i) % every === 0)
      el("text", { x: x(i), y: H - 8, "text-anchor": "middle" }, svg).textContent = fmtDay(d.t);
  });

  if (target) {
    el("line", { class: "target", x1: m.l, x2: W - m.r, y1: y(target), y2: y(target) }, svg);
    el("text", { x: W - m.r + 6, y: y(target) + 4 }, svg).textContent = `${log ? fmtTick(target) : fmt(target)} target`;
  }

  // Lines break over days with no merges rather than bridging them.
  for (const s of SERIES) {
    let d = "", pen = false;
    days.forEach((p, i) => {
      if (p[s.key] == null) { pen = false; return; }
      d += `${pen ? "L" : "M"}${x(i).toFixed(1)},${y(p[s.key]).toFixed(1)}`;
      pen = true;
    });
    el("path", { d, fill: "none", stroke: s.color, "stroke-width": 2, "stroke-linejoin": "round", "stroke-linecap": "round" }, svg);
  }
  // Direct labels at the last day with data, nudged apart if they collide.
  const last = [...days].reverse().find((p) => p.p50 != null);
  if (last) {
    const i = days.indexOf(last);
    let y50 = y(last.p50) + 4, y90 = y(last.p90) + 4;
    if (Math.abs(y50 - y90) < 12) y90 = y50 - 12;
    el("text", { x: x(i) + 8, y: y90 }, svg).textContent = "p90";
    el("text", { x: x(i) + 8, y: y50 }, svg).textContent = "median";
  }

  const cross = el("line", { class: "crosshair", y1: m.t, y2: H - m.b, visibility: "hidden" }, svg);
  const dots = SERIES.map((s) => el("circle", { r: 4.5, fill: s.color, stroke: "var(--surface-1)", "stroke-width": 2, visibility: "hidden" }, svg));
  const hit = el("rect", { x: m.l, y: m.t, width: W - m.l - m.r, height: H - m.t - m.b, fill: "transparent" }, svg);
  const hide = () => { cross.setAttribute("visibility", "hidden"); dots.forEach((c) => c.setAttribute("visibility", "hidden")); tooltip.hidden = true; };
  hit.addEventListener("pointerleave", hide);
  hit.addEventListener("pointermove", (ev) => {
    const box = svg.getBoundingClientRect();
    const sx = ((ev.clientX - box.left) / box.width) * W;
    const i = Math.max(0, Math.min(days.length - 1, Math.round(((sx - m.l) / (W - m.l - m.r)) * (days.length - 1))));
    const p = days[i];
    cross.setAttribute("x1", x(i)); cross.setAttribute("x2", x(i)); cross.setAttribute("visibility", "visible");
    SERIES.forEach((s, k) => {
      if (p[s.key] == null) return dots[k].setAttribute("visibility", "hidden");
      dots[k].setAttribute("cx", x(i)); dots[k].setAttribute("cy", y(p[s.key])); dots[k].setAttribute("visibility", "visible");
    });
    tooltip.innerHTML = `<div class="t-head">${fmtDay(p.t)} · ${p.n} PR${p.n === 1 ? "" : "s"}</div>` +
      SERIES.map((s) => `<div class="t-row"><i style="background:${s.color}"></i>${s.label}<b>${p[s.key] == null ? "–" : fmt(p[s.key])}</b></div>`).join("");
    tooltip.hidden = false;
    const tx = ev.clientX + 14, tw = tooltip.offsetWidth;
    tooltip.style.left = `${tx + tw > innerWidth ? ev.clientX - tw - 14 : tx}px`;
    tooltip.style.top = `${ev.clientY + 14}px`;
  });
}

function statusIcon(ok) {
  return ok
    ? `<svg width="14" height="14" viewBox="0 0 14 14" aria-hidden="true"><circle cx="7" cy="7" r="7" fill="var(--good)"/><path d="M4 7.2l2 2 4-4.4" stroke="#fff" stroke-width="1.6" fill="none" stroke-linecap="round" stroke-linejoin="round"/></svg>`
    : `<svg width="14" height="14" viewBox="0 0 14 14" aria-hidden="true"><circle cx="7" cy="7" r="7" fill="var(--critical)"/><path d="M7 3.6v4.2M7 10.2v.1" stroke="#fff" stroke-width="1.8" stroke-linecap="round"/></svg>`;
}

function tile(label, value, sub) {
  return `<div class="tile"><div class="label">${label}</div><div class="value">${value}</div><div class="sub">${sub}</div></div>`;
}

function render(data, repo) {
  const r = data.repos[repo];
  const gen = Date.parse(data.generated);
  const end = utcDay(gen), start = end - (data.days - 1) * DAY;
  const merged = r.merged.filter((p) => Date.parse(p.m) >= start);
  const recent = merged.filter((p) => Date.parse(p.m) >= gen - 7 * DAY);

  const age7 = median(recent.map(hoursOpen));
  const ok = age7 != null && age7 < TARGET_H;
  const open = r.open.filter((p) => !p.d);
  const openAge = median(open.map((p) => (gen - Date.parse(p.o)) / 3600e3));
  $("tiles").innerHTML = [
    tile("Median time to merge, 7 days", fmtHours(age7),
      `<span class="status ${ok ? "good" : "critical"}">${statusIcon(ok)}${ok ? "Under" : "Over"} the ${TARGET_H} h target</span>`),
    tile("Median comments at merge, 7 days", fmtNum(median(recent.map((p) => p.c))), `${fmtNum(median(merged.map((p) => p.c)))} over 30 days`),
    tile("Median lines changed, 7 days", fmtNum(median(recent.map((p) => p.l))), `${fmtNum(median(merged.map((p) => p.l)))} over 30 days`),
    tile("PRs merged per day, 7 days", fmtNum(recent.length / 7), `${merged.length.toLocaleString("en")} in 30 days`),
    tile("Open PRs, not draft", open.length.toLocaleString("en"), `median age ${fmtHours(openAge)}`),
  ].join("");

  drawChart($("chart-age"), byDay(merged, hoursOpen, start, end), fmtHours, TARGET_H, true);
  drawChart($("chart-comments"), byDay(merged, (p) => p.c, start, end), fmtNum);
  drawChart($("chart-size"), byDay(merged, (p) => p.l, start, end), fmtNum);

  // Weekly table, newest first, weeks starting Monday (UTC).
  const weeks = new Map();
  for (const p of merged) {
    const t = Date.parse(p.m), d = new Date(utcDay(t));
    const monday = utcDay(t) - ((d.getUTCDay() + 6) % 7) * DAY;
    if (!weeks.has(monday)) weeks.set(monday, []);
    weeks.get(monday).push(p);
  }
  const q = (xs, p) => pct([...xs].sort((a, b) => a - b), p);
  const rows = [...weeks.entries()].sort((a, b) => b[0] - a[0]).map(([w, ps]) => {
    const h = ps.map(hoursOpen), c = ps.map((p) => p.c), l = ps.map((p) => p.l);
    return `<tr><td>${fmtDay(w)}</td><td>${ps.length}</td><td>${fmtHours(q(h, 0.5))}</td><td>${fmtHours(q(h, 0.9))}</td>` +
      `<td>${fmtNum(q(c, 0.5))}</td><td>${fmtNum(q(c, 0.9))}</td><td>${fmtNum(q(l, 0.5))}</td><td>${fmtNum(q(l, 0.9))}</td></tr>`;
  });
  $("weeks").innerHTML = `<thead><tr><th>Week of</th><th>PRs</th><th>Time open, median</th><th>p90</th><th>Comments, median</th><th>p90</th><th>Lines, median</th><th>p90</th></tr></thead><tbody>${rows.join("")}</tbody>`;

  $("subtitle").textContent = `Every PR merged into ${data.org}/${repo} from ${fmtDay(start)} to ${fmtDay(end)}: how big it was, how many comments it collected before merging, and how long it stayed open.` +
    (r.skipped ? ` ${r.skipped} branch-merge PR${r.skipped === 1 ? "" : "s"} left out.` : "");
}

async function main() {
  const data = await (await fetch("./data/prs.json", { cache: "no-cache" })).json();
  const repos = Object.keys(data.repos);
  const want = new URLSearchParams(location.search).get("repo");
  let repo = repos.includes(want) ? want : repos[0];
  $("generated").textContent = `Updated ${new Date(data.generated).toLocaleString("en", { dateStyle: "medium", timeStyle: "short", timeZone: "UTC" })} UTC`;
  const picker = $("repo-picker");
  for (const name of repos) {
    const b = document.createElement("button");
    b.type = "button"; b.role = "radio"; b.textContent = name;
    b.addEventListener("click", () => {
      repo = name;
      const u = new URL(location.href); u.searchParams.set("repo", name); history.replaceState(null, "", u);
      sync();
    });
    picker.appendChild(b);
  }
  const sync = () => {
    for (const b of picker.children) b.setAttribute("aria-checked", String(b.textContent === repo));
    render(data, repo);
  };
  sync();
}
main();
