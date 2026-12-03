/* Module 6: multi-timeframe order-flow confirmation.
 * Reads the four footprint engines (15s, 30s, 1m, 5m) that every hub keeps from the same trades, and scores each timeframe from
 * the last few closed bars plus the open bar: net delta, buy share, CVD slope, price direction, imbalance stacks and absorption.
 * The summary says whether short-term flow agrees with the 5-minute structure, where they conflict, and where several
 * timeframes confirm the same absorption or divergence. Computed on demand from the hub, never stored. */
(function (g) {
  "use strict";
  var FL = g.FL, FD = g.FD;
  var RECENT = 4, EVIDENCE_MS = 150000, NEAR_TICKS = 6;

  function defaults() { return { weights: { "15s": 1, "30s": 1, "1m": 1.5, "5m": 2 }, alignAt: 60, stackAlert: true }; }
  function create() { return { memo: null, memoRev: -1, flips: {} }; }

  function sign(x, dead) { return x > dead ? 1 : x < -dead ? -1 : 0; }

  /* One timeframe. Returns { bias: -1|0|1, score: -100..100, ... } where positive is buying pressure. */
  function frame(hub, tf) {
    var m = hub.engines[tf], bars = m.bars, n = bars.length, now = hub.lastTs;
    if (!n) return { tf: tf, ok: false, bias: 0, score: 0, reason: "No bars yet" };
    var take = bars.slice(Math.max(0, n - RECENT)), vol = 0, delta = 0, buy = 0, i;
    take.forEach(function (b) { vol += b.vol; delta += b.delta; buy += b.buy; });
    var last = take[take.length - 1], first = take[0], priceMove = last.c - first.o, cvdMove = last.cvdC - (first.cvdC - first.delta);
    var share = vol ? buy / vol : 0.5, deltaFrac = vol ? delta / vol : 0;
    var d = 0.45 * FL.clamp(deltaFrac / 0.25, -1, 1) + 0.25 * FL.clamp((share - 0.5) / 0.15, -1, 1) + 0.3 * FL.clamp(priceMove / 6, -1, 1);
    var stacks = { buy: 0, sell: 0 }, absorb = null;
    m.alerts.forEach(function (a) {
      if (now - a.ts > EVIDENCE_MS) return;
      if (a.type === "stacked") stacks[a.side === "buy" ? "buy" : "sell"]++;
      if (a.type === "absorption" && a.side && !absorb) absorb = { side: a.side, price: a.price, ts: a.ts };
    });
    d += 0.1 * FL.clamp(stacks.buy - stacks.sell, -2, 2) / 2;
    var score = Math.round(100 * FL.clamp(d, -1, 1)), bias = sign(score, 15);
    return { tf: tf, ok: true, bias: bias, score: score, delta: delta, vol: vol, share: share, priceMove: priceMove, cvdMove: cvdMove, stacks: stacks, absorb: absorb, bars: n,
      open: { delta: last.delta, vol: last.vol, closed: last.closed } };
  }

  function evidence(hub) {
    var out = { absorption: [], divergence: [] }, now = hub.lastTs;
    FL.TFS.forEach(function (tf) {
      hub.engines[tf.key].alerts.forEach(function (a) {
        if (a.type === "absorption" && a.side && now - a.ts <= EVIDENCE_MS) out.absorption.push({ tf: tf.key, dir: a.side === "buy" ? "LONG" : "SHORT", tick: Math.round(a.price / hub.tick) });
      });
    });
    hub.mod.cvd.events.forEach(function (e) { if (now - e.ts <= EVIDENCE_MS * 2 && e.type === "regular") out.divergence.push({ tf: e.tf, dir: e.dir, tick: e.tick2, strength: e.strength }); });
    return out;
  }

  /* Dir that at least two timeframes confirm within a few ticks, with the timeframes listed. */
  function confirmed(list) {
    var res = [];
    ["LONG", "SHORT"].forEach(function (dir) {
      var of = list.filter(function (x) { return x.dir === dir; });
      of.forEach(function (a) {
        var tfs = {};
        of.forEach(function (b) { if (Math.abs(a.tick - b.tick) <= NEAR_TICKS) tfs[b.tf] = true; });
        var keys = Object.keys(tfs);
        if (keys.length >= 2 && !res.some(function (r) { return r.dir === dir && Math.abs(r.tick - a.tick) <= NEAR_TICKS; })) res.push({ dir: dir, tick: a.tick, tfs: keys });
      });
    });
    return res;
  }

  /* Whole-workspace summary. */
  function summary(hub) {
    var st = hub.mod.mtf;
    if (st.memoRev === hub.rev && st.memo) return st.memo;
    var cfg = hub.cfg.mtf, frames = {}, wsum = 0, acc = 0;
    FL.TFS.forEach(function (tf) { var f = frame(hub, tf.key); frames[tf.key] = f; if (f.ok) { var w = cfg.weights[tf.key] || 1; wsum += w; acc += w * f.score; } });
    var composite = wsum ? Math.round(acc / wsum) : 0, short = [frames["15s"], frames["30s"]].filter(function (f) { return f.ok; }), shortBias = short.length ? sign(short.reduce(function (s, f) { return s + f.score; }, 0) / short.length, 15) : 0;
    var big = frames["5m"], mid = frames["1m"], structure = big.ok ? big.bias : 0;
    var agree = shortBias !== 0 && structure !== 0 && shortBias === structure, conflict = shortBias !== 0 && structure !== 0 && shortBias !== structure;
    var biases = FL.TFS.map(function (t) { return frames[t.key].bias; }), up = biases.filter(function (b) { return b > 0; }).length, dn = biases.filter(function (b) { return b < 0; }).length;
    var status = up === 4 ? "ALIGNED LONG" : dn === 4 ? "ALIGNED SHORT" : conflict ? "CONFLICT" : agree ? (structure > 0 ? "LEANING LONG" : "LEANING SHORT") : "MIXED";
    var f15 = frames["15s"];
    if (f15.ok) { var was = st.flips["15s"]; if (was != null && was !== f15.bias && f15.bias !== 0) st.flips.at = hub.lastTs; st.flips["15s"] = f15.bias; }
    var ev = evidence(hub), out = {
      frames: frames, composite: composite, status: status, agree: agree, conflict: conflict, structure: structure, shortBias: shortBias, aligned: status.indexOf("ALIGNED") === 0,
      momentumChange: st.flips.at && hub.lastTs - st.flips.at < 60000 ? { at: st.flips.at, to: f15.bias } : null,
      absorptionConfirmed: confirmed(ev.absorption), divergenceConfirmed: confirmed(ev.divergence), note: mid.ok && big.ok ? null : "Higher timeframes need more closed bars",
      dir: composite >= cfg.alignAt * 0.5 && agree ? "LONG" : composite <= -cfg.alignAt * 0.5 && agree ? "SHORT" : null
    };
    st.memo = out; st.memoRev = hub.rev;
    return out;
  }

  FL.register({ name: "mtf", defaults: defaults, create: create });
  FL.mtf = { summary: summary, frame: frame };
})(globalThis);
