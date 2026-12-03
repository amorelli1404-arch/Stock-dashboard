/* Flow Lab live source: Binance USDT-M futures public streams (no key, same endpoints as the Order Flow view).
 * Trades come from aggTrade (the venue says which side was the aggressor and gives the exchange time), depth from depth20@100ms
 * (20 aggregated price levels per side, so this is MBP data and an iceberg can only ever be a candidate).
 * The module only normalises messages and manages the connection; everything is handed to the shared hub by the caller. */
(function (g) {
  "use strict";
  var FL = g.FL, FD = g.FD;
  if (!FL || !FD) return;

  /* Binance USDT-margined perpetuals: crypto plus the "TradFi" trackers (SPY, QQQ, gold, oil, ...). They track the underlying and are
   * not CME contracts. Sizes and tick values come from the Order Flow view's own symbol table so both screens agree; sizes are in
   * coins/shares. They reuse the futures engine and are hidden from the CME-only Futures Desk. */
  FL.CRYPTO = [];
  var OFS = (g.OF && g.OF.config && g.OF.config.symbols) || {};
  Object.keys(OFS).forEach(function (k) {
    var o = OFS[k];
    if (!/USDT$/.test(k)) return;
    FD.SYMBOLS[k] = { name: o.name, tick: o.tick, tickValue: o.tickValue, base: o.base, avgSize: o.avgTrade, big: Math.max(o.sizeStep || 0.001, Math.round(o.wallMin / 6 * 1000) / 1000), imbMin: o.imbMin, rest: o.wallMin, depthMult: 1, hidden: true, crypto: true, sizeDec: o.sizeDec };
    FL.CRYPTO.push(k);
  });
  FL.isCrypto = function (symbol) { return FL.CRYPTO.indexOf(symbol) >= 0; };

  var HOSTS = { trades: "wss://fstream.binance.com/market/stream?streams=", depth: "wss://fstream.binance.com/public/stream?streams=" };
  var REST = "https://fapi.binance.com/fapi/v1/aggTrades?limit=1000&symbol=";
  var STALE_MS = 15000, RECONNECT_MIN = 1000, RECONNECT_MAX = 30000, BACKFILL_WAIT_MS = 4000;
  var B = (FL.binance = {});

  function aggTrade(d) { return { ts: Number(d.T), price: Number(d.p), size: Number(d.q), side: d.m ? "sell" : "buy", id: d.a }; }

  /* Returns { trades: [], book: null | {bids, asks, ts} } for one stream message (combined-stream envelope or bare payload). */
  B.normalize = function (msg) {
    var d = msg && msg.data ? msg.data : msg, out = { trades: [], book: null };
    if (!d || typeof d !== "object") return out;
    if (d.e === "aggTrade") out.trades.push(aggTrade(d));
    else if (d.e === "depthUpdate" || (Array.isArray(d.b) && Array.isArray(d.a))) out.book = { bids: d.b || d.bids || [], asks: d.a || d.asks || [], ts: Number(d.T || d.E) || undefined };
    return out;
  };

  B.streamUrls = function (symbol) {
    if (!FL.isCrypto(symbol)) return null;
    var s = symbol.toLowerCase();
    return { trades: HOSTS.trades + s + "@aggTrade", depth: HOSTS.depth + s + "@depth20@100ms" };
  };

  /* h: { onTrade(t), onBook(b), onStatus({ state, text }), onNotice(text) }. Returns { stop() }. */
  B.connect = function (symbol, h) {
    var urls = B.streamUrls(symbol);
    if (!urls) { h.onStatus({ state: "disconnected", text: "That contract is not a Binance perpetual" }); return { stop: function () {} }; }
    if (typeof WebSocket === "undefined") { h.onStatus({ state: "disconnected", text: "This browser has no WebSocket support" }); return { stop: function () {} }; }
    var stopped = false, socks = {}, open = 0, retry = 0, timer = null, staleTimer = null, lastMsg = 0, lastId = null, buffer = [], cycle = 0;

    function deliver(t) {
      if (t.id != null && lastId != null && t.id <= lastId) return;
      if (t.id != null) lastId = t.id;
      h.onTrade(t);
    }
    function onMessage(ev) {
      var m; try { m = JSON.parse(ev.data); } catch (e) { return; }
      lastMsg = Date.now();
      var n = B.normalize(m);
      n.trades.forEach(function (t) { if (buffer) buffer.push(t); else deliver(t); });
      if (n.book) h.onBook(n.book);
      if (n.trades.length || n.book) h.onStatus({ state: "live", text: "Live: Binance Futures " + symbol });
    }
    function openSock(kind) {
      var ws = new WebSocket(urls[kind]);
      socks[kind] = ws;
      ws.onopen = function () { if (stopped || socks[kind] !== ws) return; open++; if (open === 2) { retry = 0; startBackfill(); } };
      ws.onmessage = onMessage;
      ws.onerror = function () { /* the close handler reports it */ };
      ws.onclose = function () { if (stopped || socks[kind] !== ws) return; open = Math.max(0, open - 1); dropAndRetry(); };
    }
    function closeAll() { Object.keys(socks).forEach(function (k) { var w = socks[k]; socks[k] = null; if (w) { w.onclose = w.onmessage = w.onerror = w.onopen = null; try { w.close(); } catch (e) { /* already closed */ } } }); open = 0; }
    function dropAndRetry() {
      if (timer) return;
      closeAll(); cycle++;
      var delay = Math.min(RECONNECT_MAX, RECONNECT_MIN * Math.pow(2, retry++)) + Math.floor(Math.random() * 300);
      h.onStatus({ state: "connecting", text: "Reconnecting in " + Math.ceil(delay / 1000) + "s" + (retry >= 3 ? ". Binance Futures may be blocked or offline on this network; Simulated still works." : "") });
      timer = setTimeout(function () { timer = null; if (!stopped) connect(); }, delay);
    }
    function connect() { h.onStatus({ state: "connecting", text: "Connecting to Binance Futures…" }); buffer = []; openSock("trades"); openSock("depth"); }

    /* History first (so bars and the tape are not empty), then live; ids below the last backfilled id are dropped, which also closes the gap after a reconnect. */
    function startBackfill() {
      var my = ++cycle, done = false, to;
      function finish(rows, note) {
        if (done || my !== cycle || stopped) return; done = true; clearTimeout(to);
        var held = buffer || []; buffer = null;
        (rows || []).forEach(function (d) { deliver(aggTrade(d)); });
        held.forEach(deliver);
        if (note) h.onNotice(note);
      }
      to = setTimeout(function () { finish([], "History backfill timed out; starting from now"); }, BACKFILL_WAIT_MS);
      var q = lastId != null ? "&fromId=" + (lastId + 1) : "";
      fetch(REST + encodeURIComponent(symbol) + q).then(function (r) { if (!r.ok) throw new Error("HTTP " + r.status); return r.json(); }).then(function (rows) {
        if (!Array.isArray(rows)) throw new Error("unexpected reply");
        finish(rows, rows.length ? "Loaded the last " + rows.length + " trades from Binance (about " + Math.max(1, Math.round((rows[rows.length - 1].T - rows[0].T) / 1000)) + " s of history)" : "");
      }).catch(function (e) { finish([], "History backfill unavailable (" + (e && e.message ? e.message : "error") + "); starting from now"); });
    }

    staleTimer = setInterval(function () {
      if (stopped || !lastMsg || open < 2) return;
      if (Date.now() - lastMsg > STALE_MS) { h.onStatus({ state: "stale", text: "No data from Binance for " + Math.round((Date.now() - lastMsg) / 1000) + " s" }); }
    }, 5000);
    connect();
    return { stop: function () { stopped = true; clearTimeout(timer); timer = null; clearInterval(staleTimer); closeAll(); } };
  };
})(globalThis);
