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

  var B = (FL.binance = {});
  var HOSTS = { trades: "wss://fstream.binance.com/market/stream?streams=", depth: "wss://fstream.binance.com/public/stream?streams=" };

  function aggTrade(d) { return { ts: Number(d.T), price: Number(d.p), size: Number(d.q), side: d.m ? "sell" : "buy", id: d.a }; }

  /* Returns { trades: [], book: null | {bids, asks, ts} } for one stream message. (Kept for tests and diagnostics; the live connection below uses Order Flow's own code.) */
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

  /* The live connection IS the Order Flow view's feed (OF.feeds.WebSocketFeed with its Binance provider): the same sockets, the same
   * reconnect and stale watchdog, the same history backfill. Flow Desk only translates its events into the shared hub.
   * h: { onTrade(t), onBook(b), onStatus({ state, text }), onNotice(text) }. Returns { stop() }. */
  B.connect = function (symbol, h) {
    var OF = g.OF, provider = OF && OF.feeds && OF.feeds.providers && OF.feeds.providers.binance;
    if (!provider || !OF.feeds.WebSocketFeed) { h.onStatus({ state: "disconnected", text: "The Order Flow feed code did not load" }); return { stop: function () {} }; }
    if (!provider.supports(symbol) && !FL.isCrypto(symbol)) { h.onStatus({ state: "disconnected", text: "That contract is not a Binance perpetual" }); return { stop: function () {} }; }
    var feed = new OF.feeds.WebSocketFeed({ config: OF.config, provider: provider }), got = false;
    feed.on("trade", function (e) { if (!got) { got = true; h.onStatus({ state: "live", text: "Live: Binance Futures " + symbol }); } h.onTrade({ ts: e.ts, price: e.price, size: e.size, side: e.side, id: e.id }); });
    feed.on("book", function (e) { h.onBook({ bids: e.bids, asks: e.asks }); });
    feed.on("status", function (st) {
      if (st.state === "open") h.onStatus({ state: got ? "live" : "waiting", text: got ? "Live: Binance Futures " + symbol : "Connected to Binance, waiting for trades" });
      else if (st.state === "connecting") { got = false; h.onStatus({ state: "connecting", text: st.text }); }
      else if (st.state === "error") h.onStatus({ state: "disconnected", text: st.text });
      else h.onStatus({ state: "connecting", text: st.text + ", reconnecting" });
    });
    feed.on("notice", function (t) { h.onNotice(t); });
    feed.start(symbol);
    return { stop: function () { feed.stop(); } };
  };
})(globalThis);
