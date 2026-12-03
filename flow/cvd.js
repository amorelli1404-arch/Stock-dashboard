/* Module 3: cumulative volume delta divergence across 15s, 30s, 1m, 5m and the session.
 * A swing high or low is only used once `pivot` bars have closed after it, so a divergence is never drawn from a bar that could
 * still change, and the signal time is the time of confirmation (no look-ahead). With too few closed bars the detector reports
 * what it is missing and emits nothing.
 *   regular bearish: price higher high, CVD lower high      regular bullish: price lower low, CVD higher low
 *   hidden bearish:  price lower high,  CVD higher high     hidden bullish:  price higher low, CVD lower low */
(function (g) {
  "use strict";
  var FL = g.FL;
  var MAX_EVENTS = 200, MIN_GAP = 3, MAX_SPAN = 60, RECENT_BARS = 40, SESSION_MAX = 1500, COMBO_MS = 90000, COMBO_TICKS = 4, LEVEL_TICKS = 3;

  FL.CVD_TFS = ["15s", "30s", "1m", "5m", "session"];

  function defaults() { return { minBars: 12, pivot: 2, alertStrength: 55, hidden: true, tfs: { "15s": true, "30s": true, "1m": true, "5m": true, session: true } }; }

  function create() { return { events: [], keys: new Set(), seen: {}, status: {}, sess: [], sessKey: null, seq: 0 }; }

  function tfMs(tf) { return tf === "session" ? 60000 : FL.TFS.filter(function (x) { return x.key === tf; })[0].ms; }

  /* Pure detector. series: closed bars [{ t, h, l, cvd }] in time order, prices in ticks. Returns { status, events }. */
  function detect(series, cfg, barMs) {
    var n = series.length, k = cfg.pivot;
    if (n < cfg.minBars) return { status: { ok: false, have: n, need: cfg.minBars, reason: "Needs " + cfg.minBars + " closed bars, has " + n }, events: [] };
    var absD = 0, rng = 0, i;
    for (i = 1; i < n; i++) { absD += Math.abs(series[i].cvd - series[i - 1].cvd); rng += series[i].h - series[i].l; }
    var A = Math.max(1, absD / (n - 1)), R = Math.max(1, rng / (n - 1)), highs = [], lows = [];
    for (i = k; i < n - k; i++) {
      var isH = true, isL = true;
      for (var j = 1; j <= k; j++) {
        if (!(series[i].h > series[i - j].h) || !(series[i].h >= series[i + j].h)) isH = false;
        if (!(series[i].l < series[i - j].l) || !(series[i].l <= series[i + j].l)) isL = false;
      }
      if (isH) highs.push(i);
      if (isL) lows.push(i);
    }
    var events = [];
    function pair(a, b, kind) {
      var A1 = series[a], B1 = series[b], gap = b - a;
      if (gap < MIN_GAP || gap > MAX_SPAN || b < n - k - RECENT_BARS) return;
      var dC = B1.cvd - A1.cvd, dP = kind === "high" ? B1.h - A1.h : B1.l - A1.l, type = null, dir = null;
      if (Math.abs(dC) < A) return;
      if (kind === "high") {
        if (dP >= 1 && dC < 0) { type = "regular"; dir = "SHORT"; } else if (cfg.hidden && dP <= -1 && dC > 0) { type = "hidden"; dir = "SHORT"; }
      } else if (dP <= -1 && dC > 0) { type = "regular"; dir = "LONG"; } else if (cfg.hidden && dP >= 1 && dC < 0) { type = "hidden"; dir = "LONG"; }
      if (!type) return;
      var cs = Math.min(1, Math.abs(dC) / (4 * A)), ps = Math.min(1, Math.abs(dP) / (3 * R)), ds = Math.min(1, gap / 10);
      events.push({ type: type, dir: dir, kind: kind, p1: a, p2: b, t1: A1.t, t2: B1.t, confirmedAt: series[b + k].t + barMs, tick1: kind === "high" ? A1.h : A1.l, tick2: kind === "high" ? B1.h : B1.l, cvd1: A1.cvd, cvd2: B1.cvd,
        bars: gap, durationMs: gap * barMs, strength: Math.round(100 * (0.5 * cs + 0.3 * ps + 0.2 * ds)) });
    }
    for (i = 1; i < highs.length; i++) pair(highs[i - 1], highs[i], "high");
    for (i = 1; i < lows.length; i++) pair(lows[i - 1], lows[i], "low");
    return { status: { ok: true, have: n, need: cfg.minBars, pivots: highs.length + lows.length }, events: events };
  }

  /* Closed bars for a timeframe. The session series uses 1-minute bars with CVD counted from the session start. */
  function closedSeries(hub, st, tf) {
    if (tf === "session") return st.sess.slice(0, Math.max(0, st.sess.length - 1));
    var bars = hub.engines[tf].bars, n = bars.length;
    if (n && !bars[n - 1].closed) n--;
    var out = [];
    for (var i = 0; i < n; i++) { var b = bars[i]; out.push({ t: b.t, h: b.h, l: b.l, c: b.c, cvd: b.cvdC, delta: b.delta }); }
    return out;
  }

  /* Cheap change marker so the detector only reruns when a bar has actually closed. */
  function closedSig(hub, st, tf) {
    var bars = tf === "session" ? st.sess : hub.engines[tf].bars, n = bars.length;
    if (n && !(tf === "session" ? false : bars[n - 1].closed)) n--;
    return n + ":" + (n ? bars[n - 1].t : 0);
  }

  function onTrade(hub, st, t) {
    var minute = Math.floor(t.ts / 60000) * 60000;
    if (st.sessKey !== hub.session.key) { st.sess = []; st.sessKey = hub.session.key; }
    var last = st.sess[st.sess.length - 1];
    if (!last || last.t < minute) {
      st.sess.push({ t: minute, h: t.tick, l: t.tick, c: t.tick, cvd: t.cvd, delta: 0 });
      if (st.sess.length > SESSION_MAX) st.sess.shift();
      last = st.sess[st.sess.length - 1];
    }
    if (t.tick > last.h) last.h = t.tick;
    if (t.tick < last.l) last.l = t.tick;
    last.c = t.tick; last.cvd = t.cvd; last.delta += t.side === "buy" ? t.size : -t.size;
    scan(hub, st);
  }

  function scan(hub, st) {
    var cfg = hub.cfg.cvd;
    FL.CVD_TFS.forEach(function (tf) {
      if (!cfg.tfs[tf]) { st.status[tf] = { ok: false, reason: "Off" }; return; }
      var sig = closedSig(hub, st, tf) + ":" + cfg.pivot + ":" + cfg.minBars + ":" + cfg.hidden;
      if (st.seen[tf] === sig) return;
      st.seen[tf] = sig;
      var res = detect(closedSeries(hub, st, tf), cfg, tfMs(tf));
      st.status[tf] = res.status;
      res.events.forEach(function (ev) {
        var key = tf + "|" + ev.kind + "|" + ev.type + "|" + ev.t2;
        if (st.keys.has(key)) return;
        st.keys.add(key);
        decorate(hub, ev, tf);
        ev.id = ++st.seq; ev.tf = tf; ev.ts = ev.confirmedAt;
        st.events.unshift(ev);
        if (st.events.length > MAX_EVENTS) { var old = st.events.pop(); st.keys.delete(old.tf + "|" + old.kind + "|" + old.type + "|" + old.t2); }
        if (ev.strength >= cfg.alertStrength) FL.alert(hub, "cvd", "divergence", tf + " " + ev.type + " " + (ev.dir === "LONG" ? "bullish" : "bearish") + " CVD divergence (strength " + ev.strength + ")", ev.dir === "LONG" ? "buy" : "sell", ev.tick2 * hub.tick, { ref: "cvd", eventId: ev.id });
      });
    });
  }

  /* Adds the two confluence checks: an absorption of the same direction at the pivot, and a key profile level next to it. */
  function decorate(hub, ev) {
    var abs = hub.mod.abs, combo = null;
    (abs ? abs.events : []).forEach(function (a) {
      if (!combo && a.dir === ev.dir && Math.abs(a.ts - ev.t2) <= COMBO_MS && Math.abs(a.tick - ev.tick2) <= COMBO_TICKS) combo = a;
    });
    ev.absorbed = !!combo;
    var near = null;
    FL.keyLevels(hub).forEach(function (L) { if (Math.abs(L.tick - ev.tick2) <= LEVEL_TICKS && (!near || Math.abs(L.tick - ev.tick2) < Math.abs(near.tick - ev.tick2))) near = L; });
    ev.nearLevel = near ? near.name : null;
    if (ev.absorbed) ev.strength = Math.min(100, ev.strength + 10);
    if (ev.nearLevel) ev.strength = Math.min(100, ev.strength + 5);
  }

  FL.register({ name: "cvd", defaults: defaults, create: create, onTrade: onTrade, onTick: function (hub, st) { scan(hub, st); } });

  /* Series for charts: closed bars plus the open bar, with price and CVD. */
  function seriesFor(hub, tf) {
    var st = hub.mod.cvd;
    if (tf === "session") return st.sess.slice();
    return hub.engines[tf].bars.map(function (b) { return { t: b.t, h: b.h, l: b.l, c: b.c, o: b.o, cvd: b.cvdC, delta: b.delta, closed: b.closed }; });
  }

  FL.cvd = { detect: detect, seriesFor: seriesFor, tfMs: tfMs };
})(globalThis);
