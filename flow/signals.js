/* Shared signal engine and backtest. Analytical only: it never places an order.
 * Every second of data time it asks each module what it currently sees, then scores LONG and SHORT with a plain weighted sum:
 *     score = sum over enabled evidence types of (weight x quality of the best evidence of that type, 0 to 1)
 * A setup needs: enough distinct evidence types (default 3), a score above the threshold, little opposing evidence, fresh
 * evidence (newest within 30 s) and sane risk. The score ranks setups; it is NOT a calibrated probability.
 * Each setup carries its own invalidation, stop distance, targets and risk/reward, and is then followed trade by trade
 * (stop, first target or time-out) using only data that arrives after it was generated, so results have no look-ahead. */
(function (g) {
  "use strict";
  var FL = g.FL;
  var TYPES = ["abs", "liq", "cvd", "tape", "prof", "mtf", "auc"], LABEL = { auc: "Failed auction / traps", abs: "Absorption", liq: "Liquidity", cvd: "CVD divergence", tape: "Tape", prof: "Profile level", mtf: "Multi-timeframe" };
  var MIN_VALIDATE = 30, MAX_SETUPS = 400, FRESH_MS = 30000, MIN_TRADES = 300, MAX_STOP_TICKS = 60, NEAR_TICKS = 10;
  FL.SIG_TYPES = TYPES; FL.SIG_LABEL = LABEL;

  function defaults(sym) {
    var wide = sym.tick === 0.25 && sym.base > 10000;
    return { enabled: { abs: true, liq: true, cvd: true, tape: true, prof: true, mtf: true, auc: true }, weights: { abs: 25, cvd: 20, liq: 15, tape: 15, prof: 15, mtf: 10, auc: 15 }, minEvidence: 3, minScore: 55, maxOpposing: 0.4,
      cooldownMs: 90000, ttlMs: 600000, minStopTicks: wide ? 16 : 8, stopBuffer: 2, slipTicks: 1, evalMs: 1000, minRR: 1 };
  }

  function create() { return { setups: [], seq: 0, lastEval: 0, cool: { LONG: 0, SHORT: 0 }, last: null }; }

  /* ---------- Evidence ---------- */
  function near(hub, tick, w) { return hub.lastTick != null && Math.abs(tick - hub.lastTick) <= (w || NEAR_TICKS); }

  function gather(hub) {
    var now = hub.lastTs, ev = [], cfg = hub.cfg.sig, en = cfg.enabled;
    function add(type, dir, q, text, tick, ts, tf) { if (en[type]) ev.push({ type: type, dir: dir, q: FL.clamp(q, 0, 1), text: text, tick: tick, ts: ts, tf: tf || null }); }

    hub.mod.abs.events.forEach(function (a) {
      if (now - a.updated <= 90000 && a.conf >= 50 && near(hub, a.tick)) add("abs", a.dir, a.conf / 100, (a.kind === "exhaustion" ? "Exhaustion" : "Absorption") + " at " + FL.fmtPx(hub, a.tick) + " (" + a.conf + ")", a.tick, a.updated);
    });
    if (hub.caps.book) {
      FL.liq.table(hub).forEach(function (r) {
        if (!near(hub, r.tick, 6)) return;
        var dir = r.side === "bid" ? "LONG" : "SHORT";
        if (r.candidate) add("liq", dir, 0.85, FL.liq.iceLabel(hub) + " " + r.side + " at " + FL.fmtPx(hub, r.tick), r.tick, now);
        else if (r.persistMs >= hub.cfg.liq.persistMs && r.size >= hub.cfg.liq.large) add("liq", dir, 0.6, "Persistent " + r.side + " " + r.size + " at " + FL.fmtPx(hub, r.tick), r.tick, now);
      });
      hub.mod.liq.alerts.forEach(function (a) {
        if (a.type === "pull" && now - a.ts <= 20000 && a.big && near(hub, a.tick, 8)) add("liq", a.side === "ask" ? "LONG" : "SHORT", 0.5, "Large " + a.side + " liquidity pulled at " + FL.fmtPx(hub, a.tick), a.tick, a.ts);
      });
    }
    hub.mod.cvd.events.forEach(function (e) { if (now - e.ts <= 180000 && near(hub, e.tick2, 12)) add("cvd", e.dir, e.strength / 100, e.tf + " " + e.type + " CVD divergence (" + e.strength + ")" + (e.absorbed ? " with absorption" : ""), e.tick2, e.ts, e.tf); });
    hub.mod.tape.events.forEach(function (e) {
      if (now - e.ts > 30000) return;
      var q = { sweep: 0.65, burst: 0.6, consecutive: 0.55, accel: 0.4, exhaust: 0.7, large: 0 }[e.type];
      if (!q) return;
      var dir = e.type === "exhaust" ? (e.side === "buy" ? "SHORT" : "LONG") : (e.side === "buy" ? "LONG" : "SHORT");
      add("tape", dir, q, e.text, e.tick, e.ts);
    });
    FL.prof.reactions(hub).forEach(function (r) {
      if (Math.abs(r.tick - hub.lastTick) > 4) return;
      if (/above/.test(r.state)) add("prof", "LONG", /accepted/.test(r.state) ? 0.65 : 0.75, r.name + " " + r.state, r.tick, now);
      else if (/below/.test(r.state)) add("prof", "SHORT", /accepted/.test(r.state) ? 0.65 : 0.75, r.name + " " + r.state, r.tick, now);
    });
    ((hub.mod.auc && hub.mod.auc.events) || []).forEach(function (a) {
      if (a.status === "failed" || now - a.updated > 120000 || !near(hub, a.tick, 12)) return;
      add("auc", a.dir, a.status === "confirmed" ? 0.85 : a.trapped ? 0.75 : 0.6, "Failed auction at " + FL.fmtPx(hub, a.tick) + (a.trapped ? ", " + a.trapped.side + " trapped" : ""), a.tick, a.updated);
    });
    var m = FL.mtf.summary(hub);
    if (m.dir) add("mtf", m.dir, Math.min(1, Math.abs(m.composite) / 70), "Timeframes " + m.status.toLowerCase() + " (composite " + m.composite + ")", hub.lastTick, now);
    return { list: ev, mtf: m };
  }

  function scoreDir(cfg, list, dir) {
    var best = {}, score = 0;
    list.forEach(function (e) { if (e.dir === dir && (!best[e.type] || e.q > best[e.type].q)) best[e.type] = e; });
    var types = Object.keys(best);
    types.forEach(function (t) { score += cfg.weights[t] * best[t].q; });
    return { score: Math.min(100, Math.round(score)), best: best, types: types };
  }

  /* ---------- Setup construction ---------- */
  function build(hub, dir, sc, mtf) {
    var cfg = hub.cfg.sig, long = dir === "LONG", step = long ? 1 : -1, last = hub.lastTick, entry = last + step * cfg.slipTicks;
    var refs = Object.keys(sc.best).map(function (t) { return sc.best[t].tick; }).filter(function (t) { return long ? t <= last + 1 : t >= last - 1; });
    var anchor = refs.length ? (long ? Math.min.apply(null, refs) : Math.max.apply(null, refs)) : last;
    var m1 = hub.engines["1m"].bars.slice(-10), avgRange = m1.length ? m1.reduce(function (s, b) { return s + (b.h - b.l); }, 0) / m1.length : 0;
    var minStop = Math.max(cfg.minStopTicks, Math.round(avgRange * 1.2));
    var invalid = anchor - step * cfg.stopBuffer, stop = (entry - invalid) * step;
    if (stop < minStop) { invalid = entry - step * minStop; stop = minStop; }
    if (stop > MAX_STOP_TICKS) return null;
    var levels = FL.keyLevels(hub).filter(function (L) { return (L.tick - entry) * step >= stop * cfg.minRR; }).sort(function (a, b) { return (a.tick - entry) * step - (b.tick - entry) * step; });
    var seen = {}, targets = [];
    levels.forEach(function (L) { if (!seen[L.tick] && targets.length < 3) { seen[L.tick] = 1; targets.push({ tick: L.tick, name: L.name, r: +(((L.tick - entry) * step) / stop).toFixed(2) }); } });
    if (!targets.length) [1.5, 2.5].forEach(function (r) { targets.push({ tick: entry + step * Math.round(stop * r), name: r + "R", r: r }); });
    var types = sc.types.slice().sort(function (a, b) { return TYPES.indexOf(a) - TYPES.indexOf(b); }), tfs = {};
    types.forEach(function (t) { if (sc.best[t].tf) tfs[sc.best[t].tf] = 1; });
    var confirm = mtf.aligned && mtf.dir === dir ? "Confirmed: all timeframes agree" : mtf.dir === dir ? "Partly confirmed: short term and 5m agree" : mtf.conflict ? "Conflict: short term and 5m disagree" : "Unconfirmed";
    return { id: 0, ts: hub.lastTs, dir: dir, symbol: hub.symbol, tick: entry, price: entry * hub.tick, detectTick: last, evidence: types.map(function (t) { var e = sc.best[t]; return { type: t, label: LABEL[t], text: e.text, q: +e.q.toFixed(2), tick: e.tick }; }),
      types: types, setupType: types.join("+"), timeframe: Object.keys(tfs).length ? Object.keys(tfs).join(", ") : "tick/1m", score: sc.score, confirmation: confirm, invalidTick: invalid, invalidation: invalid * hub.tick, stopTicks: stop,
      stopPoints: stop * hub.tick, targets: targets, rr: targets.length ? targets[0].r : 0, session: FL.sessionLabel(hub.lastTs), mode: hub.mode, status: "active", outcome: null };
  }

  function evaluate(hub, st, now) {
    var cfg = hub.cfg.sig;
    if (hub.stats.trades < MIN_TRADES || hub.lastTick == null) return;
    var g1 = gather(hub), list = g1.list;
    ["LONG", "SHORT"].forEach(function (dir) {
      var opp = dir === "LONG" ? "SHORT" : "LONG", me = scoreDir(cfg, list, dir), other = scoreDir(cfg, list, opp);
      st.last = st.last || {}; st.last[dir] = { score: me.score, types: me.types, opp: other.score };
      if (me.types.length < cfg.minEvidence || me.score < cfg.minScore || other.score > cfg.maxOpposing * me.score) return;
      if (now - st.cool[dir] < cfg.cooldownMs) return;
      var newest = Math.max.apply(null, me.types.map(function (t) { return me.best[t].ts; }));
      if (now - newest > FRESH_MS) return;
      if (st.setups.some(function (s) { return s.status === "active" && s.dir === dir && Math.abs(s.detectTick - hub.lastTick) <= 8; })) return;
      var s = build(hub, dir, me, g1.mtf);
      if (!s) return;
      s.id = ++st.seq; st.cool[dir] = now;
      st.setups.unshift(s);
      if (st.setups.length > MAX_SETUPS) st.setups.pop();
      FL.alert(hub, "sig", "setup", dir + " setup " + s.setupType + " score " + s.score + " at " + FL.fmtPx(hub, s.detectTick) + ", stop " + s.stopPoints.toFixed(2) + ", RR " + s.rr, dir === "LONG" ? "buy" : "sell", s.detectTick * hub.tick, { ref: "sig", setupId: s.id });
    });
  }

  /* ---------- Following setups ---------- */
  function close(hub, s, why, exitTick, ts) {
    var step = s.dir === "LONG" ? 1 : -1, ticks = (exitTick - s.tick) * step;
    s.status = "closed";
    s.outcome = { why: why, exitTick: exitTick, ticks: ticks, r: +(ticks / s.stopTicks).toFixed(2), usd: ticks * hub.sym.tickValue, durationMs: ts - s.ts, win: ticks > 0, closedAt: ts };
  }

  function follow(hub, st, t) {
    var cfg = hub.cfg.sig;
    st.setups.forEach(function (s) {
      if (s.status !== "active" || t.ts < s.ts) return;
      var step = s.dir === "LONG" ? 1 : -1, tk = t.tick, t1 = s.targets[0].tick;
      if ((tk - s.invalidTick) * step <= 0) close(hub, s, "stop", s.invalidTick, t.ts);
      else if ((tk - t1) * step >= 0) close(hub, s, "target", t1, t.ts);
      else if (t.ts - s.ts >= cfg.ttlMs) close(hub, s, "timeout", tk, t.ts);
    });
  }

  /* ---------- Performance ---------- */
  /* opts.costUsd = commission plus exit slippage per trade, per contract. Wins and drawdown are judged after costs. */
  function net(s, opts) { var o = opts || {}; return s.outcome.usd - (o.costFor ? o.costFor(s) : o.costUsd || 0); }

  function group(list, keyFn, opts) {
    var map = {};
    list.forEach(function (s) { var k = keyFn(s); (map[k] = map[k] || []).push(s); });
    return Object.keys(map).sort().map(function (k) { var m = metrics(map[k], opts); m.key = k; return m; });
  }

  function metrics(list, opts) {
    var done = list.filter(function (s) { return s.outcome; }).sort(function (a, b) { return a.outcome.closedAt - b.outcome.closedAt; });
    var wins = done.filter(function (s) { return net(s, opts) > 0; }), losses = done.filter(function (s) { return net(s, opts) <= 0; }), cum = 0, peak = 0, dd = 0;
    done.forEach(function (s) { cum += net(s, opts); if (cum > peak) peak = cum; if (peak - cum > dd) dd = peak - cum; });
    function avg(a, f) { return a.length ? a.reduce(function (s, x) { return s + f(x); }, 0) / a.length : 0; }
    function n(s) { return net(s, opts); }
    var gain = wins.reduce(function (t, s) { return t + n(s); }, 0), pain = -losses.reduce(function (t, s) { return t + n(s); }, 0);
    return { n: list.length, closed: done.length, open: list.length - done.length, wins: wins.length, winPct: done.length ? Math.round(1000 * wins.length / done.length) / 10 : 0, avgWin: avg(wins, n),
      avgLoss: avg(losses, n), expectancy: avg(done, n), profitFactor: pain > 0 ? +(gain / pain).toFixed(2) : null, avgR: avg(done, function (s) { return s.outcome.r; }), total: cum, maxDD: dd, avgMs: avg(done, function (s) { return s.outcome.durationMs; }) };
  }

  function performance(list, opts) {
    return { all: metrics(list, opts), bySymbol: group(list, function (s) { return s.symbol; }, opts), bySession: group(list, function (s) { return s.session; }, opts), bySetup: group(list, function (s) { return s.setupType; }, opts), byDir: group(list, function (s) { return s.dir; }, opts) };
  }

  /* A win rate is only quoted from live-market setups (the rules were fixed before they happened) once there are enough of them,
   * with a 95% Wilson range. Simulated and replayed data never count. */
  function validated(list, symbol, dir, opts) {
    var done = list.filter(function (s) { return s.outcome && s.mode === "live" && s.symbol === symbol && s.dir === dir; }), n = done.length;
    if (n < MIN_VALIDATE) return { ok: false, n: n, need: MIN_VALIDATE };
    var p = done.filter(function (s) { return net(s, opts) > 0; }).length / n, z = 1.96, d = 1 + z * z / n, mid = (p + z * z / (2 * n)) / d, half = z * Math.sqrt(p * (1 - p) / n + z * z / (4 * n * n)) / d;
    return { ok: true, n: n, winPct: Math.round(100 * p), lo: Math.round(100 * (mid - half)), hi: Math.round(100 * (mid + half)), expectancy: metrics(done, opts).expectancy };
  }

  /* The plan a developing idea would have, without recording it as a setup. */
  function preview(hub, dir) {
    var g1 = gather(hub), sc = scoreDir(hub.cfg.sig, g1.list, dir);
    return sc.types.length && hub.lastTick != null ? build(hub, dir, sc, g1.mtf) : null;
  }

  FL.register({
    name: "sig", defaults: defaults, create: create,
    onTrade: function (hub, st, t) {
      follow(hub, st, t);
      if (t.ts - st.lastEval >= hub.cfg.sig.evalMs) { st.lastEval = t.ts; evaluate(hub, st, t.ts); }
    }
  });
  FL.sig = { performance: performance, metrics: metrics, gather: gather, preview: preview, validated: validated };
})(globalThis);
