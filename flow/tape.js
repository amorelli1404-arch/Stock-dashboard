/* Module 4: institutional tape intelligence (Time & Sales analytics).
 * Runs on every trade: tape speed (trades and volume per second), a 5 s buy/sell pressure meter, large executions, runs of large
 * prints, aggressive bursts, sweeps through several price levels, and acceleration or slowing of one-sided flow.
 * A sweep is trades from one aggressor, within a few milliseconds of each other, that print at 3 or more different prices; the
 * exchange timestamp is what ties them to one order, so the quality of sweep detection follows the quality of the feed timestamps. */
(function (g) {
  "use strict";
  var FL = g.FL;
  var MAX_EVENTS = 250, SPAN_MS = 60000, COOL = { burst: 8000, accel: 10000, exhaust: 20000, consecutive: 8000 };

  function defaults(sym) { return { large: sym.big, burstMin: sym.big * 3, sweepLevels: 3, sweepMin: sym.big, sweepMs: 10, minSize: 0, rows: 60, alertLarge: false }; }

  function win() { return { h: 0, n: 0, v: 0, b: 0, s: 0 }; }
  function create() { return { w: [], w1: win(), w5: win(), w10: win(), w60: win(), events: [], seq: 0, cool: {}, bigRun: [], group: null, hiLo: [], lastTs: 0 }; }

  function addTo(c, t) { c.n++; c.v += t.size; if (t.side === "buy") c.b += t.size; else c.s += t.size; }
  function dropFrom(c, t) { c.n--; c.v -= t.size; if (t.side === "buy") c.b -= t.size; else c.s -= t.size; }
  function trim(st, c, ms, now) { while (c.h < st.w.length && st.w[c.h].ts < now - ms) dropFrom(c, st.w[c.h++]); }

  function advance(st, now) {
    trim(st, st.w1, 1000, now); trim(st, st.w5, 5000, now); trim(st, st.w10, 10000, now); trim(st, st.w60, SPAN_MS, now);
    var h = st.w60.h;
    if (h > 3000) { st.w = st.w.slice(h); [st.w1, st.w5, st.w10, st.w60].forEach(function (c) { c.h -= h; }); }
  }

  function push(hub, st, type, side, tick, text, extra, alertIt) {
    var ev = Object.assign({ id: ++st.seq, ts: hub.lastTs, type: type, side: side, tick: tick, price: tick * hub.tick, text: text }, extra || {});
    st.events.unshift(ev);
    if (st.events.length > MAX_EVENTS) st.events.pop();
    if (alertIt) FL.alert(hub, "tape", type, text, side, tick * hub.tick, { ref: "tape" });
    return ev;
  }

  function cooled(st, key, now, ms) { if (st.cool[key] && now - st.cool[key] < ms) return false; st.cool[key] = now; return true; }

  function endGroup(hub, st) {
    var gp = st.group, cfg = hub.cfg.tape;
    st.group = null;
    if (!gp || gp.ticks.size < cfg.sweepLevels || gp.vol < cfg.sweepMin) return;
    var arr = Array.from(gp.ticks), lo = Math.min.apply(null, arr), hi = Math.max.apply(null, arr);
    push(hub, st, "sweep", gp.side, gp.side === "buy" ? hi : lo, "Aggressive " + gp.side + " sweep: " + FL.sz(hub, gp.vol) + " contracts through " + gp.ticks.size + " levels, " + FL.fmtPx(hub, lo) + " to " + FL.fmtPx(hub, hi), { size: gp.vol, levels: gp.ticks.size }, true);
  }

  function groupTrade(hub, st, t) {
    var gp = st.group;
    if (gp && gp.side === t.side && t.ts - gp.ts <= hub.cfg.tape.sweepMs) { gp.ticks.add(t.tick); gp.vol += t.size; gp.ts = t.ts; return; }
    endGroup(hub, st);
    st.group = { side: t.side, ts: t.ts, ticks: new Set([t.tick]), vol: t.size };
  }

  function onTrade(hub, st, t) {
    var cfg = hub.cfg.tape;
    st.w.push(t);
    [st.w1, st.w5, st.w10, st.w60].forEach(function (c) { addTo(c, t); });
    advance(st, t.ts);
    st.lastTs = t.ts;
    groupTrade(hub, st, t);

    if (t.size >= cfg.large) {
      push(hub, st, "large", t.side, t.tick, "Large " + t.side + " " + t.size + " at " + FL.fmtPx(hub, t.tick), { size: t.size }, cfg.alertLarge);
      st.bigRun = st.bigRun.filter(function (x) { return t.ts - x.ts <= 5000 && x.side === t.side; });
      st.bigRun.push({ ts: t.ts, side: t.side, size: t.size });
      if (st.bigRun.length >= 3 && cooled(st, "consecutive" + t.side, t.ts, COOL.consecutive)) {
        var tot = st.bigRun.reduce(function (s, x) { return s + x.size; }, 0);
        push(hub, st, "consecutive", t.side, t.tick, st.bigRun.length + " consecutive large " + t.side + " prints within 5 s (" + FL.sz(hub, tot) + " contracts)", { size: tot }, true);
      }
    }

    var s5 = st.w5, prior = { v: st.w10.v - s5.v, b: st.w10.b - s5.b, s: st.w10.s - s5.s };
    var side5 = s5.v ? (s5.b - s5.s) / s5.v : 0, base = Math.max(1, (st.w60.v - s5.v) / ((SPAN_MS - 5000) / 5000));

    if (s5.v >= cfg.burstMin && s5.v >= 3 * base && Math.abs(side5) >= 0.4) {
      var bs = side5 > 0 ? "buy" : "sell";
      if (cooled(st, "burst" + bs, t.ts, COOL.burst)) push(hub, st, "burst", bs, t.tick, "Aggressive " + bs + "ing burst: " + FL.sz(hub, s5.v) + " contracts in 5 s, " + (s5.v / base).toFixed(1) + "x the recent 5 s average", { size: s5.v }, true);
    }
    if (prior.v > 0 && s5.v >= cfg.burstMin * 0.6 && s5.v >= 1.6 * prior.v && Math.abs(side5) >= 0.3) {
      var as = side5 > 0 ? "buy" : "sell";
      if (cooled(st, "accel" + as, t.ts, COOL.accel)) push(hub, st, "accel", as, t.tick, (as === "buy" ? "Buying" : "Selling") + " pressure accelerating: " + FL.sz(hub, s5.v) + " vs " + FL.sz(hub, prior.v) + " contracts in the previous 5 s", { size: s5.v }, false);
    }
    var pDir = prior.v ? (prior.b - prior.s) / prior.v : 0;
    if (prior.v >= cfg.burstMin && Math.abs(pDir) >= 0.4 && s5.v <= 0.5 * prior.v) {
      var ps = pDir > 0 ? "buy" : "sell", from = pDir > 0 ? firstTickIn(st, t.ts - 10000, t.ts - 5000) : firstTickIn(st, t.ts - 10000, t.ts - 5000);
      var moved = (t.tick - from) * (pDir > 0 ? 1 : -1);
      if (moved >= 3 && cooled(st, "exhaust" + ps, t.ts, COOL.exhaust)) push(hub, st, "exhaust", ps, t.tick, "Momentum slowing after a " + ps + " run: volume fell from " + FL.sz(hub, prior.v) + " to " + FL.sz(hub, s5.v) + " contracts per 5 s. Possible exhaustion.", { size: s5.v }, true);
    }
  }

  function firstTickIn(st, from, to) {
    for (var i = st.w10.h; i < st.w.length; i++) if (st.w[i].ts >= from && st.w[i].ts <= to) return st.w[i].tick;
    return st.w.length ? st.w[st.w.length - 1].tick : 0;
  }

  /* Live numbers for the speed bar and pressure meter at time `now` (data time; pass the replay clock when replaying). */
  function snapshot(hub, now) {
    var st = hub.mod.tape;
    advance(st, now);
    var s5 = st.w5, tot = s5.b + s5.s, p5 = tot ? (s5.b - s5.s) / tot : 0, v60 = st.w60;
    var speed = st.w1.n >= 12 ? "FAST" : st.w1.n >= 5 ? "ACTIVE" : st.w5.n >= 3 ? "NORMAL" : "SLOW";
    return { tps1: st.w1.n, tps5: s5.n / 5, vps5: s5.v / 5, vps1: st.w1.v, pressure: p5, buy5: s5.b, sell5: s5.s, buy60: v60.b, sell60: v60.s, pressure60: v60.v ? (v60.b - v60.s) / v60.v : 0, speed: speed };
  }

  function rows(hub, o) {
    var cfg = hub.cfg.tape, min = o && o.minSize != null ? o.minSize : cfg.minSize, cap = o && o.count != null ? o.count : cfg.rows, out = [], tr = hub.trades;
    for (var i = tr.length - 1; i >= 0 && out.length < cap; i--) if (tr[i].size >= min) out.push(tr[i]);
    return out;
  }

  FL.register({ name: "tape", defaults: defaults, create: create, onTrade: onTrade, onTick: function (hub, st, now) { advance(st, now); if (st.group && now - st.group.ts > 50) endGroup(hub, st); } });
  FL.tape = { snapshot: snapshot, rows: rows };
})(globalThis);
