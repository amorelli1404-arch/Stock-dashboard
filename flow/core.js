/* Flow Lab core: one shared market-data hub that every order-flow module reads from.
 * A hub owns four footprint engines (15s, 30s, 1m, 5m), the raw trade/book history, a recorder for replay, duplicate
 * rejection, aggressor classification and the module registry. Modules (absorption, liquidity, cvd, tape, profile, mtf,
 * signals) register themselves and are called for every trade and book update, strictly in arrival order, so anything they
 * compute only uses information that was available at that moment. Pure logic, no DOM: it runs in Node for tests.
 * Depends on FD.engine (futures/engine.js). */
(function (g) {
  "use strict";
  var FL = (g.FL = g.FL || {});
  var FD = g.FD;

  FL.TFS = [{ key: "15s", ms: 15000 }, { key: "30s", ms: 30000 }, { key: "1m", ms: 60000 }, { key: "5m", ms: 300000 }];
  FL.SYMBOLS = ["MES", "MNQ", "ES", "NQ"];
  FL.modules = [];
  var LIMITS = { trades: 20000, books: 1500, alerts: 150, rec: 400000, seen: 20000, recBookMs: 250, gapMs: 30000, lateMs: 5000 };
  FL.LIMITS = LIMITS;

  /* ---------- Eastern Time helpers (CME sessions run 18:00 ET to 17:00 ET, trade date flips at 18:00) ---------- */
  var etFmt = typeof Intl !== "undefined" ? new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", weekday: "short", hourCycle: "h23" }) : null;
  var etMemo = { min: NaN, p: null };

  function etParts(ms) {
    var minute = Math.floor(ms / 60000);
    if (etMemo.min !== minute) {
      var o = {};
      etFmt.formatToParts(new Date(minute * 60000)).forEach(function (x) { o[x.type] = x.value; });
      etMemo = { min: minute, p: { y: +o.year, mo: +o.month, d: +o.day, h: +o.hour % 24, mi: +o.minute, wd: o.weekday } };
    }
    return etMemo.p;
  }

  function pad(n) { return (n < 10 ? "0" : "") + n; }

  /* UTC milliseconds for a wall-clock time in New York, correct across daylight-saving changes. */
  function etMs(y, mo, d, h, mi) {
    var guess = Date.UTC(y, mo - 1, d, h, mi), p = etParts(guess), shown = Date.UTC(p.y, p.mo - 1, p.d, p.h, p.mi), out = guess - (shown - guess), q = etParts(out);
    var shown2 = Date.UTC(q.y, q.mo - 1, q.d, q.h, q.mi);
    return shown2 === guess ? out : out - (shown2 - guess);
  }

  /* Minutes since 18:00 ET, 0 to 1439. */
  function sessionMinute(ms) { var p = etParts(ms); return (p.h * 60 + p.mi - 1080 + 1440) % 1440; }

  /* CME trade date as YYYY-MM-DD: 18:00 ET Sunday already belongs to Monday. */
  function tradeDate(ms) {
    var p = etParts(ms), day = new Date(Date.UTC(p.y, p.mo - 1, p.d));
    if (p.h * 60 + p.mi >= 1080) day = new Date(day.getTime() + 86400000);
    return day.getUTCFullYear() + "-" + pad(day.getUTCMonth() + 1) + "-" + pad(day.getUTCDate());
  }

  /* UTC start (18:00 ET the evening before) of a trade date key. */
  function sessionStart(key) {
    var a = key.split("-").map(Number), prev = new Date(Date.UTC(a[0], a[1] - 1, a[2]) - 86400000);
    return etMs(prev.getUTCFullYear(), prev.getUTCMonth() + 1, prev.getUTCDate(), 18, 0);
  }

  function etClock(ms, secs) { var p = etParts(ms), s = new Date(ms).getUTCSeconds(); return pad(p.h) + ":" + pad(p.mi) + (secs ? ":" + pad(s) : ""); }
  FL.et = { parts: etParts, ms: etMs, sessionMinute: sessionMinute, tradeDate: tradeDate, sessionStart: sessionStart, clock: etClock };

  /* Session label used when breaking performance down: ETH overnight (18:00-09:30), RTH (09:30-16:00), close (16:00-17:00). */
  FL.sessionLabel = function (ms) { var m = sessionMinute(ms); return m < 930 ? "ETH" : m < 1320 ? "RTH" : "Post"; };

  /* ---------- Module registry ---------- */
  /* def: { name, defaults(sym), create(hub), onTrade(hub, st, t), onBook(hub, st, b) }. Registered once per script load. */
  FL.register = function (def) {
    FL.modules = FL.modules.filter(function (m) { return m.name !== def.name; });
    FL.modules.push(def);
  };

  FL.defaults = function (sym) {
    var cfg = {};
    FL.modules.forEach(function (m) { if (m.defaults) cfg[m.name] = m.defaults(sym); });
    return cfg;
  };

  /* ---------- Hub ---------- */
  FL.createHub = function (symbol, o) {
    var opts = o || {}, sym = FD.SYMBOLS[symbol];
    if (!sym) throw new Error("Unknown symbol " + symbol);
    var hub = {
      symbol: symbol, sym: sym, tick: sym.tick, mode: opts.mode || "sim", sourceLabel: opts.sourceLabel || "Simulated",
      engines: {}, trades: [], books: [], book: null, bid: null, ask: null, last: null, lastSide: null, lastTick: null, lastTs: 0, firstTs: 0, seq: 0,
      vol: 0, delta: 0, buyVol: 0, session: { key: null, start: 0, cvd: 0, vol: 0, delta: 0, partial: false, firstTs: 0 },
      stats: { trades: 0, books: 0, dups: 0, invalid: 0, late: 0, gaps: 0, inferred: 0, lastGap: null, bookTrades: 0 },
      caps: { aggressor: false, book: false, depth: "none", mbo: false },
      seenA: new Set(), seenB: new Set(), alerts: [], alertSeq: 0, errors: {}, rev: 0, cfgRev: 0,
      rec: { ev: [], truncated: false }, recording: opts.record !== false, mod: {}
    };
    FL.TFS.forEach(function (tf) { hub.engines[tf.key] = FD.engine.create(symbol, { barMs: tf.ms }); });
    hub.cfg = Object.assign(FL.defaults(sym), opts.cfg || {});
    FL.modules.forEach(function (m) { hub.mod[m.name] = m.create(hub); });
    return hub;
  };

  FL.setCfg = function (hub, name, patch) {
    hub.cfg = Object.assign({}, hub.cfg);
    hub.cfg[name] = Object.assign({}, hub.cfg[name], patch);
    hub.cfgRev++;
    return hub.cfg[name];
  };

  function guard(hub, mod, fn) {
    try { fn(); } catch (e) { hub.errors[mod.name] = { count: ((hub.errors[mod.name] && hub.errors[mod.name].count) || 0) + 1, message: String(e && e.message || e) }; }
  }

  function seenBefore(hub, id) {
    if (hub.seenA.has(id) || hub.seenB.has(id)) return true;
    hub.seenA.add(id);
    if (hub.seenA.size >= LIMITS.seen) { hub.seenB = hub.seenA; hub.seenA = new Set(); }
    return false;
  }

  /* Aggressor side. A venue-supplied side is trusted; otherwise the trade is classified against the quote, then the tick rule.
   * Inferred sides are counted so the UI can lower confidence instead of pretending they are exact. */
  function classify(hub, price, hint) {
    if (hint === "buy" || hint === "sell") return { side: hint, inferred: false };
    if (hub.ask != null && price >= hub.ask) return { side: "buy", inferred: true };
    if (hub.bid != null && price <= hub.bid) return { side: "sell", inferred: true };
    if (hub.last != null && price > hub.last) return { side: "buy", inferred: true };
    if (hub.last != null && price < hub.last) return { side: "sell", inferred: true };
    return { side: hub.lastSide || "buy", inferred: true };
  }

  /* raw: { ts, price, size, side?, id? }. Returns the normalized trade, or null when it was rejected. */
  FL.trade = function (hub, raw) {
    var price = Number(raw && raw.price), size = Number(raw && raw.size), ts = Number(raw && raw.ts);
    if (isFinite(ts) && ts > 0 && ts < 1e11) ts *= 1000;
    if (!(price > 0) || !(size > 0) || !isFinite(ts) || ts <= 0) { hub.stats.invalid++; return null; }
    if (raw.id != null && seenBefore(hub, String(raw.id))) { hub.stats.dups++; return null; }
    if (hub.lastTs && ts < hub.lastTs - LIMITS.lateMs) { hub.stats.late++; return null; }

    var c = classify(hub, price, raw.side), key = tradeDate(ts);
    if (hub.session.key !== key) {
      hub.session = { key: key, start: sessionStart(key), cvd: 0, vol: 0, delta: 0, partial: ts - sessionStart(key) > 300000, firstTs: ts };
    }
    if (hub.lastTs && ts - hub.lastTs > LIMITS.gapMs) { hub.stats.gaps++; hub.stats.lastGap = { at: ts, ms: ts - hub.lastTs }; }

    var tk = Math.round(price / hub.tick), t = { seq: ++hub.seq, ts: ts, price: price, tick: tk, size: size, side: c.side, inferred: c.inferred, id: raw.id != null ? String(raw.id) : null };
    var signed = c.side === "buy" ? size : -size;
    hub.stats.trades++; if (c.inferred) hub.stats.inferred++;
    hub.caps.aggressor = hub.stats.trades >= 20 && hub.stats.inferred / hub.stats.trades < 0.2;
    hub.vol += size; hub.delta += signed; if (c.side === "buy") hub.buyVol += size;
    hub.session.vol += size; hub.session.delta += signed; hub.session.cvd += signed;
    t.cvd = hub.session.cvd;
    if (!hub.firstTs) hub.firstTs = ts;
    hub.last = price; hub.lastTick = tk; hub.lastSide = c.side; hub.lastTs = Math.max(hub.lastTs, ts);

    hub.trades.push(t);
    if (hub.trades.length > LIMITS.trades) hub.trades.splice(0, LIMITS.trades / 4);
    FL.TFS.forEach(function (tf) { FD.engine.ingestTrade(hub.engines[tf.key], { ts: ts, price: price, size: size, side: c.side }); });
    if (hub.recording) record(hub, { k: "t", ts: ts, price: price, size: size, side: raw.side === "buy" || raw.side === "sell" ? raw.side : undefined, id: t.id || undefined });
    FL.modules.forEach(function (m) { if (m.onTrade) guard(hub, m, function () { m.onTrade(hub, hub.mod[m.name], t); }); });
    hub.rev++;
    return t;
  };

  /* raw: { bids: [[price, size], ...], asks: [...], ts? }. Keeps the top of book as tick levels. */
  FL.bookUpdate = function (hub, raw) {
    if (!raw || !Array.isArray(raw.bids) || !Array.isArray(raw.asks)) { hub.stats.invalid++; return null; }
    function conv(rows, desc) {
      var out = [];
      rows.forEach(function (r) { var p = Number(r && r[0]), s = Number(r && r[1]); if (p > 0 && s > 0) out.push({ tick: Math.round(p / hub.tick), price: p, size: s }); });
      out.sort(function (a, b) { return desc ? b.tick - a.tick : a.tick - b.tick; });
      return out.slice(0, 40);
    }
    var bids = conv(raw.bids, true), asks = conv(raw.asks, false);
    if (!bids.length && !asks.length) { hub.stats.invalid++; return null; }
    var ts = Number(raw.ts) > 0 ? Number(raw.ts) : hub.lastTs || Date.now();
    if (ts < 1e11) ts *= 1000;
    var b = { ts: ts, bids: bids, asks: asks };
    hub.book = b; hub.bid = bids.length ? bids[0].price : hub.bid; hub.ask = asks.length ? asks[0].price : hub.ask;
    hub.stats.books++;
    hub.caps.book = true; hub.caps.depth = "mbp";
    var lastB = hub.books[hub.books.length - 1];
    if (!lastB || ts - lastB.ts >= LIMITS.recBookMs) {
      hub.books.push(b);
      if (hub.books.length > LIMITS.books) hub.books.splice(0, LIMITS.books / 4);
      if (hub.recording) record(hub, { k: "b", ts: ts, bids: raw.bids, asks: raw.asks });
    }
    FL.modules.forEach(function (m) { if (m.onBook) guard(hub, m, function () { m.onBook(hub, hub.mod[m.name], b); }); });
    hub.rev++;
    return b;
  };

  function record(hub, ev) {
    hub.rec.ev.push(ev);
    if (hub.rec.ev.length > LIMITS.rec) { hub.rec.ev.splice(0, LIMITS.rec / 8); hub.rec.truncated = true; }
  }

  /* Closes any bar whose time has passed even without a new trade. */
  FL.tick = function (hub, nowTs) {
    FL.TFS.forEach(function (tf) { FD.engine.tick(hub.engines[tf.key], nowTs); });
    FL.modules.forEach(function (m) { if (m.onTick) guard(hub, m, function () { m.onTick(hub, hub.mod[m.name], nowTs); }); });
  };

  /* Shared alert list shown in the market overview. Modules add alerts with their own cooldowns. */
  FL.alert = function (hub, module, type, text, side, price, extra) {
    var a = Object.assign({ id: ++hub.alertSeq, ts: hub.lastTs, module: module, type: type, text: text, side: side || null, price: price == null ? null : price }, extra || {});
    hub.alerts.unshift(a);
    if (hub.alerts.length > LIMITS.alerts) hub.alerts.pop();
    return a;
  };

  FL.keyLevels = function (hub) { return FL.prof && hub.mod.prof ? FL.prof.levels(hub) : []; };

  /* Rolling helpers shared by modules. */
  FL.clamp = function (x, lo, hi) { return x < lo ? lo : x > hi ? hi : x; };
  /* Sizes: whole contracts for CME futures, a few decimals for coins, never float noise like 0.30000000000000004. */
  FL.sz = function (hub, v) { var d = (hub && hub.sym && hub.sym.sizeDec) || 0; return Number(v).toLocaleString("en-US", { maximumFractionDigits: d }); };
  FL.szs = function (hub, v) { return (v > 0 ? "+" : "") + FL.sz(hub, v); };
  FL.fmtPx = function (hub, tick) { return (tick * hub.tick).toFixed(2); };
  FL.dollars = function (hub, ticks) { return ticks * hub.sym.tickValue; };
})(globalThis);
