/* Module 1: absorption and exhaustion detector.
 * Absorption = a lot of aggressive volume trades at one price while the price does not move through it, which means resting
 * orders on the other side are taking it. Exhaustion = aggressive volume fades while price stalls at the extreme.
 * Everything is computed from a rolling window of real trades (default 45 s), evaluated at most every 500 ms of data time.
 * Resting-liquidity evidence comes from the book when the feed has one; without it the signal is labelled and scored lower.
 *
 * Direction naming: "LONG" absorption = aggressive SELLING absorbed by resting bids (buy-side absorption, green).
 *                   "SHORT" absorption = aggressive BUYING absorbed by resting offers (sell-side absorption, red). */
(function (g) {
  "use strict";
  var FL = g.FL;
  var EVAL_MS = 500, COOLDOWN_MS = 60000, MAX_EVENTS = 300, MIN_INTENSITY = 40, MAX_BREAK_TICKS = 1;

  function defaults(sym) { return { minVol: sym.big * 3, sens: 3, windowMs: 45000, alertConf: 70, minRepeats: 4, minIntensity: MIN_INTENSITY }; }

  function create() { return { win: [], head: 0, lv: new Map(), vol: 0, events: [], byKey: new Map(), rows: [], lastEval: 0, seq: 0, exhaust: [] }; }

  function level(st, tick) { var c = st.lv.get(tick); if (!c) { c = { b: 0, s: 0, n: 0 }; st.lv.set(tick, c); } return c; }

  function add(st, t) {
    var c = level(st, t.tick);
    if (t.side === "buy") c.b += t.size; else c.s += t.size;
    c.n++; st.vol += t.size;
    st.win.push(t);
  }

  function evict(st, cutoff) {
    while (st.head < st.win.length && st.win[st.head].ts < cutoff) {
      var t = st.win[st.head++], c = st.lv.get(t.tick);
      if (c) { if (t.side === "buy") c.b -= t.size; else c.s -= t.size; c.n--; if (c.n <= 0) st.lv.delete(t.tick); }
      st.vol -= t.size;
    }
    if (st.head > 2000) { st.win = st.win.slice(st.head); st.head = 0; }
  }

  /* Dominance needed to call a price one-sided: 0.70 at sensitivity 1 down to 0.54 at sensitivity 5. */
  function dominance(sens) { return 0.74 - 0.04 * FL.clamp(sens, 1, 5); }

  /* Resting size at a price on the opposing side of the book, or null when there is no book. */
  function resting(hub, tick, side) {
    if (!hub.book) return null;
    var arr = side === "ask" ? hub.book.asks : hub.book.bids;
    for (var i = 0; i < arr.length; i++) if (arr[i].tick === tick) return arr[i].size;
    return 0;
  }

  /* Transparent score: 40% volume, 25% concentration at the price, 20% repeated executions, 15% how little price moved. */
  function scoreOf(vol, conc, n, stall, cfg) {
    var v = Math.min(1, vol / (cfg.minVol * 3)), c = Math.min(1, conc / 0.35), r = Math.min(1, n / (cfg.minRepeats * 3));
    return Math.round(100 * (0.4 * v + 0.25 * c + 0.2 * r + 0.15 * stall));
  }

  function confidence(hub, intensity, hasBook, restingOk) {
    var q = (hub.caps.aggressor ? 1 : 0.75) * (hasBook ? (restingOk ? 1 : 0.85) : 0.8);
    return Math.round(intensity * q);
  }

  function emit(hub, st, ev) {
    var key = ev.kind + "|" + ev.tick + "|" + ev.dir, prev = st.byKey.get(key);
    if (prev && ev.ts - prev.ts < COOLDOWN_MS) {
      if (ev.intensity > prev.intensity) { prev.intensity = ev.intensity; prev.conf = ev.conf; prev.buyVol = ev.buyVol; prev.sellVol = ev.sellVol; prev.delta = ev.delta; prev.vol = ev.vol; prev.n = ev.n; prev.updated = ev.ts; }
      return prev;
    }
    ev.id = ++st.seq;
    st.events.unshift(ev); st.byKey.set(key, ev);
    if (st.events.length > MAX_EVENTS) { var old = st.events.pop(); st.byKey.delete(old.kind + "|" + old.tick + "|" + old.dir); }
    if (ev.conf >= hub.cfg.abs.alertConf) {
      FL.alert(hub, "abs", ev.kind, (ev.kind === "exhaustion" ? "Exhaustion " : "Absorption ") + ev.dir + " at " + FL.fmtPx(hub, ev.tick) + " (conf " + ev.conf + ")", ev.dir === "LONG" ? "buy" : "sell", ev.tick * hub.tick, { ref: "abs", eventId: ev.id });
    }
    return ev;
  }

  function evaluate(hub, st, now) {
    var cfg = hub.cfg.abs, win = st.win, head = st.head, dom = dominance(cfg.sens), hasBook = !!hub.book;
    if (win.length - head < 5) { st.rows = []; return; }
    var hi = -Infinity, lo = Infinity, firstTick = win[head].tick, lastTick = win[win.length - 1].tick;
    for (var i = head; i < win.length; i++) { var tk = win[i].tick; if (tk > hi) hi = tk; if (tk < lo) lo = tk; }
    var rows = [];
    st.lv.forEach(function (c, tick) {
      var vol = c.b + c.s, delta = c.b - c.s, row = { tick: tick, b: c.b, s: c.s, delta: delta, vol: vol, n: c.n, intensity: 0, dir: null };
      rows.push(row);
      if (vol < cfg.minVol || c.n < cfg.minRepeats) return;
      var buyShare = c.b / vol, conc = vol / Math.max(1, st.vol);
      var dir = null, rest = null;
      /* Aggressive buying absorbed: heavy buy prints at this price, price has not broken through it. */
      if (buyShare >= dom && hi - tick <= MAX_BREAK_TICKS && lastTick <= tick + MAX_BREAK_TICKS) { dir = "SHORT"; rest = resting(hub, tick, "ask"); }
      else if (1 - buyShare >= dom && tick - lo <= MAX_BREAK_TICKS && lastTick >= tick - MAX_BREAK_TICKS) { dir = "LONG"; rest = resting(hub, tick, "bid"); }
      if (!dir) return;
      var stall = 1 - Math.min(1, Math.abs(lastTick - firstTick) / 6), intensity = scoreOf(vol, conc, c.n, stall, cfg);
      row.intensity = intensity; row.dir = dir;
      if (intensity < cfg.minIntensity) return;
      var restingOk = rest != null && rest > 0, conf = confidence(hub, intensity, hasBook, restingOk);
      var ev = { kind: "absorption", ts: now, updated: now, tick: tick, price: tick * hub.tick, dir: dir, buyVol: c.b, sellVol: c.s, delta: delta, vol: vol, n: c.n, intensity: intensity, conf: conf, restingSize: rest,
        evidence: [FL.sz(hub, vol) + " contracts at one price (min " + FL.sz(hub, cfg.minVol) + ")", c.n + " executions", Math.round(Math.max(buyShare, 1 - buyShare) * 100) + "% " + (dir === "SHORT" ? "buying" : "selling"), "price held within " + Math.abs(lastTick - firstTick) + " ticks"].concat(rest ? ["resting " + rest + " on the book"] : hasBook ? ["no resting size shown at the price"] : ["no book data: resting size unknown"]) };
      emit(hub, st, ev);
    });
    rows.sort(function (a, b) { return b.tick - a.tick; });
    st.rows = rows;
    exhaustion(hub, st, now, hi, lo, lastTick);
  }

  /* Exhaustion: aggressive volume in the last third of the window has fallen well below the first third while price is pinned at the high or low. */
  function exhaustion(hub, st, now, hi, lo, lastTick) {
    var cfg = hub.cfg.abs, span = cfg.windowMs, t0 = now - span, seg = span / 3, buy = [0, 0, 0], sell = [0, 0, 0], win = st.win;
    for (var i = st.head; i < win.length; i++) {
      var t = win[i], k = Math.min(2, Math.floor((t.ts - t0) / seg));
      if (k < 0) continue;
      if (t.side === "buy") buy[k] += t.size; else sell[k] += t.size;
    }
    var out = [];
    if (buy[0] >= cfg.minVol && buy[2] <= 0.55 * buy[0] && buy[0] + buy[1] + buy[2] > sell[0] + sell[1] + sell[2] && hi - lastTick <= MAX_BREAK_TICKS) out.push({ dir: "SHORT", tick: hi, from: buy[0], to: buy[2], word: "buying" });
    if (sell[0] >= cfg.minVol && sell[2] <= 0.55 * sell[0] && sell[0] + sell[1] + sell[2] > buy[0] + buy[1] + buy[2] && lastTick - lo <= MAX_BREAK_TICKS) out.push({ dir: "LONG", tick: lo, from: sell[0], to: sell[2], word: "selling" });
    var keyAbove = null, keyBelow = null;
    FL.keyLevels(hub).forEach(function (L) {
      if (L.tick >= lastTick && L.tick - lastTick <= 4 && (keyAbove == null || L.tick < keyAbove.tick)) keyAbove = L;
      if (L.tick <= lastTick && lastTick - L.tick <= 4 && (keyBelow == null || L.tick > keyBelow.tick)) keyBelow = L;
    });
    st.exhaust = out;
    out.forEach(function (x) {
      var drop = 1 - x.to / x.from, near = x.dir === "SHORT" ? keyAbove : keyBelow, intensity = Math.round(100 * (0.6 * Math.min(1, drop / 0.8) + 0.4 * Math.min(1, x.from / (cfg.minVol * 3))));
      emit(hub, st, { kind: "exhaustion", ts: now, updated: now, tick: x.tick, price: x.tick * hub.tick, dir: x.dir, buyVol: buy[0] + buy[1] + buy[2], sellVol: sell[0] + sell[1] + sell[2], delta: buy[0] + buy[1] + buy[2] - sell[0] - sell[1] - sell[2],
        vol: x.from + x.to, n: 0, intensity: intensity, conf: Math.round(intensity * (hub.caps.aggressor ? 1 : 0.75) * (near ? 1 : 0.9)), restingSize: null,
        evidence: [x.word + " volume fell " + Math.round(drop * 100) + "% (" + x.from + " to " + x.to + ") over the window", "price pinned at the " + (x.dir === "SHORT" ? "high" : "low")].concat(near ? ["near " + near.name + " " + FL.fmtPx(hub, near.tick)] : []) });
    });
  }

  /* A reversal watch exists when absorption and exhaustion agree on direction at nearby prices within 60 s. */
  function reversals(hub) {
    var st = hub.mod.abs, now = hub.lastTs, out = [];
    st.events.forEach(function (a) {
      if (a.kind !== "absorption" || now - a.updated > COOLDOWN_MS) return;
      st.events.forEach(function (b) { if (b.kind === "exhaustion" && b.dir === a.dir && now - b.updated <= COOLDOWN_MS && Math.abs(b.tick - a.tick) <= 4) out.push({ dir: a.dir, tick: a.tick, conf: Math.round((a.conf + b.conf) / 2), ts: Math.max(a.updated, b.updated) }); });
    });
    return out;
  }

  FL.register({
    name: "abs", defaults: defaults, create: create,
    onTrade: function (hub, st, t) {
      add(st, t);
      evict(st, t.ts - hub.cfg.abs.windowMs);
      if (t.ts - st.lastEval >= EVAL_MS) { st.lastEval = t.ts; evaluate(hub, st, t.ts); }
    }
  });
  FL.abs = { reversals: reversals, dominance: dominance };
})(globalThis);
