/* Replay: runs recorded or imported market data through a fresh hub, so every module recomputes exactly as it would have live.
 * Because modules only ever see events in order, replay has the same no-look-ahead guarantee as live trading. Seeking backwards
 * rebuilds a hub from the start of the recording up to the chosen time.
 * Sources: the session this page recorded, a file saved with "Export", or a relay file written with `--record`
 * (newline-delimited JSON of the messages the relay sent). */
(function (g) {
  "use strict";
  var FL = g.FL, FD = g.FD;
  var MAX_EVENTS = 400000, FRAME_BUDGET_MS = 10, CHUNK = 40000;
  FL.SPEEDS = [1, 2, 5, 10, 30, 60, "max"];

  /* ---------- Parsing ---------- */
  function fromWire(e, rx, lastTs) {
    if (!e || typeof e !== "object") return null;
    if (e.k === "t" || e.type === "trade") { var ts = Number(e.ts), price = Number(e.price), size = Number(e.size); return price > 0 && size > 0 && ts > 0 ? { k: "t", ts: ts < 1e11 ? ts * 1000 : ts, price: price, size: size, side: e.side === "buy" || e.side === "sell" ? e.side : undefined, id: e.id != null ? String(e.id) : undefined } : null; }
    if (e.k === "b" || e.type === "book") { var bts = Number(e.ts) || rx || lastTs; return Array.isArray(e.bids) && Array.isArray(e.asks) && bts > 0 ? { k: "b", ts: bts, bids: e.bids, asks: e.asks } : null; }
    return null;
  }

  /* text: a Flow Lab export (one JSON document) or newline-delimited relay frames. Returns { events, skipped, symbol, truncated }. */
  FL.parseRecording = function (text) {
    var events = [], skipped = 0, symbol = null, lastTs = 0, truncated = false;
    function take(e, rx) { var x = fromWire(e, rx, lastTs); if (!x) { skipped++; return; } if (events.length >= MAX_EVENTS) { truncated = true; return; } events.push(x); if (x.k === "t") lastTs = x.ts; }
    var s = String(text || "").trim();
    if (s.charAt(0) === "{" && /"format"\s*:\s*"flowlab-recording"/.test(s.slice(0, 200))) {
      try { var doc = JSON.parse(s); symbol = FD.SYMBOLS[doc.symbol] ? doc.symbol : null; (doc.events || []).forEach(function (e) { take(e); }); } catch (err) { skipped++; }
    } else {
      s.split(/\r?\n/).forEach(function (line) {
        if (!line.trim()) return;
        var o;
        try { o = JSON.parse(line); } catch (err) { skipped++; return; }
        if (o && !Array.isArray(o) && Array.isArray(o.events)) { if (!symbol && FD.SYMBOLS[o.symbol]) symbol = o.symbol; o.events.forEach(function (e) { take(e, o.rx); }); }
        else if (Array.isArray(o)) o.forEach(function (e) { take(e); });
        else take(o);
      });
    }
    var sorted = events.map(function (e, i) { return { e: e, i: i }; }).sort(function (a, b) { return a.e.ts - b.e.ts || a.i - b.i; }).map(function (x) { return x.e; });
    return { events: sorted, skipped: skipped, symbol: symbol, truncated: truncated };
  };

  FL.exportRecording = function (hub) { return JSON.stringify({ format: "flowlab-recording", v: 1, symbol: hub.symbol, source: hub.mode, truncated: hub.rec.truncated, events: hub.rec.ev }); };

  /* A reproducible simulated session as events, for replay and tests. startTs aligns the first bar. */
  FL.simSession = function (symbol, minutes, o) {
    var opts = o || {}, sym = FD.SYMBOLS[symbol], ev = [], sim = new FD.Sim(sym, { symbol: symbol, seed: opts.seed || 20261122, icebergs: opts.icebergs !== false, startTs: opts.startTs || Date.now() - minutes * 60000, out: {
      trade: function (t) { ev.push({ k: "t", ts: t.ts, price: t.price, size: t.size, side: t.side }); }, book: function (b) { ev.push({ k: "b", ts: sim.t, bids: b.bids, asks: b.asks }); } } });
    sim.advance(minutes * 60000);
    return ev;
  };

  /* ---------- Player ---------- */
  function ingest(hub, e) { if (e.k === "t") FL.trade(hub, e); else FL.bookUpdate(hub, e); }

  /* opts: { cfg, mode, sourceLabel, prepare(hub) } where prepare adds history such as previous-session days to each fresh hub. */
  FL.createReplayer = function (symbol, events, opts) {
    var o = opts || {}, rp = { symbol: symbol, events: events, i: 0, playing: false, speed: 1, clock: 0, hub: null, ended: false, onRebuild: null };
    rp.start = events.length ? events[0].ts : 0;
    rp.end = events.length ? events[events.length - 1].ts : 0;

    function fresh() {
      var cfg = rp.hub ? rp.hub.cfg : o.cfg, hub = FL.createHub(symbol, { mode: "replay", sourceLabel: o.sourceLabel || "Replay", record: false, cfg: cfg });
      if (o.prepare) o.prepare(hub);
      rp.hub = hub; rp.i = 0; rp.ended = false; rp.clock = rp.start;
      if (rp.onRebuild) rp.onRebuild(hub);
      return hub;
    }
    fresh();

    /* Ingests up to the target time, or until the per-frame budget runs out. Returns true when finished (end of data or target reached). */
    function advanceTo(target, budgetMs) {
      var t0 = Date.now(), n = 0, ev = rp.events;
      while (rp.i < ev.length && ev[rp.i].ts <= target) {
        ingest(rp.hub, ev[rp.i++]);
        if ((++n & 255) === 0 && budgetMs && Date.now() - t0 > budgetMs) { rp.clock = ev[rp.i - 1].ts; FL.tick(rp.hub, rp.clock); return false; }
      }
      rp.clock = Math.min(target, rp.end);
      FL.tick(rp.hub, rp.clock);
      if (rp.i >= ev.length) { rp.ended = true; rp.playing = false; }
      return true;
    }

    rp.step = function (dtMs) {
      if (!rp.playing || rp.ended) return;
      var target = rp.speed === "max" ? rp.clock + CHUNK * 10 : rp.clock + dtMs * rp.speed;
      advanceTo(target, FRAME_BUDGET_MS);
    };
    rp.play = function () { if (rp.ended) rp.seek(rp.start); rp.playing = true; };
    rp.pause = function () { rp.playing = false; };
    rp.setSpeed = function (s) { rp.speed = FL.SPEEDS.indexOf(s) >= 0 ? s : 1; };
    /* Jumps to a time. Backwards means rebuilding from the start, so state never contains data from the future. */
    rp.seek = function (ts) {
      var target = FL.clamp(ts, rp.start, rp.end);
      if (target < rp.clock || rp.i === 0 && target <= rp.start) fresh();
      while (!advanceTo(target, 1000)) { /* keep going: seeking is allowed to take a moment */ }
      rp.ended = rp.i >= rp.events.length && target >= rp.end;
    };
    rp.jump = function (ms) { rp.seek(rp.clock + ms); };
    rp.progress = function () { return rp.end > rp.start ? (rp.clock - rp.start) / (rp.end - rp.start) : 0; };
    /* Runs the whole recording as fast as possible, for testing signal performance. */
    rp.runAll = function () { fresh(); while (!advanceTo(rp.end, 1000)) { /* continue */ } rp.ended = true; return rp.hub; };
    return rp;
  };
})(globalThis);
