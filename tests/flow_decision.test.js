"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
for (const f of ["orderflow/config", "orderflow/analytics", "futures/engine", "futures/feed", "flow/core", "flow/absorption", "flow/liquidity", "flow/cvd", "flow/tape", "flow/profile", "flow/mtf", "flow/auction", "flow/control", "flow/signals", "flow/explain"]) require("../" + f + ".js");
const FL = globalThis.FL;

const T0 = Date.UTC(2026, 10, 20, 15, 0, 0);
const hub = () => FL.createHub("MNQ");
let id = 0;
const tr = (h, tick, size, side, ms) => FL.trade(h, { price: tick * h.tick, size, side, ts: T0 + ms, id: ++id });
const BASE = 80000;

/* Eight 1m bars with one clear swing high at BASE+20 in the third bar; ends near BASE+5. */
function swingTape(h) {
  const highs = [8, 12, 20, 12, 10, 8, 9, 8];
  highs.forEach((hi, i) => {
    const m = i * 60000;
    tr(h, BASE + 4, 2, "buy", m + 1000);
    tr(h, BASE + hi, 2, "buy", m + 20000);
    tr(h, BASE + 2, 2, "sell", m + 40000);
    tr(h, BASE + 5, 2, "buy", m + 50000);
  });
  return 8 * 60000;
}

test("a run above a swing high that falls back is a failed auction with trapped buyers, then confirms", () => {
  const h = hub(), t = swingTape(h);
  tr(h, BASE + 23, 200, "buy", t + 1000);
  tr(h, BASE + 24, 150, "buy", t + 2000);
  tr(h, BASE + 17, 40, "sell", t + 20000);
  const e = h.mod.auc.events.find((x) => x.kind === "sweep");
  assert.ok(e, "sweep detected");
  assert.equal(e.dir, "SHORT");
  assert.equal(e.tick, BASE + 20);
  assert.equal(e.trapped.side, "buyers");
  assert.equal(e.trapped.vol, 350);
  assert.equal(e.status, "developing");
  tr(h, e.confirmTick - 1, 10, "sell", t + 30000);
  assert.equal(e.status, "confirmed");
});

test("price that stays beyond the level is accepted, not a sweep", () => {
  const h = hub(), t = swingTape(h);
  for (let s = 0; s <= 220; s += 5) tr(h, BASE + 25, 5, "buy", t + 1000 + s * 1000);
  tr(h, BASE + 15, 5, "sell", t + 230000);
  assert.equal(h.mod.auc.events.filter((x) => x.kind === "sweep" && x.tick === BASE + 20).length, 0);
});

test("two-sided trade at a new high leaves an unfinished auction until price trades beyond it", () => {
  const h = hub(), t = swingTape(h);
  tr(h, BASE + 22, 5, "buy", t + 1000);
  tr(h, BASE + 22, 5, "sell", t + 2000);
  tr(h, BASE + 10, 5, "sell", t + 3000);
  FL.tick(h, T0 + t + 61000);
  tr(h, BASE + 10, 5, "sell", t + 62000);
  assert.ok(h.mod.auc.unfinished.some((u) => u.tick === BASE + 22 && u.side === "high"));
  tr(h, BASE + 23, 5, "buy", t + 63000);
  assert.ok(!h.mod.auc.unfinished.some((u) => u.tick === BASE + 22));
});

test("pressure reports who is in control and when that side is weakening", () => {
  const h = hub();
  for (let s = 0; s < 60; s++) tr(h, BASE + Math.floor(s / 10), 10, "buy", s * 1000);
  for (let s = 60; s < 120; s++) tr(h, BASE + 6, s % 3 === 0 ? 10 : 1, s % 3 === 0 ? "buy" : "sell", s * 1000);
  const p = FL.control.pressure(h);
  assert.equal(p.weakening, "buyers");
});

test("exit advice separates early warnings from confirmed exits", () => {
  const h = hub(), t = swingTape(h);
  assert.equal(FL.control.advise(h, null).level, "none");
  for (let s = 1; s <= 50; s++) tr(h, BASE + 4, 20, "sell", t + s * 1000);
  const early = FL.control.advise(h, { dir: "LONG" });
  assert.equal(early.level, "early", "sellers in control but the swing low still holds");
  for (let s = 51; s <= 59; s++) tr(h, BASE - 3, 20, "sell", t + s * 1000);
  const hard = FL.control.advise(h, { dir: "LONG" });
  assert.equal(hard.level, "confirmed");
  assert.match(hard.title, /EXIT/);
  assert.notEqual(FL.control.advise(h, { dir: "SHORT" }).level, "confirmed");
});

test("explanations answer what, meaning, bias, action and confirmation", () => {
  const h = hub(); swingTape(h);
  const x = FL.explain.absorption(h, { kind: "absorption", dir: "SHORT", tick: BASE + 10, conf: 80, vol: 300 });
  assert.match(x.what, /SELLERS ARE ABSORBING AGGRESSIVE BUYING/);
  assert.equal(x.bias, "BEARISH");
  assert.match(x.action, /SELL|WAIT/);
  assert.match(x.confirm, /break/i);
  assert.match(x.meaning, /Strong/);
  const broken = FL.explain.absorption(h, { kind: "absorption", dir: "SHORT", tick: BASE - 20, conf: 80, vol: 300 });
  assert.equal(broken.bias, "NEUTRAL");
  assert.match(broken.what, /BROKEN/);
  const d = FL.explain.divergence(h, { dir: "LONG", tf: "1m", type: "regular", strength: 60, tick2: BASE + 2 });
  assert.match(d.what, /SELLING PRESSURE IS WEAKENING/);
  const o = FL.explain.fromText("Aggressive buy sweep across 3 levels, 12 at 5.00");
  assert.equal(o.bias, "BULLISH");
  assert.equal(FL.explain.fromText("Anchored VWAP at the high"), null);
});

test("backtest metrics include costs, profit factor, long/short and refuse to quote a probability without evidence", () => {
  const mk = (dir, usd, i, mode) => ({ dir, symbol: "MNQ", session: "RTH", setupType: "abs", mode: mode || "live", outcome: { usd, ticks: usd * 2, r: usd / 10, win: usd > 0, durationMs: 1000, closedAt: i } });
  const list = [mk("LONG", 20, 1), mk("LONG", -10, 2), mk("SHORT", 10, 3)];
  const p = FL.sig.performance(list, { costUsd: 2 });
  assert.equal(p.all.total, 14);
  assert.equal(p.all.profitFactor, +((18 + 8) / 12).toFixed(2));
  assert.equal(p.byDir.length, 2);
  assert.equal(FL.sig.validated(list, "MNQ", "LONG", {}).ok, false);
  const many = [];
  for (let i = 0; i < 40; i++) many.push(mk("LONG", i % 2 ? 10 : -8, i));
  const v = FL.sig.validated(many, "MNQ", "LONG", { costUsd: 1 });
  assert.equal(v.ok, true); assert.equal(v.winPct, 50); assert.ok(v.lo < 50 && v.hi > 50);
  assert.equal(FL.sig.validated(many.map((s) => Object.assign({}, s, { mode: "sim" })), "MNQ", "LONG", {}).ok, false, "simulated trades never validate");
});

test("backtest applies the per-trade cost function the screen passes in", () => {
  const s = { dir: "LONG", symbol: "MES", session: "RTH", setupType: "abs", mode: "live", outcome: { usd: 1.25, r: 0.1, win: true, durationMs: 1, closedAt: 1 } };
  const p = FL.sig.performance([s], { costFor: () => 1.5 });
  assert.equal(p.all.wins, 0);
  assert.equal(p.all.total, -0.25);
});

test("old events stop being actionable", () => {
  const h = hub(); swingTape(h);
  const x = FL.explain.absorption(h, { kind: "absorption", dir: "LONG", tick: BASE + 1, conf: 80, updated: h.lastTs - 600000 });
  assert.equal(x.action, "WAIT"); assert.equal(x.bias, "NEUTRAL"); assert.match(x.what, /^EARLIER/);
  const q = FL.explain.auction(h, { dir: "LONG", status: "confirmed", tick: BASE, extreme: BASE - 3, confirmTick: BASE + 5, updated: h.lastTs - 600000 });
  assert.equal(q.action, "WAIT");
});

test("a sweep is still invalidated long after it was confirmed", () => {
  const h = hub(), t = swingTape(h);
  tr(h, BASE + 23, 200, "buy", t + 1000);
  tr(h, BASE + 17, 40, "sell", t + 20000);
  const e = h.mod.auc.events.find((x) => x.kind === "sweep");
  tr(h, BASE + 30, 5, "buy", t + 900000);
  assert.equal(e.status, "failed");
});

test("a CVD alert is read from its own divergence", () => {
  const h = hub(); swingTape(h);
  h.mod.cvd.events.unshift({ id: 1, dir: "SHORT", tf: "15s", type: "regular", ts: h.lastTs }, { id: 2, dir: "LONG", tf: "1m", type: "regular", ts: h.lastTs });
  assert.equal(FL.explain.forAlert(h, { module: "cvd", eventId: 2, ts: h.lastTs, text: "x" }).bias, "BULLISH");
});

test("a confirmed exit stays confirmed until the position changes", () => {
  const h = hub(); swingTape(h);
  const pos = { dir: "LONG", invalidTick: BASE + 100 };
  const first = FL.control.advise(h, pos);
  assert.equal(first.level, "confirmed");
  const latched = FL.control.latch(pos, first);
  assert.notEqual(latched, pos);
  assert.equal(FL.control.advise(h, Object.assign({}, latched, { invalidTick: null })).level, "confirmed");
});

test("a feed that is not live or has gone quiet is stale", () => {
  const now = T0 + 100000;
  assert.equal(FL.explain.stale({ lastTs: now - 1000 }, { source: "binance", state: "live", now }), false);
  assert.equal(FL.explain.stale({ lastTs: now - 1000 }, { source: "binance", state: "disconnected", now }), true);
  assert.equal(FL.explain.stale({ lastTs: now - 90000 }, { source: "binance", state: "live", now }), true);
  assert.equal(FL.explain.stale({ lastTs: 0 }, { source: "sim", state: "sim", now }), false);
  assert.equal(FL.explain.stale({ lastTs: 0 }, { source: "binance", state: "live", now, replay: true }), false);
});

test("an active setup is only CONFIRMED once price has broken the swing", () => {
  const h = hub(); swingTape(h);
  h.mod.sig.setups.unshift({ dir: "LONG", status: "active", price: 1, invalidation: 1, stopPoints: 1, stopTicks: 4, targets: [], rr: 1 });
  const d = FL.explain.decision(h);
  assert.equal(d.state, "DEVELOPING");
  assert.equal(d.action, "WAIT");
  assert.match(d.confirm, /Wait for price/);
});
