// Status page (public/status.html, status/cs.html). Reads the status Worker's
// snapshot (status/logic.ts, PublicSnapshot) and draws it. That Worker runs on
// another Cloudflare account, so its answer is checked against fixed lists and
// only ever reaches the page through textContent: the worst a taken-over status
// account can do here is show a wrong status, never its own words.
"use strict";

const STATUS_URL = "https://spendrr-status.spendrr-info.workers.dev/v1/status";
const REFRESH_MS = 60 * 1000;
// The Worker checks every minute; older than this and the page says so
// instead of showing the last known state as current.
const STALE_MS = 5 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const DAYS = 90;
const NARROW_DAYS = 30;
// A day bar turns red from this much downtime, amber below it.
const RED_DOWN_MS = 30 * 60 * 1000;
// Outages listed openly; the rest is under "Older".
const RECENT = 5;

const COMPONENTS = ["ark", "chain", "lnaddr", "push", "spendrr"];
const STATUSES = ["ok", "degraded", "down", "unknown"];

const CS = document.documentElement.lang === "cs";
// Names that take a plural verb.
const PLURAL = CS ? ["chain", "push"] : ["push"];
const T = CS
  ? {
      state: { ok: "Funguje", degraded: "Omezeně", down: "Nefunguje", unknown: "Bez dat" },
      one: { degraded: ["funguje omezeně", "fungují omezeně"], down: ["nefunguje", "nefungují"] },
      was: { degraded: "omezeně", down: "mimo provoz" },
      allOk: "Všechny služby fungují",
      someDown: "Něco nefunguje",
      someDegraded: "Něco funguje omezeně",
      stale: "Stav neznámý",
      failed: "Stav se nenačetl",
      failedSub: "Zkus to za minutu znovu.",
      collecting: "Sbíráme první data",
      collectingSub: "Kontroly začaly před chvílí.",
      lastCheck: (t) => `Poslední kontrola ${t} UTC`,
      lastCheckAgo: (d, t) => `Poslední kontrola před ${d}, v\u00a0${t}\u00a0UTC.`,
      since: (t) => `Od ${t} UTC. Tvoje peníze jsou v bezpečí.`,
      starting: "Začíná",
      overdue: (d) => `Zpožděné ${d}`,
      now: "Právě teď",
      nowSince: (t) => `od ${t} UTC`,
      range: (a, b) => `${a} až ${b}`,
      over: (d) => `${d}, vyřešeno`,
      byHand: "Doplněno z logů a ručních kontrol.",
      noOutage: (d) => `Od ${d} žádný výpadek.`,
      older: (n) => `Starší (${n})`,
      noData: "Bez dat",
      noDowntime: "Bez výpadku",
      dayDown: (d) => `Mimo provoz ${d}`,
      dayDegraded: (d) => `Omezeně ${d}`,
      bars: (up, bad) => `Posledních 90 dní: v provozu ${up}, dní s potížemi: ${bad}`,
    }
  : {
      state: { ok: "Working", degraded: "Limited", down: "Down", unknown: "No data" },
      one: { degraded: ["is limited", "are limited"], down: ["is down", "are down"] },
      was: { degraded: "limited", down: "down" },
      allOk: "All services are working",
      someDown: "Something is down",
      someDegraded: "Something is limited",
      stale: "Status unknown",
      failed: "Status unavailable",
      failedSub: "Try again in a minute.",
      collecting: "Collecting the first data",
      collectingSub: "Checks started a moment ago.",
      lastCheck: (t) => `Last check ${t} UTC`,
      lastCheckAgo: (d, t) => `Last check ${d} ago, at\u00a0${t}\u00a0UTC.`,
      since: (t) => `Since ${t} UTC. Your funds are safe.`,
      starting: "Starting",
      overdue: (d) => `Overdue ${d}`,
      now: "Now",
      nowSince: (t) => `since ${t} UTC`,
      range: (a, b) => `${a} to ${b}`,
      over: (d) => `${d}, resolved`,
      byHand: "Reconstructed from logs and manual checks.",
      noOutage: (d) => `No incidents since ${d}.`,
      older: (n) => `Older (${n})`,
      noData: "No data",
      noDowntime: "No downtime",
      dayDown: (d) => `Down ${d}`,
      dayDegraded: (d) => `Limited ${d}`,
      bars: (up, bad) => `Last 90 days: ${up} uptime, days with trouble: ${bad}`,
    };

const $ = (id) => document.getElementById(id);
const row = (id) => document.querySelector(`.st-svc[data-c="${id}"]`);
// The page's own words are the names, so each language has them in one place.
const nameOf = (id) => row(id).querySelector(".st-name").textContent;

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

const SVG = "http://www.w3.org/2000/svg";
const SIGN = {
  ok: "M7 12.5l3.4 3.4L17 9",
  degraded: "M12 6.5v6.2M12 16.6v.1",
  down: "M8.3 8.3l7.4 7.4M15.7 8.3l-7.4 7.4",
  unknown: "M9.4 9.6a2.7 2.7 0 1 1 3.9 2.4c-.9.5-1.3 1-1.3 1.9M12 16.9v.1",
};
function markOf(status) {
  const svg = document.createElementNS(SVG, "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("class", `st-mark st-mark--${status}`);
  svg.setAttribute("aria-hidden", "true");
  const disc = document.createElementNS(SVG, "circle");
  for (const [k, v] of [["cx", 12], ["cy", 12], ["r", 12]]) disc.setAttribute(k, v);
  const sign = document.createElementNS(SVG, "path");
  sign.setAttribute("d", SIGN[status]);
  svg.append(disc, sign);
  return svg;
}

const isTime = (n) => Number.isSafeInteger(n) && n > 0;

// The snapshot with only what this page knows about, or null if it is not one.
function parseSnapshot(raw) {
  if (!raw || raw.v !== 2 || !isTime(raw.checkedAt) || !isTime(raw.dataFrom) || typeof raw.components !== "object") return null;
  const components = {};
  for (const c of COMPONENTS) {
    const v = raw.components[c];
    if (!v || !STATUSES.includes(v.status) || !isTime(v.since)) return null;
    components[c] = { status: v.status, since: v.since };
  }
  const incidents = (Array.isArray(raw.incidents) ? raw.incidents : []).filter(
    (i) =>
      i &&
      COMPONENTS.includes(i.c) &&
      (i.s === "degraded" || i.s === "down") &&
      isTime(i.from) &&
      (i.to === null || (isTime(i.to) && i.to >= i.from)) &&
      (i.r === undefined || (i.r === true && i.to !== null)),
  );
  const knownFrom = {};
  for (const c of COMPONENTS) {
    const t = raw.knownFrom && raw.knownFrom[c];
    if (isTime(t) && t < raw.dataFrom) knownFrom[c] = t;
  }
  // Optional: older snapshots have no round time.
  const nextRoundAt = isTime(raw.nextRoundAt) ? raw.nextRoundAt : null;
  return { checkedAt: raw.checkedAt, dataFrom: raw.dataFrom, knownFrom, components, incidents, nextRoundAt };
}

const LOCALE = CS ? "cs-CZ" : "en-US";
const fmtTime = (ms) => new Date(ms).toISOString().slice(11, 16);
const fmtDate = (ms) =>
  new Date(ms).toLocaleDateString(LOCALE, { month: CS ? "numeric" : "short", day: "numeric", year: "numeric", timeZone: "UTC" });
const fmtDay = (ms) =>
  new Date(ms).toLocaleDateString(LOCALE, { month: CS ? "numeric" : "short", day: "numeric", timeZone: "UTC" });
const dayOf = (ms) => Math.floor(ms / DAY_MS) * DAY_MS;
// The hour alone while it is the same day as the reference, else with its date.
const fmtMoment = (ms, ref) => (dayOf(ms) === dayOf(ref) ? fmtTime(ms) : `${fmtDay(ms)}, ${fmtTime(ms)}`);
function fmtDur(ms) {
  const m = Math.max(1, Math.round(ms / 60000));
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60);
  return m % 60 ? `${h} h ${m % 60} min` : `${h} h`;
}
const fmtPct = (v) => (v >= 100 ? "100" : v.toFixed(2).replace(".", CS ? "," : ".")) + (CS ? "\u00a0%" : "%");

function overlap(a0, a1, b0, b1) {
  return Math.max(0, Math.min(a1, b1) - Math.max(a0, b0));
}

// Downtime and degraded time of one component inside [from, to).
function badTime(snap, id, from, to, now) {
  let down = 0;
  let degraded = 0;
  for (const i of snap.incidents) {
    if (i.c !== id) continue;
    const t = overlap(i.from, i.to ?? now, from, to);
    if (i.s === "down") down += t;
    else degraded += t;
  }
  return { down, degraded };
}

// Since when a component's state is known: the first check, or earlier from
// logs entered by hand (a known start, or a recorded incident).
function knownFrom(snap, id) {
  let from = snap.knownFrom[id] ?? snap.dataFrom;
  for (const i of snap.incidents) if (i.r && i.c === id) from = Math.min(from, i.from);
  return from;
}

function dayInfo(snap, id, ago, now) {
  const dayStart = dayOf(now) - ago * DAY_MS;
  const from = Math.max(dayStart, knownFrom(snap, id));
  // Nothing is known past the last check: a page left with old data shows no green days it never saw.
  const to = Math.min(dayStart + DAY_MS, now, snap.checkedAt);
  if (to <= from) return { dayStart, covered: 0 };
  const { down, degraded } = badTime(snap, id, from, to, now);
  return { dayStart, covered: to - from, down, degraded };
}

// Incidents that overlap in time are one outage (the Lightning address follows
// the Ark server down), newest first. `end` is null while any of them lasts.
function outagesOf(incidents) {
  const out = [];
  for (const i of [...incidents].sort((a, b) => a.from - b.from)) {
    const last = out[out.length - 1];
    if (last && (last.end === null || i.from <= last.end)) {
      last.items.push(i);
      last.end = last.end === null || i.to === null ? null : Math.max(last.end, i.to);
    } else out.push({ from: i.from, end: i.to, items: [i] });
  }
  return out.reverse();
}

function answerOf(snap, now, failed) {
  if (!snap) return failed ? ["unknown", T.failed, T.failedSub] : ["unknown", T.collecting, T.collectingSub];
  if (now - snap.checkedAt > STALE_MS) {
    return ["unknown", T.stale, T.lastCheckAgo(fmtDur(now - snap.checkedAt), fmtMoment(snap.checkedAt, now))];
  }
  const lastCheck = T.lastCheck(fmtTime(snap.checkedAt));
  for (const status of ["down", "degraded"]) {
    const hit = COMPONENTS.filter((c) => snap.components[c].status === status);
    if (!hit.length) continue;
    const title =
      hit.length === 1
        ? `${nameOf(hit[0])} ${T.one[status][PLURAL.includes(hit[0]) ? 1 : 0]}`
        : status === "down"
          ? T.someDown
          : T.someDegraded;
    return [status, title, T.since(fmtMoment(Math.min(...hit.map((c) => snap.components[c].since)), now))];
  }
  if (COMPONENTS.some((c) => snap.components[c].status === "unknown")) return ["unknown", T.collecting, lastCheck];
  return ["ok", T.allOk, lastCheck];
}

function renderAnswer(snap, now, failed) {
  const [status, title, sub] = answerOf(snap, now, failed);
  $("answer").querySelector(".st-mark").replaceWith(markOf(status));
  document.querySelector(".st-hold")?.remove();
  // A live region: written only when it says something new, or it would be read out every minute.
  if ($("st-title").textContent !== title) $("st-title").textContent = title;
  $("st-sub").textContent = sub;
}

function renderServices(snap, now) {
  const stale = !snap || now - snap.checkedAt > STALE_MS;
  for (const c of COMPONENTS) {
    const status = stale ? "unknown" : snap.components[c].status;
    const state = row(c).querySelector(".st-state");
    state.className = `st-state st-state--${status}`;
    state.replaceChildren(markOf(status), el("span", "", T.state[status]));

    const bars = row(c).querySelector(".st-bars");
    if (!bars.children.length) {
      bars.classList.remove("st-bars--wait");
      for (let ago = DAYS - 1; ago >= 0; ago--) {
        const bar = el("i");
        bar.dataset.c = c;
        bar.dataset.ago = String(ago);
        bars.append(bar);
      }
    }
    const sums = { [DAYS]: { covered: 0, down: 0 }, [NARROW_DAYS]: { covered: 0, down: 0 } };
    let bad = 0;
    for (const bar of bars.children) {
      const ago = Number(bar.dataset.ago);
      const d = snap ? dayInfo(snap, c, ago, now) : { covered: 0 };
      if (d.covered) {
        for (const n of [DAYS, NARROW_DAYS]) {
          if (ago >= n) continue;
          sums[n].covered += d.covered;
          sums[n].down += d.down;
        }
        if (d.down > 0 || d.degraded > 0) bad++;
      }
      const look = d.covered === 0 ? "none" : d.down >= RED_DOWN_MS ? "down" : d.down > 0 || d.degraded > 0 ? "warn" : "";
      bar.className = [look, ago >= NARROW_DAYS ? "old" : "", bar.classList.contains("sel") ? "sel" : ""].join(" ").trim();
    }
    const up = (n) => (sums[n].covered ? fmtPct(100 * (1 - sums[n].down / sums[n].covered)) : "");
    row(c).querySelector(".st-up").replaceChildren(el("span", "st-wide", up(DAYS)), el("span", "st-narrow", up(NARROW_DAYS)));
    bars.setAttribute("aria-label", sums[DAYS].covered ? T.bars(up(DAYS), bad) : T.noData);
  }
}

// Ark rounds: when the next one is due. The server moves the time forward
// after each round, so a time slightly in the past means one is running.
const ROUND_RUNNING_MS = 3 * 60 * 1000;
function fmtClock(ms) {
  const s = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(s / 3600);
  const mm = String(Math.floor((s % 3600) / 60)).padStart(2, "0");
  const ss = String(s % 60).padStart(2, "0");
  return h ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
}

function renderRound() {
  if (!settled) return;
  const now = Date.now();
  const snap = current;
  const hidden = !snap || !snap.nextRoundAt || now - snap.checkedAt > STALE_MS || snap.components.ark.status === "down";
  $("round").hidden = hidden;
  if (hidden) return;
  const left = snap.nextRoundAt - now;
  const time = $("st-round");
  if (left > 0) time.replaceChildren(fmtClock(left));
  else if (-left < ROUND_RUNNING_MS) time.replaceChildren(T.starting);
  else time.replaceChildren(markOf("degraded"), T.overdue(fmtDur(-left)));
}

// One outage: when, then each service with how long it lasted there. With old data (`stale`) one that was still going
// on is not said to last until now.
function outageRow(o, until, stale) {
  const live = o.end === null;
  const li = el("li", "st-out");
  const body = el("div", "st-out-body");
  const when = el("p", "st-out-when");
  when.append(
    el("b", "", live && !stale ? T.now : fmtDay(o.from)),
    el("span", "", live ? T.nowSince(stale ? fmtTime(o.from) : fmtMoment(o.from, until)) : T.range(fmtTime(o.from), fmtMoment(o.end, o.from))),
  );
  body.append(when);
  for (const i of o.items) {
    const line = el("p", "st-out-item");
    const lasted = fmtDur((i.to ?? until) - i.from);
    line.append(el("span", "", `${nameOf(i.c)} ${T.was[i.s]}`), el("span", "", live && i.to !== null ? T.over(lasted) : lasted));
    body.append(line);
  }
  if (o.items.some((i) => i.r)) body.append(el("p", "st-out-note", T.byHand));
  li.append(markOf(o.items.some((i) => i.s === "down") ? "down" : "degraded"), body);
  return li;
}

function renderIncidents(snap, now) {
  const all = snap ? outagesOf(snap.incidents) : [];
  const stale = snap !== null && now - snap.checkedAt > STALE_MS;
  const rows = (list) => list.map((o) => outageRow(o, stale ? snap.checkedAt : now, stale));
  $("incidents").classList.remove("st-outs--wait");
  $("no-incidents").textContent = all.length ? "" : snap ? T.noOutage(fmtDate(snap.dataFrom)) : T.noData;
  $("recent").hidden = !all.length;
  $("recent").replaceChildren(...rows(all.slice(0, RECENT)));
  const older = all.slice(RECENT);
  // Filled in place: the reader's open list stays open, and keeps the focus, over the next refresh.
  $("older").hidden = !older.length;
  $("older").querySelector("summary").textContent = T.older(older.length);
  $("older").querySelector("ul").replaceChildren(...rows(older));
}

let current = null;
// False until the first answer (or failure): the round card keeps its placeholder until then.
let settled = false;

function render(snap, failed) {
  current = snap;
  settled = true;
  const now = Date.now();
  renderAnswer(snap, now, failed);
  renderServices(snap, now);
  renderRound();
  renderIncidents(snap, now);
}

// ---- day tooltip -------------------------------------------------------------

const isBar = (target) => target instanceof Element && target.matches(".st-bars i");

function showTip(bar) {
  const tip = $("st-tip");
  const now = Date.now();
  const ago = Number(bar.dataset.ago);
  const d = current ? dayInfo(current, bar.dataset.c, ago, now) : { dayStart: dayOf(now) - ago * DAY_MS, covered: 0 };
  const lines = [];
  if (!d.covered) lines.push(T.noData);
  else {
    if (d.down) lines.push(T.dayDown(fmtDur(d.down)));
    if (d.degraded) lines.push(T.dayDegraded(fmtDur(d.degraded)));
    if (!d.down && !d.degraded) lines.push(T.noDowntime);
  }
  const title = d.covered ? `${fmtDay(d.dayStart)} · ${fmtPct(100 * (1 - d.down / d.covered))}` : fmtDay(d.dayStart);
  tip.replaceChildren(el("b", "", title), el("span", "", lines.join(", ")));
  tip.style.left = "0px"; // measured at full width, not squeezed against an edge
  tip.classList.add("on");
  const r = bar.getBoundingClientRect();
  const w = tip.offsetWidth;
  tip.style.left = `${Math.max(8, Math.min(innerWidth - w - 8, r.left + r.width / 2 - w / 2))}px`;
  tip.style.top = `${Math.max(8, r.top - tip.offsetHeight - 8)}px`;
  document.querySelectorAll(".st-bars i.sel").forEach((e) => e.classList.remove("sel"));
  bar.classList.add("sel");
}

function hideTip() {
  $("st-tip").classList.remove("on");
  document.querySelectorAll(".st-bars i.sel").forEach((e) => e.classList.remove("sel"));
}

document.addEventListener("pointerover", (e) => {
  if (isBar(e.target)) showTip(e.target);
});
document.addEventListener("pointerout", (e) => {
  if (isBar(e.target)) hideTip();
});
document.addEventListener("click", (e) => {
  if (isBar(e.target)) showTip(e.target);
  else hideTip();
});
addEventListener("scroll", hideTip, { passive: true });

// ---- theme -------------------------------------------------------------------

$("theme-toggle").addEventListener("click", () => {
  const next = document.documentElement.getAttribute("data-theme") === "dark" ? "light" : "dark";
  document.documentElement.setAttribute("data-theme", next);
  try {
    localStorage.setItem("spendrr-status-theme", next);
  } catch {}
});

// ---- loading -----------------------------------------------------------------

async function load() {
  try {
    const res = await fetch(STATUS_URL, { cache: "no-store" });
    if (res.status === 503) return render(null, false);
    if (!res.ok) throw new Error(String(res.status));
    const snap = parseSnapshot(await res.json());
    if (!snap) throw new Error("bad snapshot");
    render(snap, false);
  } catch {
    // Keep showing the last good snapshot: it turns "Status unknown" by itself once stale.
    render(current, current === null);
  }
}

load();
setInterval(load, REFRESH_MS);
setInterval(renderRound, 1000);
