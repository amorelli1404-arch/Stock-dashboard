/* Order-flow view controller: wires controls, feeds, the render loop and the calendar banner.
 * Rendering is decoupled from data: feeds mutate state at any rate, a requestAnimationFrame loop
 * redraws (throttled) only when state changed, and text widgets refresh on a slower timer. */
(function (g) {
  "use strict";
  var OF = g.OF;
  if (!OF || typeof document === "undefined") return;
  var cfg = OF.config, E = OF.engine, R = OF.render, X = OF.renderExt, T = OF.trading, F = OF.fmt, root = document.getElementById("ofRoot");
  if (!root) return;

  function $(id) { return document.getElementById(id); }
  function el(tag, cls, text) { var n = document.createElement(tag); if (cls) n.className = cls; if (text != null) n.textContent = text; return n; }

  var MIN_REDRAW_MS = 100, NOTICE_MS = 9000, RATE_WINDOW_MS = 1000;
  var app = {
    mode: cfg.defaultMode, symbol: cfg.defaultSymbol, speed: cfg.replay.speed, paused: false, tf: cfg.timeframes[0].ms,
    market: null, feed: null, view: null, drawnRev: -1, dirty: true, lastDraw: 0,
    msgs: 0, lastMsgs: 0, rate: 0, latency: null, errors: 0, noticeTimer: null, lastAlertKey: "", lastStatsRev: -1,
    acct: null, startedAt: 0, ladderGeom: null, heatGeom: null,
    ctl: { visibleBars: cfg.visibleBars, hoverX: null, hoverY: null, hoverCanvas: null, profileMode: "volume", tpoPeriod: cfg.replay.tpoPeriodBars,
      fpMode: "bidask", showSessions: true, showIB: true, crossT: null, crossTick: null, ladderOffset: 0, acct: null }
  };
  /* Extension points used by ui_terminal.js (tape, execution panel, hotkeys, workspaces). */
  var hooks = { start: [], trade: [], refresh: [] };
  OF.ui = { app: app, hooks: hooks, visible: null, notice: null, redraw: null, zoom: null };

  function fire(list, a, b) {
    list.forEach(function (fn) {
      try { fn(a, b); } catch (e) { app.errors++; notice("Terminal panel error: " + e.message); }
    });
  }

  /* ---------- Notices and status ---------- */
  function notice(text) {
    var n = $("ofNotice");
    n.textContent = text;
    clearTimeout(app.noticeTimer);
    app.noticeTimer = setTimeout(function () { n.textContent = ""; }, NOTICE_MS);
  }
  function setStatus(state, text) {
    $("ofStatusDot").className = "of-dot " + state;
    $("ofStatusText").textContent = text;
  }

  /* ---------- Feed lifecycle ---------- */
  function guard(fn) {
    return function (payload) {
      app.msgs++;
      try { fn(payload); } catch (e) { app.errors++; notice("Could not process a market data message: " + e.message); }
    };
  }

  function wire(feed, m) {
    feed.on("trade", guard(function (e) { if (E.applyTrade(m, e)) fire(hooks.trade, e, m); }));
    feed.on("book", guard(function (e) { E.applyBook(m, e.bids, e.asks); }));
    feed.on("delta", guard(function (e) { E.applyBookDelta(m, e.side, e.price, e.size); }));
    feed.on("quote", guard(function (e) { E.applyQuote(m, e); }));
    feed.on("levels", guard(function (e) { E.setLevels(m, e); }));
    feed.on("status", function (s) { setStatus(s.state, s.text); });
    feed.on("notice", notice);
    feed.on("latency", function (ms) { app.latency = ms; });
  }

  function stopFeed() { if (app.feed) { app.feed.stop(); app.feed = null; } }

  function start() {
    stopFeed();
    var mcfg = Object.assign({}, cfg, { barMs: app.tf, heatClock: app.mode === "replay" ? "sim" : "wall" });
    app.market = E.create(app.symbol, mcfg);
    /* Keep the simulated account across timeframe/restart changes so the daily loss lock cannot be reset by
     * reconnecting. Same instrument: keep everything. Different instrument: carry day P&L and the lock only. */
    var prev = app.acct;
    if (prev && prev.sym === app.market.sym) { app.acct = prev; }
    else {
      app.acct = T.createAccount(app.market, prev ? { maxLoss: prev.maxLoss } : null);
      if (prev) {
        app.acct.realized = prev.realized + (prev.pos ? T.unrealized(prev, app.prevMarket || app.market) : 0);
        app.acct.locked = prev.locked; app.acct.lockReason = prev.lockReason;
        if (prev.pos) notice("Simulated position closed when the instrument changed.");
      }
    }
    app.prevMarket = app.market;
    app.heatGeom = app.ladderGeom = null;
    app.ctl.acct = app.acct;
    app.ctl.ladderOffset = 0;
    app.ctl.crossT = app.ctl.crossTick = null;
    app.startedAt = Date.now();
    fire(hooks.start, app.market);
    app.latency = null;
    app.view = null;
    app.dirty = true;
    var feed, replay = app.mode === "replay";
    app.ctl.tpoPeriod = Math.max(1, Math.round((replay ? cfg.replay.tpoPeriodBars * cfg.timeframes[0].ms : cfg.tpoPeriodMs) / app.tf));
    if (replay) {
      feed = new OF.feeds.SimulatedFeed({ config: mcfg, speed: app.speed, seed: cfg.replay.seed });
      feed.setPaused(app.paused);
    } else {
      var provider = OF.feeds.providers[cfg.live.provider];
      if (!provider || !provider.supports(app.symbol)) {
        setStatus("error", provider && provider.unsupported ? provider.unsupported : "No " + (provider ? provider.label : cfg.live.provider) + " feed for " + app.symbol);
        notice("Pick a supported symbol (e.g. BTCUSDT) or configure a relay provider to stream " + app.symbol + ".");
        return;
      }
      feed = new OF.feeds.WebSocketFeed({ config: mcfg, provider: provider });
    }
    wire(feed, app.market);
    app.feed = feed;
    feed.start(app.symbol);
    syncControls();
  }

  function syncControls() {
    var replay = app.mode === "replay";
    document.querySelectorAll("[data-of-mode]").forEach(function (b) { b.classList.toggle("active", b.getAttribute("data-of-mode") === app.mode); });
    $("ofSpeed").disabled = !replay;
    $("ofPause").disabled = !replay;
    $("ofPause").textContent = app.paused ? "Resume" : "Pause";
    $("ofProviderWrap").hidden = replay;
    $("ofUrlWrap").hidden = replay || cfg.live.provider !== "relay";
  }

  /* ---------- Controls ---------- */
  function buildControls() {
    var tf = $("ofTf");
    cfg.timeframes.forEach(function (t) { var o = el("option", "", t.label); o.value = t.ms; tf.appendChild(o); });
    tf.value = app.tf;
    var spd = $("ofSpeed");
    cfg.replay.speeds.forEach(function (s) { var o = el("option", "", s + "x"); o.value = s; spd.appendChild(o); });
    spd.value = app.speed;
    var prov = $("ofProvider");
    Object.keys(OF.feeds.providers).forEach(function (k) { var o = el("option", "", OF.feeds.providers[k].label); o.value = k; prov.appendChild(o); });
    prov.value = cfg.live.provider;
    $("ofUrl").value = cfg.live.url;
  }

  /* Live providers only offer the symbols they can stream; replay offers everything. */
  function refreshSymbols() {
    var sel = $("ofSymbol"), provider = OF.feeds.providers[cfg.live.provider];
    var keys = Object.keys(cfg.symbols).filter(function (k) { return app.mode === "replay" || (provider && provider.supports(k)); });
    if (!keys.length) keys = Object.keys(cfg.symbols);
    if (keys.indexOf(app.symbol) < 0) app.symbol = keys[0];
    sel.textContent = "";
    keys.forEach(function (k) { var o = el("option", "", k + " — " + cfg.symbols[k].name); o.value = k; sel.appendChild(o); });
    sel.value = app.symbol;
  }

  function bindControls() {
    document.querySelectorAll("[data-of-mode]").forEach(function (b) {
      b.addEventListener("click", function () { app.mode = b.getAttribute("data-of-mode"); refreshSymbols(); start(); syncControls(); });
    });
    $("ofTf").addEventListener("change", function (e) { app.tf = Number(e.target.value); start(); });
    $("ofSymbol").addEventListener("change", function (e) { app.symbol = e.target.value; start(); });
    $("ofSpeed").addEventListener("change", function (e) { app.speed = Number(e.target.value); if (app.feed && app.feed.setSpeed) app.feed.setSpeed(app.speed); });
    $("ofPause").addEventListener("click", function () { app.paused = !app.paused; if (app.feed && app.feed.setPaused) app.feed.setPaused(app.paused); syncControls(); });
    $("ofRestart").addEventListener("click", function () { start(); });
    $("ofProvider").addEventListener("change", function (e) { cfg.live.provider = e.target.value; refreshSymbols(); syncControls(); start(); });
    $("ofUrl").addEventListener("change", function (e) {
      var v = e.target.value.trim();
      if (v && !/^wss?:\/\//i.test(v)) { notice("Relay URL must start with ws:// or wss://"); return; }
      cfg.live.url = v;
      start();
    });
    $("ofClearAnchors").addEventListener("click", function () { if (app.market) { E.clearAnchors(app.market); app.dirty = true; } });
    $("ofZoomIn").addEventListener("click", function () { zoom(-2); });
    $("ofZoomOut").addEventListener("click", function () { zoom(2); });
    document.querySelectorAll("[data-of-prof]").forEach(function (b) {
      b.addEventListener("click", function () {
        app.ctl.profileMode = b.getAttribute("data-of-prof");
        document.querySelectorAll("[data-of-prof]").forEach(function (x) { x.classList.toggle("active", x === b); });
        app.dirty = true;
      });
    });
  }

  function zoom(delta) {
    app.ctl.visibleBars = Math.max(cfg.minVisibleBars, Math.min(cfg.maxVisibleBars, app.ctl.visibleBars + delta));
    app.dirty = true;
  }

  /* Maps a pointer position on any panel to a shared time and price so every panel draws the same crosshair. */
  function publishCross(name, x, y, w) {
    var m = app.market, c = app.ctl, v = app.view, barMs = m ? m.cfg.barMs : 0;
    c.crossT = c.crossTick = null;
    if (!m) return;
    if (name === "main" && v) {
      var i = R.hoverBarIndex(v, x);
      if (i >= 0) c.crossT = v.bars[i].t + barMs / 2;
      c.crossTick = R.uAtY(v, y);
    } else if (name === "cvd" || name === "delta") {
      var t = X.xToTime(m, c.visibleBars, w, x);
      if (t != null) c.crossT = Math.floor(t / barMs) * barMs + barMs / 2;
    } else if (name === "heat" && app.heatGeom) {
      c.crossT = X.xToTime(m, c.visibleBars, w, x);
      var g2 = app.heatGeom;
      c.crossTick = g2.hi + 0.5 - (y - g2.top) / g2.rowPx;
    } else if (name === "ladder" && app.ladderGeom) {
      var lg = app.ladderGeom, row = Math.floor((y - lg.headerH) / lg.rowH);
      if (row >= 0 && row < lg.rows) c.crossTick = lg.topTick - row;
    }
  }

  function bindCanvas() {
    var main = $("ofMain"), cvd = $("ofCvd");
    function track(canvas, name) {
      canvas.addEventListener("mousemove", function (e) {
        var r = canvas.getBoundingClientRect(), x = e.clientX - r.left, y = e.clientY - r.top;
        app.ctl.hoverX = x; app.ctl.hoverY = y; app.ctl.hoverCanvas = name;
        publishCross(name, x, y, r.width);
        app.dirty = true;
      });
      canvas.addEventListener("mouseleave", function () {
        app.ctl.hoverX = app.ctl.hoverY = app.ctl.hoverCanvas = null; app.ctl.crossT = app.ctl.crossTick = null; app.dirty = true;
      });
    }
    track(main, "main");
    track(cvd, "cvd");
    track($("ofDelta"), "delta");
    track($("ofHeat"), "heat");
    track($("ofLadder"), "ladder");
    [main, cvd, $("ofDelta"), $("ofHeat")].forEach(function (c) {
      c.addEventListener("wheel", function (e) { e.preventDefault(); zoom(e.deltaY > 0 ? 1 : -1); }, { passive: false });
    });
    main.addEventListener("click", function (e) {
      var v = app.view, m = app.market;
      if (!v || !m) return;
      var r = main.getBoundingClientRect(), x = e.clientX - r.left, y = e.clientY - r.top, i = R.hoverBarIndex(v, x);
      if (i < 0) return;
      var bar = v.bars[i], u = R.uAtY(v, y), edge = Math.abs(u - bar.h) <= Math.abs(u - bar.l) ? "H" : "L";
      if (E.addAnchor(m, v.startIdx + i, edge)) {
        E.pushAlert(m, "info", "Anchored VWAP at the " + (edge === "H" ? "high" : "low") + " of the " + F.time(bar.t) + " bar");
        app.dirty = true;
      }
    });
    if (typeof ResizeObserver !== "undefined") {
      var ro = new ResizeObserver(function () { app.dirty = true; });
      ["ofLadder", "ofMain", "ofCvd", "ofProfile", "ofHeat", "ofDelta"].forEach(function (id) { ro.observe($(id)); });
    }
  }

  /* ---------- Render loop ---------- */
  /* offsetParent is null for position:fixed roots (maximised mode), so test for rendered boxes instead. */
  function visible() { return root.getClientRects().length > 0; }
  function shown(id) { return $(id).getClientRects().length > 0; }

  function safeDraw(name, fn) {
    try { return fn(); } catch (e) { app.errors++; notice("Could not draw " + name + ": " + e.message); return null; }
  }

  function draw() {
    var m = app.market;
    if (!m) return;
    if (shown("ofLadder")) app.ladderGeom = safeDraw("depth of market", function () { return R.drawLadder($("ofLadder"), m, app.ctl); });
    if (shown("ofMain")) app.view = safeDraw("footprint chart", function () { return R.drawMain($("ofMain"), m, app.ctl); });
    if (shown("ofHeat")) app.heatGeom = safeDraw("liquidity heatmap", function () { return X.drawHeat($("ofHeat"), m, app.ctl); });
    if (shown("ofDelta")) safeDraw("delta", function () { X.drawDelta($("ofDelta"), m, app.ctl); });
    if (shown("ofCvd")) safeDraw("CVD", function () { R.drawCVD($("ofCvd"), m, app.ctl); });
    if (shown("ofProfile")) safeDraw("volume profile", function () { R.drawProfilePanel($("ofProfile"), m, app.ctl); });
    app.drawnRev = m.rev;
    app.dirty = false;
  }

  OF.ui.visible = visible;
  OF.ui.notice = notice;
  OF.ui.redraw = function () { app.dirty = true; };
  OF.ui.zoom = zoom;
  OF.ui.restart = function () { start(); };

  function frame(ts) {
    requestAnimationFrame(frame);
    if (!visible() || !app.market) return;
    var changed = app.dirty || app.market.rev !== app.drawnRev, since = ts - app.lastDraw;
    if (since < 1000 / cfg.maxFps || (!changed && since < MIN_REDRAW_MS)) return;
    app.lastDraw = ts;
    draw();
  }

  /* ---------- Text widgets ---------- */
  function setText(id, text, cls) { var n = $(id); if (n.textContent !== text) n.textContent = text; if (cls != null) n.className = cls; }

  function refreshQuote() {
    var m = app.market;
    if (!m || !visible()) return;
    var ts = m.tickSize, dec = m.sym.sizeDec, l1 = m.l1;
    setText("ofLast", F.price(l1.last, ts), "of-val " + (m.lastSide === "sell" ? "bear" : m.lastSide === "buy" ? "bull" : ""));
    setText("ofBid", l1.bid == null ? "—" : F.price(l1.bid, ts) + " x " + F.size(l1.bidSize, dec));
    setText("ofAsk", l1.ask == null ? "—" : F.price(l1.ask, ts) + " x " + F.size(l1.askSize, dec));
    setText("ofSpread", l1.bid != null && l1.ask != null ? F.price(l1.ask - l1.bid, ts) + " (" + Math.round((l1.ask - l1.bid) / ts) + "t)" : "—");
    setText("ofVol", F.size(l1.volume, dec));
    setText("ofDeltaVal", F.signed(m.delta, dec), "of-val " + (m.delta >= 0 ? "bull" : "bear"));
    var vw = m.vwap.value();
    setText("ofVwap", vw == null ? "—" : F.price(vw, ts) + " ±" + F.price(m.vwap.sd(), ts));
    setText("ofRate", app.rate + " msg/s");
    setText("ofLatency", app.mode === "replay" ? "simulated" : app.latency == null ? "—" : Math.round(app.latency) + " ms");

    if (m.rev !== app.lastStatsRev) {
      app.lastStatsRev = m.rev;
      var vp = R.stats(m, app.ctl).vp, box = $("ofStats");
      box.textContent = "";
      var rows = vp ? [
        ["POC", F.price(vp.poc * ts, ts)], ["VAH", F.price(vp.vah * ts, ts)], ["VAL", F.price(vp.val * ts, ts)],
        ["Value area", Math.round(vp.vaVolume / vp.total * 100) + "% of volume"],
        ["HVN", vp.hvn.length ? vp.hvn.slice(-4).map(function (t) { return F.price(t * ts, ts); }).join("  ") : "none"],
        ["LVN", vp.lvn.length ? vp.lvn.slice(-4).map(function (t) { return F.price(t * ts, ts); }).join("  ") : "none"]
      ] : [["Profile", "waiting for trades"]];
      rows.forEach(function (r) { var row = el("div", "of-stat"); row.appendChild(el("span", "", r[0])); row.appendChild(el("b", "mono", r[1])); box.appendChild(row); });
    }

    fire(hooks.refresh, m);
    var top = m.alerts[0], key = m.alerts.length + ":" + (top ? top.ts + top.text : "");
    if (key !== app.lastAlertKey) {
      app.lastAlertKey = key;
      var list = $("ofAlerts");
      list.textContent = "";
      if (!m.alerts.length) list.appendChild(el("p", "of-empty", "No alerts yet. Walls, icebergs and divergences appear here."));
      m.alerts.slice(0, 8).forEach(function (a) {
        var row = el("div", "of-alert " + a.level);
        row.appendChild(el("span", "mono", F.time(a.ts)));
        var body = el("span", "", a.text), x = window.FL && window.FL.explain && window.FL.explain.fromText(a.text);
        if (x) body.appendChild(el("small", "alert-read", x.bias + " · " + x.action + ". " + x.meaning + " " + x.confirm));
        row.appendChild(body);
        list.appendChild(row);
      });
    }
  }

  function refreshCalendar() {
    var now = Date.now(), list = OF.calendar.upcoming(OF.calendar.events(now), now, 4);
    var nextBox = $("ofCalNext"), alertBox = $("ofCalAlert"), chips = $("ofCalChips");
    if (!list.length) { nextBox.textContent = "No scheduled events loaded"; alertBox.hidden = true; chips.textContent = ""; return; }
    var first = list[0], ms = first.ts - now, sev = OF.calendar.severity(ms);
    nextBox.className = "of-cal-next " + sev;
    nextBox.textContent = "";
    nextBox.appendChild(el("b", "", first.name + (first.approx ? " (~)" : "")));
    nextBox.appendChild(el("span", "mono", (ms < 0 ? "released " : "in ") + OF.calendar.formatCountdown(ms)));
    var msgs = {
      imminent: "High-impact release in under 15 minutes. Expect a volatility spike: widen stops, cut size, avoid resting orders into the print.",
      soon: "High-impact release within the hour. Liquidity usually thins and spreads widen ahead of the number.",
      released: "Release just crossed the tape. Volatility is typically elevated for the next several minutes."
    };
    alertBox.hidden = !(first.impact === "high" && msgs[sev]);
    alertBox.className = "of-cal-alert " + sev;
    alertBox.textContent = msgs[sev] || "";
    chips.textContent = "";
    list.slice(1).forEach(function (e) {
      chips.appendChild(el("span", "of-chip", e.name + " · " + new Date(e.ts).toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })));
    });
  }

  /* ---------- URL parameters (?feed=live&symbol=BTCUSDT&provider=relay&url=wss://...) ---------- */
  function readParams() {
    var q;
    try { q = new URLSearchParams(g.location.search); } catch (e) { return; }
    var mode = q.get("feed"), sym = (q.get("symbol") || "").toUpperCase(), prov = q.get("provider"), url = q.get("url");
    if (mode === "live" || mode === "replay") app.mode = mode;
    if (cfg.symbols[sym]) app.symbol = sym;
    if (prov && OF.feeds.providers[prov]) cfg.live.provider = prov;
    if (url && /^wss?:\/\//i.test(url)) cfg.live.url = url;
  }

  function init() {
    readParams();
    buildControls();
    refreshSymbols();
    bindControls();
    bindCanvas();
    syncControls();
    start();
    setInterval(function () { app.rate = Math.round((app.msgs - app.lastMsgs) * 1000 / RATE_WINDOW_MS); app.lastMsgs = app.msgs; }, RATE_WINDOW_MS);
    setInterval(refreshQuote, cfg.uiRefreshMs);
    setInterval(refreshCalendar, 1000);
    refreshCalendar();
    requestAnimationFrame(frame);
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init); else init();
})(globalThis);
