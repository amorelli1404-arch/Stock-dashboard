/* Module 2: liquidity tracking and iceberg detector.
 * Works from top-of-book snapshots (the relay sends 10 aggregated levels, "MBP"). It watches each price level: how big it is,
 * how long it has been there, how much traded against it, and whether it refilled after being hit.
 *
 * Honesty rule: MBP depth is aggregated per price, so individual orders cannot be seen. A level that keeps refilling after
 * trades hit it is therefore an ICEBERG CANDIDATE, never a confirmed iceberg, and a large level that vanishes without trading
 * is a "possible spoofing pattern", never a claim of intent. Only a feed that supplies individual orders (MBO) could confirm
 * either, and hub.caps.mbo stays false until one is connected. */
(function (g) {
  "use strict";
  var FL = g.FL;
  var COLS = 480, COL_MS = 500, MAX_ALERTS = 200, COOLDOWN = { iceberg: 120000, spoof: 60000, pull: 15000, increase: 20000 }, SPOOF_WINDOW = 5000, SPOOF_REPEAT_MS = 90000;

  function defaults(sym) { return { large: sym.rest, jump: sym.rest * 0.75, spoofMs: SPOOF_WINDOW, minReplenish: 4, icebergRatio: 3, persistMs: 10000 }; }

  function create() { return { lv: new Map(), cols: [], lastCol: 0, alerts: [], seq: 0, cool: new Map(), exec: new Map(), spoofs: new Map(), max: 1, consumed: 0 }; }

  function key(side, tick) { return side + tick; }

  function alert(hub, st, type, side, tick, text, extra) {
    var k = type + key(side, tick), now = hub.lastTs;
    if (st.cool.get(k) && now - st.cool.get(k) < COOLDOWN[type]) return null;
    st.cool.set(k, now);
    var a = Object.assign({ id: ++st.seq, ts: now, type: type, side: side, tick: tick, price: tick * hub.tick, text: text }, extra || {});
    st.alerts.unshift(a);
    if (st.alerts.length > MAX_ALERTS) st.alerts.pop();
    if (type === "iceberg" || type === "spoof" || type === "pull" && (extra && extra.big)) FL.alert(hub, "liq", type, text, side === "bid" ? "buy" : "sell", tick * hub.tick, { ref: "liq" });
    return a;
  }

  /* Volume executed against a resting level: buys lift offers, sells hit bids. Accumulated between book snapshots. */
  function onTrade(hub, st, t) {
    var k = key(t.side === "buy" ? "ask" : "bid", t.tick);
    st.exec.set(k, (st.exec.get(k) || 0) + t.size);
    var lv = st.lv.get(k);
    if (lv) lv.executed += t.size;
  }

  function track(hub, st, side, rows, now, seen) {
    var cfg = hub.cfg.liq;
    rows.forEach(function (r) {
      var k = key(side, r.tick), lv = st.lv.get(k), ex = st.exec.get(k) || 0;
      seen.add(k);
      if (!lv) {
        lv = { side: side, tick: r.tick, size: r.size, peak: r.size, since: now, large: r.size >= cfg.large, largeSince: r.size >= cfg.large ? now : 0, replenish: 0, refilled: 0, executed: ex, pulls: 0, lastChange: now, delta: 0, status: "new" };
        st.lv.set(k, lv);
        if (r.size >= cfg.large && now - (hub.firstTs || now) > 3000) alert(hub, st, "increase", side, r.tick, "Large " + side + " liquidity " + r.size + " appeared at " + FL.fmtPx(hub, r.tick), { size: r.size });
        return;
      }
      var prev = lv.size, d = r.size - prev, refill = ex > 0 ? r.size - (prev - ex) : 0;
      lv.delta = d;
      if (ex > 0 && r.size > 0 && refill >= Math.max(1, ex * 0.8)) {
        lv.replenish++; lv.refilled += refill; lv.status = "replenished";
        if (lv.replenish >= cfg.minReplenish && lv.executed >= cfg.icebergRatio * lv.peak && lv.executed >= hub.sym.big * 2) {
          alert(hub, st, "iceberg", side, r.tick, "Iceberg candidate at " + FL.fmtPx(hub, r.tick) + " (" + side + "): refilled " + lv.replenish + " times, " + lv.executed + " traded vs " + lv.peak + " shown", { size: r.size, replenish: lv.replenish, executed: lv.executed });
        }
      } else if (d < 0) {
        var gone = -d;
        if (ex >= gone * 0.6) { st.consumed += Math.min(gone, ex); lv.status = "consumed"; }
        else if (prev >= cfg.large && r.size <= prev * 0.4) {
          lv.pulls++; lv.status = "pulled";
          var big = prev >= cfg.large * 2;
          alert(hub, st, "pull", side, r.tick, "Liquidity pulled at " + FL.fmtPx(hub, r.tick) + ": " + side + " " + prev + " to " + r.size + " with " + ex + " traded", { size: prev, now: r.size, big: big });
          if (now - lv.since <= cfg.spoofMs && ex < prev * 0.1) spoofCheck(hub, st, lv, prev, now);
        }
      } else if (d >= cfg.jump) { lv.status = "added"; alert(hub, st, "increase", side, r.tick, "Sudden " + side + " liquidity increase at " + FL.fmtPx(hub, r.tick) + ": +" + d, { size: r.size, add: d }); }
      else if (d === 0 && lv.status !== "replenished") lv.status = "stable";
      if (d !== 0) lv.lastChange = now;
      lv.size = r.size;
      if (r.size > lv.peak) lv.peak = r.size;
      if (r.size >= cfg.large) { if (!lv.large) { lv.large = true; lv.largeSince = now; } } else lv.large = false;
    });
  }

  /* Large size that disappears quickly without trading, repeatedly on the same side: flagged as a pattern worth watching only. */
  function spoofCheck(hub, st, lv, size, now) {
    var arr = (st.spoofs.get(lv.side) || []).filter(function (x) { return now - x.ts < SPOOF_REPEAT_MS; });
    arr.push({ ts: now, tick: lv.tick, size: size });
    st.spoofs.set(lv.side, arr);
    if (arr.length >= 2) alert(hub, st, "spoof", lv.side, lv.tick, "Possible spoofing pattern on the " + lv.side + " side: " + arr.length + " large levels pulled within 5 s without trading in 90 s. Not confirmed; MBP data cannot show intent.", { count: arr.length });
  }

  function onBook(hub, st, b) {
    var now = b.ts, seen = new Set();
    track(hub, st, "bid", b.bids, now, seen);
    track(hub, st, "ask", b.asks, now, seen);
    /* A tracked level missing from the snapshot was pulled or consumed only if its price is still inside the visible depth; if the
     * price simply moved out of the 10 levels shown it is forgotten quietly. */
    var gone = [];
    st.lv.forEach(function (lv, k) {
      if (seen.has(k) || lv.size <= 0) { if (!seen.has(k) && now - lv.lastChange > 20000) st.lv.delete(k); return; }
      var rows = lv.side === "bid" ? b.bids : b.asks, inside = rows.length && (lv.side === "bid" ? lv.tick <= rows[0].tick && lv.tick >= rows[rows.length - 1].tick : lv.tick >= rows[0].tick && lv.tick <= rows[rows.length - 1].tick);
      if (inside) gone.push(lv); else st.lv.delete(k);
    });
    gone.forEach(function (lv) { track(hub, st, lv.side, [{ tick: lv.tick, size: 0 }], now, new Set()); });
    st.exec = new Map();
    if (now - st.lastCol >= COL_MS) {
      st.lastCol = now;
      var bids = new Map(), asks = new Map();
      b.bids.forEach(function (r) { bids.set(r.tick, r.size); if (r.size > st.max) st.max = r.size; });
      b.asks.forEach(function (r) { asks.set(r.tick, r.size); if (r.size > st.max) st.max = r.size; });
      st.cols.push({ ts: now, bids: bids, asks: asks, last: hub.lastTick });
      if (st.cols.length > COLS) st.cols.shift();
    }
  }

  /* Table rows for the liquidity panel, largest first. Persistence is how long the level has been large. */
  function table(hub) {
    var st = hub.mod.liq, now = hub.lastTs, out = [], cfg = hub.cfg.liq;
    st.lv.forEach(function (lv) {
      if (lv.size <= 0 || (lv.size < cfg.large * 0.5 && lv.replenish === 0)) return;
      var candidate = lv.replenish >= cfg.minReplenish && lv.executed >= cfg.icebergRatio * lv.peak && lv.executed >= hub.sym.big * 2;
      out.push({ side: lv.side, tick: lv.tick, price: lv.tick * hub.tick, size: lv.size, peak: lv.peak, delta: lv.delta, replenish: lv.replenish, executed: lv.executed, persistMs: lv.large ? now - lv.largeSince : 0,
        since: lv.since, status: lv.status, candidate: candidate, hidden: candidate && lv.replenish ? Math.round(lv.refilled / lv.replenish) : 0, pulls: lv.pulls });
    });
    out.sort(function (a, b) { return b.size - a.size; });
    return out.slice(0, 40);
  }

  FL.register({ name: "liq", defaults: defaults, create: create, onTrade: onTrade, onBook: onBook });
  FL.liq = { table: table, iceLabel: function (hub) { return hub.caps.mbo ? "Iceberg" : "Iceberg candidate"; } };
})(globalThis);
