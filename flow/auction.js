/* Auction module: failed auctions (liquidity sweeps / stop runs), trapped traders and unfinished auctions.
 * Failed auction: price trades at least MIN_BEYOND ticks past a prior 1-minute swing or key level and comes back inside within
 * maxMs. Trapped traders: the aggressive volume that traded beyond the level in the direction of the break is now offside.
 * Unfinished auction: a new local high or low whose extreme price traded on BOTH sides, cleared once price trades beyond it.
 * Needs only trades with an aggressor side; reference levels come from closed 1-minute bars, so nothing looks ahead. */
(function (g) {
  "use strict";
  var FL = g.FL;
  var MIN_BEYOND = 2, PIVOT = 2, MAX_REFS = 8, MAX_EVENTS = 100, MAX_UNFINISHED = 12, EXTREME_BARS = 15, CONFIRM_TTL = 300000;

  function defaults(sym) { return { maxMs: 180000, trapMin: sym.big * 2 }; }
  function create() { return { refs: [], probes: [], events: [], unfinished: [], seq: 0, lastBarT: 0 }; }

  function closedBars(hub) { var b = hub.engines["1m"].bars; return b.length && !b[b.length - 1].closed ? b.slice(0, -1) : b; }

  function addRef(st, tick, side, name, last) {
    if (st.refs.some(function (r) { return r.tick === tick && r.side === side; })) return;
    st.refs.push({ tick: tick, side: side, name: name, armed: side === "high" ? last <= tick : last >= tick });
    var same = st.refs.filter(function (r) { return r.side === side; });
    if (same.length > MAX_REFS) st.refs.splice(st.refs.indexOf(same[0]), 1);
  }

  function isPivot(bars, i, high) {
    var v = high ? bars[i].h : bars[i].l;
    for (var k = 1; k <= PIVOT; k++) {
      var left = high ? bars[i - k].h : bars[i - k].l, right = high ? bars[i + k].h : bars[i + k].l;
      if (high ? !(v > left && v >= right) : !(v < left && v <= right)) return false;
    }
    return true;
  }

  function checkUnfinished(st, bars, i, ts) {
    var bar = bars[i], from = Math.max(0, i - EXTREME_BARS);
    if (i - from < 3) return;
    var prior = bars.slice(from, i), top = Math.max.apply(null, prior.map(function (b) { return b.h; })), bottom = Math.min.apply(null, prior.map(function (b) { return b.l; }));
    [["high", bar.h, bar.h > top], ["low", bar.l, bar.l < bottom]].forEach(function (x) {
      var cell = bar.levels.get(x[1]);
      if (!x[2] || !cell || !(cell.a > 0 && cell.b > 0)) return;
      st.unfinished.unshift({ side: x[0], tick: x[1], ts: ts, barT: bar.t });
      if (st.unfinished.length > MAX_UNFINISHED) st.unfinished.pop();
    });
  }

  function onBars(hub, st) {
    var bars = closedBars(hub);
    for (var i = Math.max(0, bars.length - 5); i < bars.length; i++) {
      if (bars[i].t <= st.lastBarT) continue;
      st.lastBarT = bars[i].t;
      checkUnfinished(st, bars, i, hub.lastTs);
      var p = i - PIVOT;
      if (p >= PIVOT) {
        if (isPivot(bars, p, true)) addRef(st, bars[p].h, "high", "swing high", hub.lastTick);
        if (isPivot(bars, p, false)) addRef(st, bars[p].l, "low", "swing low", hub.lastTick);
      }
      FL.keyLevels(hub).forEach(function (L) { if (hub.lastTick != null && L.tick !== hub.lastTick) addRef(st, L.tick, L.tick > hub.lastTick ? "high" : "low", L.name, hub.lastTick); });
    }
  }

  function localExtreme(hub, long) {
    var bars = closedBars(hub).slice(-3);
    if (!bars.length) return hub.lastTick;
    return long ? Math.max.apply(null, bars.map(function (b) { return b.h; })) : Math.min.apply(null, bars.map(function (b) { return b.l; }));
  }

  function failedAuction(hub, st, pr, t) {
    var high = pr.ref.side === "high", dir = high ? "SHORT" : "LONG", caught = high ? pr.buy : pr.sell;
    var ev = { id: ++st.seq, kind: "sweep", dir: dir, tick: pr.ref.tick, extreme: pr.extreme, name: pr.ref.name, ts: t.ts, updated: t.ts, status: "developing",
      trapped: caught >= hub.cfg.auc.trapMin ? { side: high ? "buyers" : "sellers", vol: caught } : null, confirmTick: localExtreme(hub, !high) };
    st.events.unshift(ev);
    if (st.events.length > MAX_EVENTS) st.events.pop();
    FL.alert(hub, "auc", "sweep", "Failed auction " + (high ? "above " : "below ") + pr.ref.name + " " + FL.fmtPx(hub, pr.ref.tick) + (ev.trapped ? ": " + FL.sz(hub, caught) + " " + ev.trapped.side + " trapped" : ""), high ? "sell" : "buy", pr.ref.tick * hub.tick, { ref: "auc", eventId: ev.id });
  }

  function follow(st, t) {
    st.events.forEach(function (e) {
      if (e.status === "failed") return;
      var step = e.dir === "LONG" ? 1 : -1;
      if ((e.extreme - t.tick) * step > 0) { e.status = "failed"; e.updated = t.ts; }
      else if (e.status === "developing" && t.ts - e.ts <= CONFIRM_TTL && (t.tick - e.confirmTick) * step > 0) { e.status = "confirmed"; e.updated = t.ts; }
    });
  }

  function onTrade(hub, st, t) {
    follow(st, t);
    st.unfinished = st.unfinished.filter(function (u) { return u.side === "high" ? t.tick <= u.tick : t.tick >= u.tick; });
    onBars(hub, st);
    var cfg = hub.cfg.auc;
    st.probes = st.probes.filter(function (pr) {
      var step = pr.ref.side === "high" ? 1 : -1;
      if (t.ts - pr.start > cfg.maxMs) return false; /* held beyond the level: accepted, not a failed auction */
      if ((t.tick - pr.ref.tick) * step < 0) { failedAuction(hub, st, pr, t); return false; }
      if ((t.tick - pr.ref.tick) * step > 0) { if (t.side === "buy") pr.buy += t.size; else pr.sell += t.size; }
      if ((t.tick - pr.extreme) * step > 0) pr.extreme = t.tick;
      return true;
    });
    st.refs = st.refs.filter(function (r) {
      var step = r.side === "high" ? 1 : -1, past = (t.tick - r.tick) * step;
      if (past <= 0) { r.armed = true; return true; }
      if (!r.armed || past < MIN_BEYOND) return true;
      st.probes.push({ ref: r, start: t.ts, extreme: t.tick, buy: t.side === "buy" ? t.size : 0, sell: t.side === "sell" ? t.size : 0 });
      return false;
    });
  }

  FL.register({ name: "auc", defaults: defaults, create: create, onTrade: onTrade });
})(globalThis);
