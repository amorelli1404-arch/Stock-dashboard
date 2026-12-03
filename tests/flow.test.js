"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");

for (const f of ["orderflow/config", "orderflow/analytics", "futures/engine", "futures/feed", "flow/core", "flow/absorption", "flow/liquidity", "flow/cvd", "flow/tape", "flow/profile", "flow/mtf", "flow/signals", "flow/replay", "flow/binance"]) require("../" + f + ".js");
const FL = globalThis.FL, FD = globalThis.FD;

const T0 = Date.UTC(2026, 10, 20, 15, 0, 0); // Fri 10:00 ET
const hub0 = (sym = "MNQ", cfg) => FL.createHub(sym, { cfg });
const T = (hub, price, size, side, ts, id) => FL.trade(hub, { price, size, side, ts, id });
const book = (hub, bids, asks, ts) => FL.bookUpdate(hub, { bids, asks, ts });

test("all four contracts are supported with their tick values", () => {
  for (const s of ["MES", "MNQ", "ES", "NQ"]) assert.ok(FD.SYMBOLS[s] && FL.SYMBOLS.includes(s));
  assert.equal(FD.SYMBOLS.MES.tickValue, 1.25);
  assert.equal(FD.SYMBOLS.MNQ.tickValue, 0.5);
  assert.equal(FD.SYMBOLS.ES.tickValue, 12.5);
  assert.equal(FD.SYMBOLS.NQ.tickValue, 5);
});

test("hub rejects duplicates and bad trades, and classifies the aggressor", () => {
  const h = hub0();
  assert.ok(T(h, 100, 5, "buy", T0, "a"));
  assert.equal(T(h, 100, 5, "buy", T0, "a"), null, "same id is dropped");
  assert.equal(T(h, 0, 5, "buy", T0 + 1), null);
  assert.equal(T(h, 100, 5, "buy", NaN), null);
  assert.equal(h.stats.dups, 1);
  assert.equal(h.stats.invalid, 2);
  book(h, [[99.75, 10]], [[100.25, 10]], T0 + 2);
  const t = T(h, 100.25, 2, undefined, T0 + 3);
  assert.equal(t.side, "buy");
  assert.equal(t.inferred, true);
  assert.equal(T(h, 99.75, 2, undefined, T0 + 4).side, "sell");
  assert.equal(h.session.cvd, 5 + 2 - 2);
});

test("a trade far older than the newest is dropped as late", () => {
  const h = hub0();
  T(h, 100, 1, "buy", T0 + 60000);
  assert.equal(T(h, 100, 1, "buy", T0), null);
  assert.equal(h.stats.late, 1);
});

test("module failures are recorded, not swallowed or thrown", () => {
  const h = hub0();
  h.mod.abs = null;
  T(h, 100, 1, "buy", T0);
  assert.ok(h.errors.abs && h.errors.abs.count >= 1);
});

/* ---------- Absorption ---------- */
function feed(h, n, f) { for (let i = 0; i < n; i++) f(i); }

test("repeated aggressive buying at one price that holds is flagged as absorption with a SHORT bias", () => {
  const h = hub0("MNQ", { abs: { minVol: 100, sens: 3, windowMs: 45000, alertConf: 50, minRepeats: 4, minIntensity: 30 } });
  book(h, [[24999.75, 50]], [[25000, 300]], T0);
  feed(h, 40, (i) => { T(h, 25000, 10, "buy", T0 + i * 700); if (i % 8 === 0) T(h, 24999.75, 3, "sell", T0 + i * 700 + 5); });
  const ev = h.mod.abs.events.filter((e) => e.kind === "absorption");
  assert.ok(ev.length >= 1);
  assert.equal(ev[0].dir, "SHORT");
  assert.equal(ev[0].price, 25000);
  assert.ok(ev[0].buyVol > ev[0].sellVol && ev[0].n >= 4 && ev[0].conf > 0);
  assert.ok(ev[0].evidence.some((x) => /resting 300/.test(x)));
});

test("repeated aggressive selling that holds is a LONG absorption", () => {
  const h = hub0("MNQ", { abs: { minVol: 100, sens: 3, windowMs: 45000, alertConf: 50, minRepeats: 4, minIntensity: 30 } });
  feed(h, 40, (i) => { T(h, 25000, 10, "sell", T0 + i * 700); if (i % 8 === 0) T(h, 25000.5, 3, "buy", T0 + i * 700 + 5); });
  const ev = h.mod.abs.events.filter((e) => e.kind === "absorption");
  assert.ok(ev.length >= 1);
  assert.equal(ev[0].dir, "LONG");
});

test("heavy buying that breaks through is not absorption", () => {
  const h = hub0("MNQ", { abs: { minVol: 100, sens: 3, windowMs: 45000, alertConf: 50, minRepeats: 4, minIntensity: 30 } });
  feed(h, 40, (i) => T(h, 25000 + Math.floor(i / 4) * 0.25, 10, "buy", T0 + i * 700));
  assert.equal(h.mod.abs.events.filter((e) => e.kind === "absorption").length, 0);
});

test("without a book the evidence says resting size is unknown and confidence is lower", () => {
  const cfg = { abs: { minVol: 100, sens: 3, windowMs: 45000, alertConf: 50, minRepeats: 4, minIntensity: 30 } };
  const run = (withBook) => {
    const h = hub0("MNQ", cfg);
    if (withBook) book(h, [[24999.75, 50]], [[25000, 300]], T0);
    feed(h, 40, (i) => { T(h, 25000, 10, "buy", T0 + i * 700, "x" + i); if (i % 8 === 0) T(h, 24999.75, 3, "sell", T0 + i * 700 + 5, "y" + i); });
    return h.mod.abs.events[0];
  };
  const a = run(true), b = run(false);
  assert.ok(b.conf < a.conf);
  assert.ok(b.evidence.some((x) => /unknown/.test(x)));
});

test("buying volume that fades while price is pinned at the high is exhaustion", () => {
  const h = hub0("MNQ", { abs: { minVol: 60, sens: 3, windowMs: 45000, alertConf: 50, minRepeats: 4, minIntensity: 30 } });
  for (let i = 0; i < 60; i++) {
    const ts = T0 + i * 750, early = i < 20, size = early ? 12 : i < 40 ? 6 : 2;
    T(h, 25000 + (early ? Math.min(i, 8) * 0.25 : 2), size, "buy", ts);
  }
  const ex = h.mod.abs.events.filter((e) => e.kind === "exhaustion");
  assert.ok(ex.length >= 1);
  assert.equal(ex[0].dir, "SHORT");
});

/* ---------- Liquidity ---------- */
const lcfg = { liq: { large: 100, jump: 80, spoofMs: 5000, minReplenish: 3, icebergRatio: 2, persistMs: 10000 } };

test("a level that refills after being hit is an iceberg CANDIDATE, never a confirmed iceberg", () => {
  const h = hub0("MNQ", lcfg);
  let ts = T0;
  book(h, [[24999.75, 40]], [[25000, 120]], ts);
  for (let i = 0; i < 6; i++) {
    ts += 500; T(h, 25000, 100, "buy", ts);
    ts += 100; book(h, [[24999.75, 40]], [[25000, 120]], ts);
  }
  const a = h.mod.liq.alerts.filter((x) => x.type === "iceberg");
  assert.ok(a.length >= 1);
  assert.match(a[0].text, /Iceberg candidate/);
  assert.equal(h.caps.mbo, false);
  assert.equal(FL.liq.iceLabel(h), "Iceberg candidate");
  const row = FL.liq.table(h).find((r) => r.tick === 100000);
  assert.ok(row.candidate && row.replenish >= 3 && row.executed >= 600);
});

test("large size that vanishes without trading is a pull; repeated pulls are a possible spoofing pattern, not a claim", () => {
  const h = hub0("MNQ", lcfg);
  let ts = T0;
  book(h, [[24999.75, 40]], [[25000, 30]], ts);
  T(h, 25000, 1, "buy", ts);
  for (let i = 0; i < 3; i++) {
    ts += 1000; book(h, [[24999.75, 40]], [[25000, 30], [25000.25 + i * 0.25, 400], [25002, 20]], ts);
    ts += 1500; book(h, [[24999.75, 40]], [[25000, 30], [25002, 20]], ts);
    ts += 100;
  }
  const types = h.mod.liq.alerts.map((a) => a.type);
  assert.ok(types.includes("pull"));
  const spoof = h.mod.liq.alerts.find((a) => a.type === "spoof");
  assert.ok(spoof);
  assert.match(spoof.text, /Possible spoofing pattern/);
  assert.match(spoof.text, /Not confirmed/);
});

test("liquidity that is consumed by trades is not reported as pulled", () => {
  const h = hub0("MNQ", lcfg);
  let ts = T0;
  book(h, [[24999.75, 40]], [[25000, 300]], ts);
  ts += 500; T(h, 25000, 280, "buy", ts);
  ts += 100; book(h, [[24999.75, 40]], [[25000, 20]], ts);
  assert.equal(h.mod.liq.alerts.filter((a) => a.type === "pull").length, 0);
  assert.ok(h.mod.liq.consumed >= 280);
});

test("the heatmap keeps time columns of bid and ask size", () => {
  const h = hub0("MNQ", lcfg);
  for (let i = 0; i < 5; i++) book(h, [[24999.75, 10 + i]], [[25000, 20 + i]], T0 + i * 600);
  assert.equal(h.mod.liq.cols.length, 5);
  assert.equal(h.mod.liq.cols[4].asks.get(100000), 24);
});

/* ---------- CVD divergence ---------- */
const bar = (i, h, l, cvd) => ({ t: i * 60000, h, l, c: l, cvd });

test("too few closed bars: no signal and the reason is given", () => {
  const r = FL.cvd.detect([bar(0, 10, 5, 0), bar(1, 11, 6, 5)], { minBars: 12, pivot: 2, hidden: true }, 60000);
  assert.equal(r.events.length, 0);
  assert.equal(r.status.ok, false);
  assert.match(r.status.reason, /Needs 12 closed bars/);
});

function series(prices, cvds) { return prices.map((p, i) => bar(i, p + 1, p, cvds[i])); }
const cfgD = { minBars: 12, pivot: 2, hidden: true };

test("price higher high with lower CVD high is a regular bearish divergence", () => {
  const p = [10, 12, 15, 12, 10, 11, 13, 17, 13, 11, 10, 9, 10, 11];
  const c = [0, 20, 40, 30, 20, 25, 30, 25, 20, 15, 10, 5, 8, 9];
  const r = FL.cvd.detect(series(p, c), cfgD, 60000);
  const d = r.events.filter((e) => e.kind === "high" && e.type === "regular");
  assert.equal(d.length, 1);
  assert.equal(d[0].dir, "SHORT");
  assert.ok(d[0].strength > 0 && d[0].durationMs === 5 * 60000);
});

test("price lower low with higher CVD low is a regular bullish divergence", () => {
  const p = [20, 18, 15, 18, 20, 19, 17, 13, 17, 19, 20, 21, 20, 19];
  const c = [0, -20, -40, -30, -20, -25, -30, -25, -20, -15, -10, -5, -8, -9];
  const d = FL.cvd.detect(series(p, c), cfgD, 60000).events.filter((e) => e.kind === "low" && e.type === "regular");
  assert.equal(d.length, 1);
  assert.equal(d[0].dir, "LONG");
});

test("hidden divergence: lower price high with higher CVD high is hidden bearish, and it can be switched off", () => {
  const p = [10, 12, 17, 12, 10, 11, 13, 15, 13, 11, 10, 9, 10, 11];
  const c = [0, 20, 30, 25, 20, 25, 35, 45, 40, 30, 20, 10, 12, 14];
  const on = FL.cvd.detect(series(p, c), cfgD, 60000).events.filter((e) => e.type === "hidden" && e.kind === "high");
  assert.equal(on.length, 1);
  assert.equal(on[0].dir, "SHORT");
  assert.equal(FL.cvd.detect(series(p, c), Object.assign({}, cfgD, { hidden: false }), 60000).events.filter((e) => e.type === "hidden").length, 0);
});

test("a pivot is only used after enough bars have closed, so it cannot repaint", () => {
  const p = [10, 12, 15, 12, 10, 11, 13, 17, 13, 11, 10, 9, 10, 11];
  const c = [0, 20, 40, 30, 20, 25, 30, 25, 20, 15, 10, 5, 8, 9];
  const full = FL.cvd.detect(series(p, c), cfgD, 60000).events[0];
  const cut = FL.cvd.detect(series(p.slice(0, 9), c.slice(0, 9)), Object.assign({}, cfgD, { minBars: 8 }), 60000);
  assert.equal(cut.events.filter((e) => e.type === "regular").length, 0, "second pivot (bar 7) needs bars 8 and 9 closed");
  assert.equal(full.confirmedAt, series(p, c)[full.p2 + 2].t + 60000);
});

test("the CVD module runs per timeframe on real bars and reports status per timeframe", () => {
  const h = hub0();
  const ev = FL.simSession("MNQ", 40, { startTs: T0, icebergs: false });
  ev.forEach((e) => (e.k === "t" ? FL.trade(h, e) : FL.bookUpdate(h, e)));
  FL.tick(h, h.lastTs);
  assert.equal(h.mod.cvd.status["5m"].ok, false, "only ~8 closed 5-minute bars after 40 minutes");
  assert.equal(h.mod.cvd.status["15s"].ok, true);
  FL.cvd.seriesFor(h, "session");
});

/* ---------- Tape ---------- */
test("trades per second, volume per second and the pressure meter", () => {
  const h = hub0();
  for (let i = 0; i < 20; i++) T(h, 25000, 2, i < 16 ? "buy" : "sell", T0 + i * 100);
  const s = FL.tape.snapshot(h, T0 + 1950);
  assert.equal(s.tps1, 10);
  assert.ok(s.pressure > 0.5 && s.pressure <= 1);
  assert.equal(s.buy5, 32);
  assert.equal(FL.tape.snapshot(h, T0 + 60000).tps1, 0, "decays when the tape goes quiet");
});

test("one aggressive order printing through several levels at the same time is a sweep", () => {
  const h = hub0("MNQ", { tape: { large: 50, burstMin: 9999, sweepLevels: 3, sweepMin: 20, sweepMs: 10, minSize: 0, rows: 60 } });
  T(h, 25000, 8, "buy", T0); T(h, 25000.25, 8, "buy", T0); T(h, 25000.5, 8, "buy", T0 + 1); T(h, 25000.75, 8, "buy", T0 + 2);
  T(h, 25000.75, 1, "sell", T0 + 500);
  const sw = h.mod.tape.events.find((e) => e.type === "sweep");
  assert.ok(sw);
  assert.equal(sw.side, "buy");
  assert.equal(sw.levels, 4);
  assert.equal(sw.size, 32);
});

test("a run of large prints on one side is flagged, and a burst needs both size and one-sidedness", () => {
  const h = hub0("MNQ", { tape: { large: 20, burstMin: 100, sweepLevels: 9, sweepMin: 9999, sweepMs: 10, minSize: 0, rows: 60 } });
  for (let i = 0; i < 40; i++) T(h, 25000 + (i % 3) * 0.25, 2, i % 2 ? "buy" : "sell", T0 + i * 1500);
  for (let i = 0; i < 4; i++) T(h, 25001, 30, "sell", T0 + 70000 + i * 800);
  const types = h.mod.tape.events.map((e) => e.type);
  assert.ok(types.includes("consecutive"));
  assert.ok(types.includes("burst"));
  assert.ok(h.mod.tape.events.find((e) => e.type === "burst").side === "sell");
});

test("tape rows honour the minimum size and the row count", () => {
  const h = hub0();
  for (let i = 0; i < 30; i++) T(h, 25000, i + 1, "buy", T0 + i * 100);
  const r = FL.tape.rows(h, { minSize: 20, count: 5 });
  assert.equal(r.length, 5);
  assert.ok(r.every((x) => x.size >= 20));
  assert.equal(r[0].size, 30, "newest first");
});

/* ---------- Market profile ---------- */
test("session helpers: the CME trade date flips at 18:00 ET", () => {
  const sun = FL.et.ms(2026, 11, 22, 18, 0), fri = FL.et.ms(2026, 11, 20, 16, 59), prior = FL.et.ms(2026, 11, 20, 17, 59);
  assert.equal(FL.et.tradeDate(sun), "2026-11-23");
  assert.equal(FL.et.tradeDate(fri), "2026-11-20");
  assert.equal(FL.et.tradeDate(prior), "2026-11-20");
  assert.equal(FL.et.sessionMinute(sun), 0);
  assert.equal(FL.et.sessionStart("2026-11-23"), sun);
  assert.equal(FL.et.ms(2026, 7, 6, 9, 30), Date.UTC(2026, 6, 6, 13, 30), "daylight saving time");
  assert.equal(FL.sessionLabel(FL.et.ms(2026, 11, 20, 10, 0)), "RTH");
  assert.equal(FL.sessionLabel(FL.et.ms(2026, 11, 20, 3, 0)), "ETH");
});

function dayWith(key, spec) {
  const day = FL.prof.dayFromJSON({ key, source: "live", open: spec.open, close: spec.close, slices: spec.slices });
  return day;
}

test("profile: POC, 70% value area, single prints, poor high and low volume nodes", () => {
  const h = hub0();
  const rows = [];
  // two heavy zones at 100 and 110, a thin gap between, a single-print tail at the bottom, flat top with two periods
  const vol = (tick, a, b, si) => [tick, a, b, si];
  const mk = (list) => { const m = new Map(); list.forEach(([tick, a, b, si]) => { if (!m.has(si)) m.set(si, []); m.get(si).push([tick, a, b]); }); return Array.from(m.entries()); };
  const si0 = 930 / 5, si6 = si0 + 6; // 9:30 and 10:00 (periods 0 and 1)
  const list = [];
  for (let t = 100; t <= 104; t++) list.push(vol(t, 400, 400, si0), vol(t, 300, 300, si6));
  for (let t = 105; t <= 108; t++) list.push(vol(t, 5, 5, si0));
  for (let t = 109; t <= 112; t++) list.push(vol(t, 350, 350, si0), vol(t, 350, 350, si6));
  list.push(vol(95, 10, 10, si0), vol(96, 10, 10, si0), vol(97, 10, 10, si0));
  const day = dayWith("2026-11-20", { open: 100, close: 110, slices: mk(list) });
  FL.prof.addDay(h, day);
  h.session.key = "2026-11-20";
  const p = FL.prof.compute(h, "session", "RTH").profile;
  assert.ok(p.poc >= 100 && p.poc <= 112);
  assert.ok(p.vah >= p.poc && p.val <= p.poc);
  assert.ok(p.singles.some((s) => s.tail && s.lo === 95 && s.hi === 97), "tail of single prints at the low");
  assert.equal(p.poorHigh, true, "two periods at the high");
  assert.equal(p.poorLow, false);
  assert.ok(p.lvn.some((t) => t >= 105 && t <= 108), "thin zone between the two heavy zones");
  assert.ok(p.hvn.length >= 1 || p.poc);
  assert.equal(FL.prof.compute(h, "session", "ETH").profile, null, "no ETH trades in this day");
});

test("previous session levels and naked POCs", () => {
  const h = hub0();
  const mk = (key, tickBase, poc) => FL.prof.dayFromJSON({ key, open: tickBase, close: tickBase, slices: [[186, [[tickBase, 10, 10], [poc, 500, 500], [tickBase + 4, 10, 10]]]] });
  FL.prof.addDay(h, mk("2026-11-17", 100, 102));
  FL.prof.addDay(h, mk("2026-11-18", 120, 122)); // never traded 102: naked
  FL.prof.addDay(h, mk("2026-11-19", 104, 106)); // 104..108 range does not include 102 or 122
  h.session.key = "2026-11-20";
  FL.prof.addDay(h, mk("2026-11-20", 107, 108));
  const names = FL.keyLevels(h).map((l) => l.name);
  assert.ok(names.includes("pPOC") && names.includes("PDH") && names.includes("dPOC"));
  const naked = FL.prof.naked(h).map((n) => n.key);
  assert.ok(naked.includes("2026-11-17") && naked.includes("2026-11-18"));
  const cmp = FL.prof.compare(h);
  assert.ok(cmp.rel && cmp.rows.length === 4);
});

test("weekly and monthly views merge the days they cover", () => {
  const h = hub0();
  const mk = (key, poc) => FL.prof.dayFromJSON({ key, open: poc, close: poc, slices: [[186, [[poc, 100, 100]]]] });
  ["2026-11-16", "2026-11-17", "2026-11-18", "2026-11-20"].forEach((k, i) => FL.prof.addDay(h, mk(k, 100 + i)));
  FL.prof.addDay(h, mk("2026-10-30", 90));
  h.session.key = "2026-11-20";
  assert.equal(FL.prof.weekStart("2026-11-20"), "2026-11-16");
  assert.equal(FL.prof.compute(h, "week", "RTH").keys.length, 4);
  assert.equal(FL.prof.compute(h, "month", "RTH").keys.length, 4);
  assert.equal(FL.prof.compute(h, "prev", "RTH").keys[0], "2026-11-18");
});

test("acceptance and rejection at a level, from closed 1-minute bars", () => {
  const b = (o, hi, l, c) => ({ o, h: hi, l, c, closed: true });
  const accepted = [b(95, 96, 94, 95), b(96, 101, 95, 101), b(101, 103, 100, 102), b(102, 104, 101, 103), b(103, 105, 102, 104)];
  assert.equal(FL.prof.reaction(accepted, 104, 100).state, "accepted above");
  const rejected = [b(105, 106, 104, 105), b(104, 105, 99, 104), b(104, 108, 103, 107), b(107, 109, 106, 108)];
  assert.match(FL.prof.reaction(rejected, 108, 100).state, /rejected/);
  assert.equal(FL.prof.reaction([b(95, 96, 94, 95)], 95, 120).state, "untested");
});

test("JSON import refuses malformed days", () => {
  assert.equal(FL.prof.dayFromJSON({ key: "bad", slices: [] }), null);
  assert.equal(FL.prof.dayFromJSON({ key: "2026-11-20", slices: [[1, [["x", -1, 2]]]] }), null);
  const ok = FL.prof.dayFromJSON({ key: "2026-11-20", slices: [[1, [[100, 2, 3]]]] });
  assert.equal(FL.prof.dayFromJSON(FL.prof.dayToJSON(ok)).vol, 5);
});

test("simulated history is labelled sim and joins the simulator's starting price", () => {
  const days = FL.prof.simHistory("MNQ", 3, "2026-11-20");
  assert.equal(days.length, 3);
  assert.ok(days.every((d) => d.source === "sim" && d.vol > 0));
  assert.deepEqual(days.map((d) => d.key), ["2026-11-17", "2026-11-18", "2026-11-19"]);
  assert.equal(days[2].close, Math.round(FD.SYMBOLS.MNQ.base / FD.SYMBOLS.MNQ.tick));
});

/* ---------- Multi-timeframe ---------- */
test("multi-timeframe summary scores every timeframe and names agreement or conflict", () => {
  const h = hub0();
  FL.simSession("MNQ", 30, { startTs: T0 }).forEach((e) => (e.k === "t" ? FL.trade(h, e) : FL.bookUpdate(h, e)));
  const s = FL.mtf.summary(h);
  FL.TFS.forEach((tf) => assert.ok(s.frames[tf.key].ok));
  assert.ok(["ALIGNED LONG", "ALIGNED SHORT", "LEANING LONG", "LEANING SHORT", "CONFLICT", "MIXED"].includes(s.status));
  assert.equal(h.engines["15s"].cfg.barMs, 15000);
  assert.equal(h.engines["5m"].cfg.barMs, 300000);
});

test("empty hub does not break the multi-timeframe view", () => {
  const s = FL.mtf.summary(hub0());
  assert.equal(s.status, "MIXED");
  assert.equal(s.frames["1m"].ok, false);
});

/* ---------- Signals and backtest ---------- */
function runStream(events, cfg, upTo) {
  const h = hub0("MNQ", cfg);
  for (const e of events) { if (upTo && e.ts > upTo) break; if (e.k === "t") FL.trade(h, e); else FL.bookUpdate(h, e); }
  return h;
}
const EV = FL.simSession("MNQ", 90, { startTs: T0, seed: 20261122 });

test("a setup needs several kinds of evidence and carries stop, targets, risk/reward and an honest score", () => {
  const h = runStream(EV);
  const s = h.mod.sig.setups;
  assert.ok(s.length >= 1, "this seed produces at least one multi-evidence setup");
  s.forEach((x) => {
    assert.ok(x.types.length >= 3, "never a single indicator");
    assert.ok(x.score >= 55 && x.score <= 100);
    assert.ok(x.stopTicks >= 16 && x.stopTicks <= 60);
    assert.ok(x.targets.length >= 1 && x.rr > 0);
    assert.ok(x.dir === "LONG" ? x.invalidTick < x.tick && x.targets[0].tick > x.tick : x.invalidTick > x.tick && x.targets[0].tick < x.tick);
    assert.ok(x.evidence.every((e) => e.text && e.q >= 0 && e.q <= 1));
    assert.ok(x.mode === "sim");
  });
});

test("signals do not use future data: truncating the stream leaves earlier signals identical", () => {
  const full = runStream(EV).mod.sig.setups.slice().reverse();
  assert.ok(full.length >= 1);
  const cutAt = full[Math.min(1, full.length - 1)].ts + 1;
  const part = runStream(EV, undefined, cutAt).mod.sig.setups.slice().reverse();
  const strip = (s) => JSON.stringify([s.ts, s.dir, s.tick, s.setupType, s.score, s.invalidTick, s.targets]);
  assert.deepEqual(part.map(strip), full.filter((s) => s.ts <= cutAt).map(strip));
});

test("each evidence type can be switched off and a higher evidence requirement removes setups", () => {
  const base = runStream(EV).mod.sig.setups.length;
  const strict = runStream(EV, { sig: Object.assign({}, FL.defaults(FD.SYMBOLS.MNQ).sig, { minEvidence: 6, minScore: 95 }) }).mod.sig.setups.length;
  assert.ok(strict < base || base === 0);
  const noAbs = runStream(EV, { sig: Object.assign({}, FL.defaults(FD.SYMBOLS.MNQ).sig, { enabled: { abs: false, liq: true, cvd: true, tape: true, prof: true, mtf: true } }) });
  noAbs.mod.sig.setups.forEach((s) => assert.ok(!s.types.includes("abs")));
});

test("setups are followed to stop, target or time-out using later trades only, and the numbers add up", () => {
  const h = runStream(EV);
  const done = h.mod.sig.setups.filter((s) => s.outcome);
  assert.ok(done.length >= 1);
  done.forEach((s) => {
    assert.ok(["stop", "target", "timeout"].includes(s.outcome.why));
    assert.ok(s.outcome.durationMs >= 0);
    const step = s.dir === "LONG" ? 1 : -1;
    assert.equal(s.outcome.ticks, (s.outcome.exitTick - s.tick) * step);
    assert.equal(s.outcome.usd, s.outcome.ticks * FD.SYMBOLS.MNQ.tickValue);
    if (s.outcome.why === "stop") assert.ok(s.outcome.ticks < 0);
    if (s.outcome.why === "target") assert.ok(s.outcome.ticks > 0);
  });
});

test("performance metrics: win rate, average win and loss, drawdown, time in trade and breakdowns", () => {
  const mk = (symbol, session, setupType, usd, closedAt, durationMs) => ({ symbol, session, setupType, outcome: { usd, r: usd / 10, closedAt, durationMs, win: usd > 0 } });
  const list = [mk("MNQ", "RTH", "abs+cvd", 20, 1, 60000), mk("MNQ", "RTH", "abs+cvd", -10, 2, 30000), mk("ES", "ETH", "liq+tape", -30, 3, 90000), mk("ES", "ETH", "liq+tape", 40, 4, 120000), { symbol: "ES", session: "RTH", setupType: "x", outcome: null }];
  const p = FL.sig.performance(list);
  assert.equal(p.all.n, 5); assert.equal(p.all.closed, 4); assert.equal(p.all.open, 1);
  assert.equal(p.all.winPct, 50);
  assert.equal(p.all.avgWin, 30); assert.equal(p.all.avgLoss, -20);
  assert.equal(p.all.total, 20);
  assert.equal(p.all.maxDD, 40, "cumulative 20, 10, -20, 20: peak 20 to trough -20");
});

/* ---------- Replay ---------- */
test("recordings parse from relay files and page exports, skipping bad lines", () => {
  const relay = [JSON.stringify({ rx: T0, symbol: "MNQ", events: [{ type: "trade", price: 25000, size: 2, side: "buy", ts: T0, id: "a" }, { type: "book", bids: [[24999.75, 5]], asks: [[25000, 5]] }, { type: "levels", pdh: 1 }] }),
    "not json", JSON.stringify([{ type: "trade", price: 25000.25, size: 1, ts: T0 + 5 }]), JSON.stringify({ type: "trade", price: -1, size: 1, ts: T0 })].join("\n");
  const r = FL.parseRecording(relay);
  assert.equal(r.symbol, "MNQ");
  assert.equal(r.events.length, 3);
  assert.equal(r.events.filter((e) => e.k === "b")[0].ts, T0, "book takes the relay receive time");
  assert.equal(r.skipped, 3);
  const hub = runStream(EV.slice(0, 2000));
  const back = FL.parseRecording(FL.exportRecording(hub));
  assert.equal(back.symbol, "MNQ");
  assert.equal(back.events.length, hub.rec.ev.length);
});

test("replay reproduces live results, seeking back rebuilds exactly, and the clock never runs past the data", () => {
  const live = runStream(EV);
  const rp = FL.createReplayer("MNQ", EV);
  const done = rp.runAll();
  assert.equal(done.stats.trades, live.stats.trades);
  assert.equal(done.mod.sig.setups.length, live.mod.sig.setups.length);
  assert.equal(done.mod.abs.events.length, live.mod.abs.events.length);
  const mid = rp.start + (rp.end - rp.start) / 2;
  rp.seek(mid);
  const atMid = rp.hub.stats.trades, cvdMid = rp.hub.session.cvd;
  assert.ok(atMid > 0 && atMid < live.stats.trades);
  rp.seek(rp.end);
  rp.seek(mid);
  assert.equal(rp.hub.stats.trades, atMid, "backward seek gives the same state as the first time");
  assert.equal(rp.hub.session.cvd, cvdMid);
  assert.ok(rp.hub.lastTs <= mid);
});

test("play, pause and speed move data time and stop at the end", () => {
  const rp = FL.createReplayer("MNQ", EV.slice(0, 6000));
  rp.setSpeed(10); rp.play();
  const before = rp.clock;
  rp.step(1000);
  assert.ok(rp.clock - before >= 9000 && rp.clock - before <= 10050);
  rp.pause(); const c = rp.clock; rp.step(1000);
  assert.equal(rp.clock, c, "paused does not advance");
  rp.setSpeed("max"); rp.play();
  for (let i = 0; i < 50 && !rp.ended; i++) rp.step(100);
  assert.equal(rp.ended, true);
  assert.equal(rp.playing, false);
  assert.equal(rp.setSpeed(99) || rp.speed, 1, "unknown speeds fall back to 1x");
});

test("replay hubs are labelled replay and do not re-record", () => {
  const rp = FL.createReplayer("MNQ", EV.slice(0, 500));
  rp.seek(rp.end);
  assert.equal(rp.hub.mode, "replay");
  assert.equal(rp.hub.rec.ev.length, 0);
});

test("Binance messages normalise to venue-sided trades and depth, and crypto hubs work end to end", () => {
  const n = FL.binance.normalize({ stream: "btcusdt@aggTrade", data: { e: "aggTrade", a: 77, p: "98000.10", q: "0.250", T: T0, m: true } });
  assert.deepEqual(n.trades, [{ ts: T0, price: 98000.1, size: 0.25, side: "sell", id: 77 }], "buyer is maker => aggressor sold");
  assert.equal(FL.binance.normalize({ data: { e: "aggTrade", a: 78, p: "1", q: "1", T: T0, m: false } }).trades[0].side, "buy");
  const d = FL.binance.normalize({ data: { e: "depthUpdate", T: T0, b: [["98000.0", "3"]], a: [["98000.1", "2"]] } });
  assert.equal(d.trades.length, 0); assert.deepEqual(d.book.bids, [["98000.0", "3"]]);
  assert.deepEqual(FL.binance.normalize({ data: { e: "other" } }), { trades: [], book: null });
  assert.deepEqual(FL.binance.normalize(null), { trades: [], book: null });
  const h = FL.createHub("BTCUSDT", { mode: "live", sourceLabel: "Binance Futures" });
  assert.ok(FL.trade(h, n.trades[0]));
  assert.equal(FL.trade(h, n.trades[0]), null, "duplicate aggregate id is dropped");
  assert.ok(FL.bookUpdate(h, { bids: d.book.bids, asks: d.book.asks, ts: T0 }));
  assert.equal(h.stats.inferred, 0, "side comes from the venue");
});

test("Binance stream urls are fixed hosts and only for the supported crypto symbols", () => {
  const u = FL.binance.streamUrls("BTCUSDT");
  assert.match(u.trades, /^wss:\/\/fstream\.binance\.com\/market\/stream\?streams=btcusdt@aggTrade$/);
  assert.match(u.depth, /^wss:\/\/fstream\.binance\.com\/public\/stream\?streams=btcusdt@depth20@100ms$/);
  assert.equal(FL.binance.streamUrls("MNQ"), null);
  assert.equal(FL.binance.streamUrls("btcusdt&x=1"), null);
  assert.ok(FD.SYMBOLS.BTCUSDT.hidden && !FL.SYMBOLS.includes("BTCUSDT"));
});

test("Binance markets mirror the Order Flow symbol table, including the index and commodity trackers", () => {
  for (const k of ["BTCUSDT", "ETHUSDT", "SPYUSDT", "QQQUSDT", "XAUUSDT", "CLUSDT"]) {
    assert.ok(FL.isCrypto(k), k);
    assert.ok(FL.binance.streamUrls(k).trades.endsWith(k.toLowerCase() + "@aggTrade"));
  }
  const q = FD.SYMBOLS.QQQUSDT;
  assert.equal(q.tick, 0.01); assert.ok(q.big > 0 && q.rest === 40 && q.hidden);
  const h = FL.createHub("QQQUSDT", { mode: "live" });
  assert.ok(FL.trade(h, { price: 671.89, size: 20.11, side: "sell", ts: T0, id: 1 }));
});
