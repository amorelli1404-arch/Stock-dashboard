/* Who is in control, whether that side is weakening, and what it means for an open position.
 * Compares the last 60 s of aggressive volume with the 60 s before it. "Early warning" means the flow has turned or faded but
 * price still holds; "confirmed" means price has also broken the local swing (or the setup's invalidation) against you. */
(function (g) {
  "use strict";
  var FL = g.FL;
  var WINDOW_MS = 60000, CONTROL_SHARE = 0.15, FADE = 0.65, EVENT_MS = 90000;

  function pressure(hub) {
    var now = hub.lastTs, cur = { b: 0, s: 0 }, prev = { b: 0, s: 0 }, tr = hub.trades;
    for (var i = tr.length - 1; i >= 0; i--) {
      var t = tr[i], age = now - t.ts;
      if (age >= 2 * WINDOW_MS) break;
      var w = age < WINDOW_MS ? cur : prev;
      if (t.side === "buy") w.b += t.size; else w.s += t.size;
    }
    function share(w) { return w.b + w.s ? (w.b - w.s) / (w.b + w.s) : 0; }
    function side(x) { return x >= CONTROL_SHARE ? "buyers" : x <= -CONTROL_SHARE ? "sellers" : "balanced"; }
    var cs = share(cur), ps = share(prev), was = side(ps), weakening = null;
    if (was !== "balanced") {
      var sign = was === "buyers" ? 1 : -1, nowVol = was === "buyers" ? cur.b : cur.s, thenVol = was === "buyers" ? prev.b : prev.s;
      if (nowVol <= FADE * thenVol || cs * sign <= ps * sign * 0.5) weakening = was;
    }
    return { control: side(cs), share: cs, prevShare: ps, weakening: weakening, buy: cur.b, sell: cur.s };
  }

  /* Local swing: high and low of the last three closed 1-minute bars, in ticks. */
  function swing(hub) {
    var bars = hub.engines["1m"].bars;
    if (bars.length && !bars[bars.length - 1].closed) bars = bars.slice(0, -1);
    bars = bars.slice(-3);
    if (!bars.length) return null;
    return { hi: Math.max.apply(null, bars.map(function (b) { return b.h; })), lo: Math.min.apply(null, bars.map(function (b) { return b.l; })) };
  }

  function opposing(hub, dir) {
    var now = hub.lastTs, other = dir === "LONG" ? "SHORT" : "LONG", out = [];
    var abs = hub.mod.abs && hub.mod.abs.events.filter(function (e) { return e.dir === other && e.conf >= 60 && now - e.updated <= EVENT_MS; })[0];
    if (abs) out.push((abs.kind === "exhaustion" ? "Exhaustion" : "Absorption") + " against you at " + FL.fmtPx(hub, abs.tick));
    var cvd = hub.mod.cvd && hub.mod.cvd.events.filter(function (e) { return e.dir === other && now - e.ts <= 180000; })[0];
    if (cvd) out.push(cvd.tf + " CVD divergence against you");
    var auc = hub.mod.auc && hub.mod.auc.events.filter(function (e) { return e.dir === other && e.status !== "failed" && now - e.updated <= 180000; })[0];
    if (auc) out.push("Failed auction against you at " + FL.fmtPx(hub, auc.tick));
    return out;
  }

  /* position: null (flat) or { dir: "LONG" | "SHORT", invalidTick? }. */
  function advise(hub, position) {
    if (!position || hub.lastTick == null) return { level: "none", title: "No position entered", reasons: [] };
    if (position.latched) return position.latched;
    var long = position.dir === "LONG", mine = long ? "buyers" : "sellers", theirs = long ? "sellers" : "buyers", p = pressure(hub), sw = swing(hub), hard = [], soft = [];
    var broke = sw && (long ? hub.lastTick < sw.lo : hub.lastTick > sw.hi), name = theirs.charAt(0).toUpperCase() + theirs.slice(1);
    if (position.invalidTick != null && (long ? hub.lastTick <= position.invalidTick : hub.lastTick >= position.invalidTick)) hard.push("The setup's invalidation " + FL.fmtPx(hub, position.invalidTick) + " has traded");
    if (p.control === theirs && broke) hard.push(name + " are in control and price broke the local swing " + (long ? "low " + FL.fmtPx(hub, sw.lo) : "high " + FL.fmtPx(hub, sw.hi)));
    if (hard.length) return { level: "confirmed", title: "EXIT " + position.dir + ": " + (hard[0].indexOf("invalidation") >= 0 ? "original setup invalidated" : theirs + " have taken control"), reasons: hard.concat(opposing(hub, position.dir)) };
    if (p.control === theirs) soft.push(name + " are taking control but price still holds" + (sw ? " the swing " + (long ? "low " + FL.fmtPx(hub, sw.lo) : "high " + FL.fmtPx(hub, sw.hi)) : ""));
    if (p.weakening === mine) soft.push((long ? "Buyers" : "Sellers") + " are losing control: their aggression is fading");
    soft = soft.concat(opposing(hub, position.dir));
    if (soft.length) return { level: "early", title: "EARLY WARNING for your " + position.dir + " (not yet an exit)", reasons: soft };
    return { level: "none", title: "No warning: flow does not oppose your " + position.dir, reasons: [] };
  }

  /* Once an exit is confirmed it stays on screen until the position changes; a bounce does not withdraw it. */
  function latch(position, advice) {
    if (!position || position.latched || advice.level !== "confirmed") return position;
    return Object.assign({}, position, { latched: advice });
  }

  FL.control = { pressure: pressure, swing: swing, advise: advise, latch: latch };
})(globalThis);
