/* Flow Lab controller: owns the data source (simulator or your own WebSocket relay), the shared hub, replay and backtest, the
 * header and market-overview strip shown on every screen, and the signal / backtest / alert panel under each module.
 * Screens are built the first time they are opened; nothing runs (no simulator, no socket) until a Flow Lab screen is first shown. */
(function (g) {
  "use strict";
  var FL = g.FL, FD = g.FD, K = FL && FL.kit;
  if (!FL || !FD || !K || !FL.ui || typeof document === "undefined") return;
  var h = K.h, add = K.add;

  var STORE = "indexwatch.flow.settings.v1", RESULTS = "indexwatch.flow.results.v1", DAYS = "indexwatch.flow.days.v1.", FUT_STORE = "indexwatch.futures.settings.v1";
  var MIN_FRAME_MS = 66, UPDATE_MS = 250, TICK_MS = 250, SAVE_MS = 300000, WARM_MIN = 60, MAX_RESULTS = 500, MAX_FILE = 200 * 1024 * 1024, MAX_SAVED_DAYS = 8;
  var MODS = [
    { id: "all", view: "fl-all", title: "Flow Desk", sub: "All six modules on one screen, sharing one data feed and one signal engine", combined: true },
    { id: "abs", view: "fl-abs", title: "Absorption & Exhaustion", sub: "Aggressive volume that does not move price, and aggressive volume that is fading" },
    { id: "liq", view: "fl-liq", title: "Liquidity Intelligence", sub: "Resting liquidity, refills, pulls and iceberg candidates" },
    { id: "cvd", view: "fl-cvd", title: "Advanced CVD", sub: "Cumulative delta divergence across timeframes" },
    { id: "tape", view: "fl-tape", title: "Tape Intelligence", sub: "Time & sales speed, bursts, sweeps and pressure" },
    { id: "prof", view: "fl-prof", title: "Market Profile", sub: "Value, TPO, nodes, previous sessions and naked POCs" },
    { id: "mtf", view: "fl-mtf", title: "Multi-Timeframe Flow", sub: "15s, 30s, 1m and 5m confirmation" }
  ];
  var DISCLOSURE = "Analysis only. Nothing here places an order. Scores rank evidence; they are not probabilities.";

  /* ---------- Settings ---------- */
  function load() {
    var s = {};
    try { s = JSON.parse(localStorage.getItem(STORE)) || {}; } catch (e) { s = {}; }
    var out = { symbol: "BTCUSDT", source: "binance", relayUrl: "", cvdTf: "1m", tapeRows: 50, tapeMin: 0, histDays: 5, hide: [], cfg: {}, commission: 1.5, exitSlip: 1 };
    if (FL.SYMBOLS.concat(FL.CRYPTO).indexOf(s.symbol) >= 0) out.symbol = s.symbol;
    /* Settings saved before live Binance existed (no ver) default to live once; after that the user's own choice is kept. */
    if (s.ver === 2 && (s.source === "sim" || s.source === "relay" || s.source === "binance")) out.source = s.source;
    else if (s.ver !== 2 && s.source === "relay") out.source = "relay";
    out.ver = 2;
    if (typeof s.relayUrl === "string" && s.relayUrl.length < 300) out.relayUrl = s.relayUrl;
    if (FL.CVD_TFS.indexOf(s.cvdTf) >= 0) out.cvdTf = s.cvdTf;
    if ([25, 50, 100, 200].indexOf(s.tapeRows) >= 0) out.tapeRows = s.tapeRows;
    if (Number(s.tapeMin) >= 0) out.tapeMin = Number(s.tapeMin);
    if ([5, 10, 21].indexOf(s.histDays) >= 0) out.histDays = s.histDays;
    if (s.commission != null && Number(s.commission) >= 0) out.commission = Number(s.commission);
    if (s.exitSlip != null && Number(s.exitSlip) >= 0) out.exitSlip = Number(s.exitSlip);
    if (Array.isArray(s.hide)) out.hide = s.hide.filter(function (x) { return ["abs", "liq", "cvd", "tape", "prof", "mtf"].indexOf(x) >= 0; });
    if (s.cfg && typeof s.cfg === "object") out.cfg = s.cfg;
    if (!out.relayUrl) { try { var f = JSON.parse(localStorage.getItem(FUT_STORE)) || {}; if (typeof f.relayUrl === "string" && FD.validRelayUrl(f.relayUrl)) out.relayUrl = f.relayUrl; } catch (e) { /* none */ } }
    return out;
  }

  /* Saved settings only override a default when the key exists and has the same type, so a stale or edited store cannot inject new fields. */
  function mergeCfg(symbol, saved) {
    var def = FL.defaults(FD.SYMBOLS[symbol]), mine = saved && saved[symbol] || {};
    function merge(d, s) {
      if (!s || typeof s !== "object") return d;
      var o = Array.isArray(d) ? d.slice() : Object.assign({}, d);
      Object.keys(d).forEach(function (k) {
        if (typeof d[k] === "object" && d[k] !== null) o[k] = merge(d[k], s[k]);
        else if (typeof s[k] === typeof d[k] && (typeof d[k] !== "number" || isFinite(s[k]))) o[k] = s[k];
      });
      return o;
    }
    Object.keys(def).forEach(function (name) { def[name] = merge(def[name], mine[name]); });
    return def;
  }

  var app = { s: load(), hub: null, liveHub: null, rp: null, feed: new FD.Feed(), fs: { state: "idle", text: "" }, notice: "", mock: false, started: false, built: {}, refs: {}, shared: { tick: null }, pal: null, msg: "", bt: null, savedIds: {}, lastFrame: 0, lastUpdate: 0, lastSave: 0, saveErr: "" };
  FL.app = app;
  app.save = function () { try { localStorage.setItem(STORE, JSON.stringify(app.s)); } catch (e) { /* not persisted */ } };

  app.setCfg = function (name, patch) {
    var cfg = FL.setCfg(app.hub, name, patch);
    if (app.liveHub && app.liveHub !== app.hub) { app.liveHub.cfg = app.hub.cfg; app.liveHub.cfgRev++; }
    var all = app.s.cfg[app.s.symbol] = app.s.cfg[app.s.symbol] || {};
    all[name] = cfg; app.save();
  };

  function newHub(symbol, mode, label) { return FL.createHub(symbol, { mode: mode, sourceLabel: label, cfg: mergeCfg(symbol, app.s.cfg) }); }

  /* The relay chooses the contract from the address, so the chosen symbol is written into it. */
  function relayUrlFor(url, symbol) {
    var u = String(url || "").trim();
    if (/\{symbol\}/.test(u)) return u.replace(/\{symbol\}/g, symbol);
    if (/[?&]symbol=/.test(u)) return u.replace(/([?&]symbol=)[^&#]*/, "$1" + symbol);
    return u + (u.indexOf("?") >= 0 ? "&" : "?") + "symbol=" + symbol;
  }

  /* ---------- Feed wiring ---------- */
  app.feed.subs.notice = app.feed.subs.notice || [];
  app.feed.on("trade", function (t) { if (app.liveHub) FL.trade(app.liveHub, t); });
  app.feed.on("book", function (b) { if (app.liveHub) FL.bookUpdate(app.liveHub, b); });
  app.feed.on("status", function (s) { app.fs = s; });
  app.feed.on("notice", function (n) { app.notice = n.text; if (/^MOCK/i.test(n.text)) app.mock = true; });

  function liveNow() { return app.s.source !== "sim" ? Date.now() : app.liveHub && app.liveHub.lastTs ? app.liveHub.lastTs : Date.now(); }
  function clock() { return app.rp ? app.rp.clock : liveNow(); }

  /* ---------- Session lifecycle ---------- */
  function start() {
    var s = app.s;
    app.feed.stop(); if (app.binance) { app.binance.stop(); app.binance = null; } app.mock = false; app.notice = ""; app.savedIds = {}; app.bt = null; app.position = null;
    if (app.rp) exitReplay();
    /* Each live source only serves its own contracts: Binance the crypto perpetuals, the relay the CME futures. */
    if (s.source === "binance" && !FL.isCrypto(s.symbol)) s.symbol = "BTCUSDT";
    else if (s.source === "relay" && FL.isCrypto(s.symbol)) s.source = "binance";
    if (app.binance) { app.binance.stop(); app.binance = null; }
    var mode = s.source === "sim" ? "sim" : "live";
    app.hub = app.liveHub = newHub(s.symbol, mode, mode === "sim" ? "Simulated" : s.source === "binance" ? "Binance Futures" : "Relay");
    app.fs = { state: mode === "sim" ? "sim" : "connecting", text: mode === "sim" ? "Building simulated session…" : "Connecting…" };
    if (mode === "sim") {
      app.msg = "Building a 60-minute simulated session…";
      setTimeout(function () {
        if (app.s.source !== "sim" || app.liveHub !== app.hub) return;
        app.feed.startSim(s.symbol, { warmMs: WARM_MIN * 60000, icebergs: true, speed: 1, barMs: 60000 });
        app.msg = "";
        setTimeout(function () { app.loadSimHistory(); }, 40);
      }, 30);
    } else if (s.source === "binance") {
      loadSavedDays(app.hub);
      var hubNow = app.hub;
      app.binance = FL.binance.connect(s.symbol, {
        onTrade: function (t) { if (app.liveHub === hubNow) FL.trade(hubNow, t); },
        onBook: function (b) { if (app.liveHub === hubNow) FL.bookUpdate(hubNow, b); },
        onStatus: function (st) { if (app.liveHub === hubNow) app.fs = st; },
        onNotice: function (text) { if (app.liveHub === hubNow) app.notice = text; }
      });
    } else {
      loadSavedDays(app.hub);
      if (!FD.validRelayUrl(s.relayUrl)) app.fs = { state: "disconnected", text: "Enter a relay address that starts with ws:// or wss://" };
      else app.feed.connect(relayUrlFor(s.relayUrl, s.symbol), s.symbol);
    }
  }

  app.loadSimHistory = function () {
    var hub = app.liveHub;
    if (!hub || hub.mode !== "sim") return;
    app.msg = "Generating " + app.s.histDays + " simulated days…";
    setTimeout(function () {
      var key = hub.session.key || FL.et.tradeDate(Date.now()), days = FL.prof.simHistory(hub.symbol, app.s.histDays, key);
      Array.from(hub.mod.prof.days.keys()).forEach(function (k) { if (hub.mod.prof.days.get(k).source === "sim") hub.mod.prof.days.delete(k); });
      days.forEach(function (d) { FL.prof.addDay(hub, d); });
      app.msg = "";
    }, 30);
  };

  function loadSavedDays(hub) {
    try {
      var arr = JSON.parse(localStorage.getItem(DAYS + hub.symbol)) || [];
      arr.forEach(function (o) { var d = FL.prof.dayFromJSON(o); if (d && d.source === "live") FL.prof.addDay(hub, d); });
    } catch (e) { app.saveErr = "Saved sessions could not be read"; }
  }

  function saveDays() {
    var hub = app.liveHub;
    if (!hub || hub.mode !== "live") return;
    try {
      var keys = Array.from(hub.mod.prof.days.keys()).sort().slice(-MAX_SAVED_DAYS);
      localStorage.setItem(DAYS + hub.symbol, JSON.stringify(keys.map(function (k) { return FL.prof.dayToJSON(hub.mod.prof.days.get(k)); }).filter(function (d) { return d.vol > 0; })));
      app.saveErr = "";
    } catch (e) { app.saveErr = "Session history could not be saved (browser storage is full)"; }
  }
  g.addEventListener("pagehide", saveDays);

  /* ---------- Replay ---------- */
  function startReplay(events, symbol, label, history) {
    if (!events.length) { app.msg = "That recording has no usable trades."; return; }
    if (app.rp) app.rp.pause();
    app.position = null;
    var live = app.liveHub, first = FL.et.tradeDate(events[0].ts);
    var rp = FL.createReplayer(symbol, events, { cfg: app.hub.cfg, sourceLabel: label, prepare: function (hub) {
      var src = history || (live && live.symbol === symbol ? live.mod.prof.days : null);
      if (src) src.forEach(function (d, k) { var key = typeof k === "string" ? k : d.key; if (key < first) FL.prof.addDay(hub, d); });
    } });
    rp.setSpeed(1); app.rp = rp; app.hub = rp.hub; rp.onRebuild = function (hub) { app.hub = hub; app.position = null; };
    rp.seek(rp.start + Math.min(rp.end - rp.start, 20 * 60000)); rp.play();
    app.msg = "";
  }

  function exitReplay() {
    if (!app.rp) return;
    app.rp.pause(); app.rp = null; app.hub = app.liveHub; app.position = null;
    if (app.hub && app.hub.cfg !== app.liveHub.cfg) app.hub.cfg = app.liveHub.cfg;
  }

  function replayThisSession() {
    var l = app.liveHub;
    if (!l || l.rec.ev.length < 200) { app.msg = "Not enough recorded data yet. Let the session run for a minute."; return; }
    startReplay(l.rec.ev.slice(), l.symbol, "Replay of this session");
  }

  function replaySample() {
    var sym = app.s.symbol, d = new Date(), key;
    d.setUTCHours(14, 30, 0, 0);
    while (d.getUTCDay() === 0 || d.getUTCDay() === 6 || d.getTime() > Date.now() - 4 * 3600000) d = new Date(d.getTime() - 86400000);
    key = FL.et.tradeDate(d.getTime());
    app.msg = "Generating a simulated 60-minute session…";
    setTimeout(function () {
      var ev = FL.simSession(sym, 60, { startTs: d.getTime(), icebergs: true, seed: 424242 });
      var hist = new Map(); FL.prof.simHistory(sym, 5, key).forEach(function (x) { hist.set(x.key, x); });
      startReplay(ev, sym, "Replay of a simulated sample", hist);
    }, 30);
  }

  function replayFile(file) {
    if (!file) return;
    if (file.size > MAX_FILE) { app.msg = "That file is larger than 200 MB. Record a shorter session."; return; }
    app.msg = "Reading " + file.name + "…";
    file.text().then(function (text) {
      var r = FL.parseRecording(text), sym = r.symbol || app.s.symbol;
      if (!r.events.length) { app.msg = "No trades found in " + file.name + (r.skipped ? " (" + r.skipped + " lines skipped)" : "") + "."; return; }
      startReplay(r.events, sym, "Replay of " + file.name, null);
      if (sym !== app.s.symbol) app.msg = "Recording is for " + sym + "; shown as " + sym + ".";
      else if (r.skipped || r.truncated) app.msg = r.skipped + " unreadable lines skipped" + (r.truncated ? "; only the first 400,000 events were loaded" : "") + ".";
    }, function () { app.msg = "Could not read that file."; });
  }

  function exportRecording() {
    var l = app.liveHub;
    if (!l || !l.rec.ev.length) { app.msg = "Nothing recorded yet."; return; }
    var blob = new Blob([FL.exportRecording(l)], { type: "application/json" }), a = document.createElement("a");
    a.href = URL.createObjectURL(blob); a.download = "flowlab-" + l.symbol + "-" + new Date().toISOString().slice(0, 16).replace(/[:T]/g, "") + ".json";
    document.body.appendChild(a); a.click(); a.remove(); setTimeout(function () { URL.revokeObjectURL(a.href); }, 2000);
  }

  /* ---------- Results store (signal performance across sessions) ---------- */
  function readResults() { try { var a = JSON.parse(localStorage.getItem(RESULTS)); return Array.isArray(a) ? a.filter(function (r) { return r && r.outcome && FD.SYMBOLS[r.symbol]; }) : []; } catch (e) { return []; } }

  function persistResults() {
    var hub = app.liveHub;
    if (!hub) return;
    var fresh = hub.mod.sig.setups.filter(function (s) { return s.outcome && !app.savedIds[hub.symbol + s.id + s.ts]; });
    if (!fresh.length) return;
    var all = readResults();
    fresh.forEach(function (s) { app.savedIds[hub.symbol + s.id + s.ts] = 1; all.push({ ts: s.ts, price: s.price, symbol: s.symbol, dir: s.dir, setupType: s.setupType, session: s.session, mode: app.mock ? "mock" : s.mode, score: s.score, outcome: s.outcome }); });
    try { localStorage.setItem(RESULTS, JSON.stringify(all.slice(-MAX_RESULTS))); } catch (e) { app.saveErr = "Signal results could not be saved (browser storage is full)"; }
  }

  function runBacktest() {
    var l = app.liveHub;
    var events = app.rp ? app.rp.events : l ? l.rec.ev : [];
    if (events.length < 500) { app.msg = "Not enough data to backtest yet."; return; }
    app.msg = "Running every signal rule over " + events.length.toLocaleString("en-US") + " recorded events…";
    setTimeout(function () {
      var rp = FL.createReplayer(app.hub.symbol, events.slice(), { cfg: app.hub.cfg, sourceLabel: "Backtest", prepare: function (hub) { if (l) l.mod.prof.days.forEach(function (d, k) { if (k < FL.et.tradeDate(events[0].ts)) FL.prof.addDay(hub, d); }); } });
      var done = rp.runAll();
      app.bt = { at: Date.now(), events: events.length, span: rp.end - rp.start, symbol: done.symbol, mode: app.hub.mode, setups: done.mod.sig.setups.slice(), perf: FL.sig.performance(done.mod.sig.setups) };
      app.msg = "";
    }, 30);
  }

  /* ---------- Screen shell ---------- */
  var BADGE = { sim: ["SIM", "sim"], live: ["LIVE", "live"], connecting: ["CONNECTING", "wait"], waiting: ["WAITING", "wait"], stale: ["NO DATA", "wait"], disconnected: ["OFFLINE", "off"], paused: ["PAUSED", "wait"], idle: ["IDLE", "wait"] };

  function marketClosed(ms) {
    var p = FL.et.parts(ms), min = p.h * 60 + p.mi;
    return p.wd === "Sat" || (p.wd === "Sun" && min < 1080) || (p.wd === "Fri" && min >= 1020) || (["Mon", "Tue", "Wed", "Thu"].indexOf(p.wd) >= 0 && min >= 1020 && min < 1080);
  }

  function buildShell(m) {
    var sec = document.querySelector('section.view[data-view="' + m.view + '"]'), r = { sec: sec, mod: m, tiles: {}, tab: "signals" };
    K.clear(sec);
    var head = h("div", "fl-head"), title = h("div", "fl-title"), status = h("div", "fl-status");
    add(title, h("h1", "", m.title), h("p", "", m.sub));
    r.badge = h("span", "fl-badge sim", "SIM"); r.clock = h("span", "fl-clock mono", "ET --:--:--"); r.status = h("span", "fl-statustext", "");
    r.status.setAttribute("role", "status"); r.status.setAttribute("aria-live", "polite");
    add(status, r.badge, r.clock, r.status, fsButton(sec, m.title)); add(head, title, status);

    var ctl = h("div", "fl-ctl");
    var sym = K.seg(FL.SYMBOLS.concat(FL.CRYPTO).map(function (s) { return { k: s, t: s.replace("USDT", ""), title: FD.SYMBOLS[s].name }; }), app.s.symbol, function (k) {
      if (k === app.s.symbol) return;
      if (app.s.source === "binance" && !FL.isCrypto(k)) { app.s.source = "sim"; app.msg = "CME contracts come from the Databento relay or the simulator; switched to Simulated."; }
      else if (app.s.source === "relay" && FL.isCrypto(k)) app.s.source = "binance";
      app.s.symbol = k; app.save(); start();
    }, "Contract");
    var src = K.seg([{ k: "sim", t: "Simulated" }, { k: "binance", t: "Live Binance", title: "Free public Binance Futures feed: BTC and ETH perpetuals, no key needed" }, { k: "relay", t: "Live CME relay", title: "CME futures through the local Databento relay" }], app.s.source, function (k) { if (k === app.s.source) return; app.s.source = k; app.save(); start(); }, "Data source");
    var url = document.createElement("input"); url.type = "text"; url.className = "fl-url"; url.placeholder = "ws://127.0.0.1:8765/stream"; url.value = app.s.relayUrl; url.maxLength = 300; url.setAttribute("aria-label", "Relay address");
    var go = h("button", "fl-btn", "Connect"); go.type = "button";
    function connect() { app.s.relayUrl = url.value.trim(); app.save(); app.s.source = "relay"; start(); }
    go.addEventListener("click", connect); url.addEventListener("keydown", function (e) { if (e.key === "Enter") connect(); });
    r.relay = add(h("span", "fl-relay"), url, go);
    var rb = function (t, fn, title) { var b = h("button", "fl-btn ghost", t); b.type = "button"; b.title = title || ""; b.addEventListener("click", fn); return b; };
    var file = document.createElement("input"); file.type = "file"; file.accept = ".json,.ndjson,.jsonl,.txt"; file.hidden = true; file.addEventListener("change", function () { replayFile(file.files[0]); file.value = ""; });
    var rpl = add(h("span", "fl-replaybtns"), h("span", "fl-flabel", "Replay"), rb("This session", replayThisSession, "Replays the data recorded since this page started"), rb("Open file", function () { file.click(); }, "Flow Lab export or a relay --record file"), rb("Sample", replaySample, "A simulated 60-minute session"), rb("Export", exportRecording, "Save this session's recording"), file);
    add(ctl, add(h("div", "fl-group"), h("span", "fl-flabel", "Contract"), sym.el), add(h("div", "fl-group"), h("span", "fl-flabel", "Source"), src.el, r.relay), rpl);
    r.sym = sym; r.src = src; r.url = url;

    r.bar = h("div", "fl-replay"); r.bar.hidden = true;
    r.rpPlay = rb("Pause", function () { if (!app.rp) return; if (app.rp.playing) app.rp.pause(); else app.rp.play(); });
    r.rpSpeed = K.select("Speed", FL.SPEEDS.map(function (s) { return { k: s, t: s === "max" ? "Max" : s + "x" }; }), 1, function (v) { if (app.rp) app.rp.setSpeed(v === "max" ? "max" : Number(v)); });
    r.rpSlider = document.createElement("input"); r.rpSlider.type = "range"; r.rpSlider.min = 0; r.rpSlider.max = 1000; r.rpSlider.value = 0; r.rpSlider.className = "fl-slider"; r.rpSlider.setAttribute("aria-label", "Replay position");
    r.rpSlider.addEventListener("input", function () { if (app.rp) app.rp.seek(app.rp.start + (app.rp.end - app.rp.start) * Number(r.rpSlider.value) / 1000); });
    r.rpTime = h("span", "fl-rptime mono", "");
    add(r.bar, r.rpPlay, rb("-5m", function () { if (app.rp) app.rp.jump(-300000); }), rb("-1m", function () { if (app.rp) app.rp.jump(-60000); }), rb("+1m", function () { if (app.rp) app.rp.jump(60000); }), rb("+5m", function () { if (app.rp) app.rp.jump(300000); }), r.rpSpeed.el, r.rpSlider, r.rpTime, rb("Exit replay", function () { exitReplay(); }));

    var strip = h("div", "fl-strip");
    [["inst", "Instrument"], ["last", "Last"], ["bidask", "Bid / Ask"], ["delta", "Session delta"], ["cvd", "Session CVD"], ["vol", "Session volume"], ["depth", "Depth (5 lvls)"], ["act", "Activity"], ["alerts", "Active alerts"]].forEach(function (x) {
      var t = h("div", "fl-tile"), v = h("div", "v mono", "--"); add(t, h("div", "k", x[1]), v); r.tiles[x[0]] = v; add(strip, t);
    });
    r.alertsLine = h("div", "fl-alertline"); r.cap = h("p", "fl-capnote"); r.msg = h("p", "fl-msg"); r.msg.setAttribute("role", "status");
    r.body = h("div", "fl-body");
    var foot = buildFoot(r);
    add(sec, head, ctl, r.bar, r.msg, strip, r.alertsLine, r.cap, m.combined ? foot : r.body, m.combined ? r.body : foot);
    return r;
  }

  /* ---------- Signals / backtest / alerts panel ---------- */
  function buildFoot(r) {
    var foot = h("section", "fl-foot"), tabs = h("div", "fl-tabs");
    var seg = K.seg([{ k: "signals", t: "Signals" }, { k: "backtest", t: "Backtest" }, { k: "alerts", t: "Alerts" }], "signals", function (k) { r.tab = k; seg.set(k); ["signals", "backtest", "alerts"].forEach(function (x) { r.panes[x].hidden = x !== k; }); r.foot.sig = ""; }, "Panel");
    add(tabs, seg.el, h("span", "fl-disc", DISCLOSURE));
    r.panes = { signals: h("div", "fl-pane"), backtest: h("div", "fl-pane"), alerts: h("div", "fl-pane") };
    r.panes.backtest.hidden = r.panes.alerts.hidden = true;
    r.foot = { sig: "" };

    var cfgRow = h("div", "fl-cfg"), enab = h("div", "fl-bar");
    r.sigCheck = {};
    FL.SIG_TYPES.forEach(function (t) {
      var c = K.check(FL.SIG_LABEL[t], true, function (v) { var e = Object.assign({}, app.hub.cfg.sig.enabled); e[t] = v; app.setCfg("sig", { enabled: e }); }, "Weight " + app.hub.cfg.sig.weights[t] + " of 100");
      r.sigCheck[t] = c; add(enab, c.el);
    });
    r.minEv = K.field("Min evidence types", 3, { min: 1, max: 7 }, function (v) { app.setCfg("sig", { minEvidence: v }); });
    r.minScore = K.field("Min score", 55, { min: 1, max: 100 }, function (v) { app.setCfg("sig", { minScore: v }); });
    add(cfgRow, r.minEv.el, r.minScore.el, K.note("A setup needs several kinds of evidence together. Switch a condition off and it no longer counts."));
    r.sigList = h("div", "fl-setups");
    r.decide = FL.decisionUI(app);
    add(r.panes.signals, r.decide.el, h("h3", "", "Setups"), enab, cfgRow, r.sigList);

    var btRow = h("div", "fl-cfg"), runBtn = h("button", "fl-btn", "Backtest the recording"); runBtn.type = "button"; runBtn.addEventListener("click", runBacktest);
    var clr = h("button", "fl-btn ghost", "Clear saved results"); clr.type = "button"; clr.addEventListener("click", function () { try { localStorage.removeItem(RESULTS); } catch (e) { /* nothing */ } r.foot.sig = ""; });
    var scope = K.seg([{ k: "session", t: "This session" }, { k: "saved", t: "Saved results" }, { k: "run", t: "Backtest run" }], "session", function (k) { r.btScope = k; scope.set(k); r.foot.sig = ""; }, "Scope"); r.btScope = "session";
    var comm = K.field("Commission $ / round trip", app.s.commission, { min: 0, max: 100, step: 0.1, title: "Per CME contract. Binance perpetuals use a 0.1% round-trip taker fee instead." }, function (v) { app.s.commission = v; app.save(); r.foot.tiles = ""; });
    var slip = K.field("Exit slippage (ticks)", app.s.exitSlip, { min: 0, max: 100, title: "Entry already includes the signal engine's 1 tick" }, function (v) { app.s.exitSlip = v; app.save(); r.foot.tiles = ""; });
    add(btRow, scope.el, runBtn, clr, comm.el, slip.el);
    r.btNote = K.note(""); r.btValid = K.note(""); r.btTiles = h("div", "fl-tiles");
    var mk = function (t) { return K.table(t, "No closed setups yet."); };
    r.btSym = mk([{ t: "Instrument" }, { t: "Setups", cls: "r" }, { t: "Win %", cls: "r" }, { t: "Avg win", cls: "r" }, { t: "Avg loss", cls: "r" }, { t: "Total", cls: "r" }, { t: "Max DD", cls: "r" }]);
    r.btSes = mk([{ t: "Session" }, { t: "Setups", cls: "r" }, { t: "Win %", cls: "r" }, { t: "Avg win", cls: "r" }, { t: "Avg loss", cls: "r" }, { t: "Total", cls: "r" }, { t: "Max DD", cls: "r" }]);
    r.btSet = mk([{ t: "Setup type" }, { t: "Setups", cls: "r" }, { t: "Win %", cls: "r" }, { t: "Avg win", cls: "r" }, { t: "Avg loss", cls: "r" }, { t: "Total", cls: "r" }, { t: "Max DD", cls: "r" }]);
    r.btDir = mk([{ t: "Direction" }, { t: "Setups", cls: "r" }, { t: "Win %", cls: "r" }, { t: "Avg win", cls: "r" }, { t: "Avg loss", cls: "r" }, { t: "Total", cls: "r" }, { t: "Max DD", cls: "r" }]);
    var three = h("div", "fl-three"); add(three, add(h("div"), h("h3", "", "Long vs short"), r.btDir.el), add(h("div"), h("h3", "", "By instrument"), r.btSym.el), add(h("div"), h("h3", "", "By session"), r.btSes.el), add(h("div"), h("h3", "", "By setup type"), r.btSet.el));
    add(r.panes.backtest, btRow, r.btNote, r.btValid, r.btTiles, three);

    r.alTable = K.table([{ t: "Time" }, { t: "Module" }, { t: "Alert" }, { t: "Bias" }, { t: "What it means / what to wait for" }], "No alerts yet.");
    add(r.panes.alerts, r.alTable.el);
    add(foot, tabs, r.panes.signals, r.panes.backtest, r.panes.alerts);
    return foot;
  }

  /* Commission plus exit slippage for one contract (or one coin/share on Binance). */
  function costFor(s) {
    var sym = FD.SYMBOLS[s.symbol], slip = app.s.exitSlip * (sym ? sym.tickValue : 0);
    return slip + (sym && sym.crypto ? 0.001 * (s.price || sym.base) : app.s.commission);
  }

  function perfRows(list) { return list.map(function (m) { return [m.key, String(m.closed), m.winPct + "%", K.usd(m.avgWin), K.usd(m.avgLoss), { t: K.usd(m.total), cls: m.total >= 0 ? "pos" : "neg" }, K.usd(m.maxDD)]; }); }

  function refreshFoot(r, hub) {
    var c = hub.cfg.sig;
    FL.SIG_TYPES.forEach(function (t) { r.sigCheck[t].input.checked = !!c.enabled[t]; });
    FL.ui.sync(r.minEv, c.minEvidence); FL.ui.sync(r.minScore, c.minScore);
    if (r.tab === "signals") {
      r.decide.update(hub);
      var list = hub.mod.sig.setups.slice(0, 10), sig = hub.symbol + list.map(function (s) { return s.id + s.status; }).join(",") + (hub.mod.sig.last ? JSON.stringify(hub.mod.sig.last) : "");
      if (sig !== r.foot.sig) {
        r.foot.sig = sig; K.clear(r.sigList);
        var last = hub.mod.sig.last, ev = Math.max(hub.stats.trades, 0);
        add(r.sigList, h("p", "fl-note", ev < 300 ? "Collecting data: setups start after 300 trades (" + ev + " so far)." : "Current evidence score: LONG " + (last && last.LONG ? last.LONG.score + " (" + last.LONG.types.length + " types)" : "-") + ", SHORT " + (last && last.SHORT ? last.SHORT.score + " (" + last.SHORT.types.length + " types)" : "-") + ". A setup needs " + c.minEvidence + " types and a score of " + c.minScore + "."));
        if (!list.length) add(r.sigList, h("p", "fl-empty", "No setups yet. A setup requires several modules to agree; one indicator on its own never produces one."));
        list.forEach(function (s) { add(r.sigList, setupCard(hub, s)); });
      }
    } else if (r.tab === "alerts") {
      r.alTable.set(hub.alerts.slice(0, 60).map(function (a) { var x = FL.explain.stale(hub, { replay: !!app.rp, source: app.s.source, state: app.fs.state, now: Date.now() }) ? null : FL.explain.forAlert(hub, a); return { cls: a.side === "buy" ? "rowpos" : a.side === "sell" ? "rowneg" : "", cells: [K.time(a.ts), a.module, a.text, x ? x.bias : "-", x ? x.action + ". " + x.meaning + " " + x.confirm : "-"] }; }));
    } else if (r.tab === "backtest") {
      var data = r.btScope === "saved" ? readResults() : r.btScope === "run" ? (app.bt ? app.bt.setups : []) : hub.mod.sig.setups, costs = { costFor: costFor }, perf = FL.sig.performance(data, costs), m = perf.all;
      r.btValid.textContent = ["LONG", "SHORT"].map(function (dir) { var v = FL.sig.validated(readResults(), hub.symbol, dir, costs); return hub.symbol + " " + dir + ": " + (v.ok ? "measured win rate " + v.winPct + "% (95% range " + v.lo + "-" + v.hi + "%) over " + v.n + " live setups, expectancy " + K.usd(v.expectancy) + " after costs" : "no win probability yet, " + v.n + " of " + v.need + " live setups recorded"); }).join(". ") + ". Changing rule settings makes older results less comparable.";
      r.btNote.textContent = r.btScope === "run" ? (app.bt ? "Backtest of " + app.bt.symbol + ": " + app.bt.events.toLocaleString("en-US") + " events over " + K.dur(app.bt.span) + " (" + app.bt.mode + " data). Every rule only saw data up to the moment of each signal." : "Press Backtest the recording to run every rule over the recorded data.")
        : r.btScope === "saved" ? "Closed setups saved in this browser from past sessions (live and simulated are not separated by instrument here: check the Data column of each run)." : "Setups from the data this screen is showing, including replays.";
      var tiles = [["Setups", m.closed + (m.open ? " (+" + m.open + " open)" : "")], ["Win rate", m.winPct + "%"], ["Average win", K.usd(m.avgWin)], ["Average loss", K.usd(m.avgLoss)], ["Expectancy / trade", K.usd(m.expectancy)], ["Average R (before costs)", m.avgR.toFixed(2)], ["Max drawdown", K.usd(m.maxDD)], ["Profit factor", m.profitFactor == null ? "--" : m.profitFactor.toFixed(2)], ["Avg time in trade", m.closed ? K.dur(m.avgMs) : "--"]];
      var tsig = JSON.stringify(tiles);
      if (tsig !== r.foot.tiles) { r.foot.tiles = tsig; K.clear(r.btTiles); tiles.forEach(function (t) { add(r.btTiles, add(h("div", "fl-tile"), h("div", "k", t[0]), h("div", "v mono", t[1]))); }); }
      r.btDir.set(perfRows(perf.byDir)); r.btSym.set(perfRows(perf.bySymbol)); r.btSes.set(perfRows(perf.bySession)); r.btSet.set(perfRows(perf.bySetup));
    }
  }

  function setupCard(hub, s) {
    var card = h("article", "fl-setup " + (s.dir === "LONG" ? "long" : "short") + (s.status === "closed" ? " done" : "")), top = h("div", "fl-setuptop");
    add(top, h("span", "fl-dir " + (s.dir === "LONG" ? "pos" : "neg"), s.dir), h("span", "mono", "@ " + s.price.toFixed(2)), h("span", "fl-chip", s.setupType.toUpperCase()), h("span", "fl-chip", "TF " + s.timeframe), h("span", "mono fl-score", "score " + s.score + "/100"), h("span", "fl-chip " + (/^Confirmed/.test(s.confirmation) ? "pos" : /^Conflict/.test(s.confirmation) ? "warn" : ""), s.confirmation), h("span", "fl-time", K.time(s.ts)));
    var lines = h("div", "fl-setupgrid");
    function kv(k, v, cls) { add(lines, add(h("div", "fl-kv"), h("span", "k", k), h("span", "v mono " + (cls || ""), v))); }
    kv("Invalidation", s.invalidation.toFixed(2)); kv("Stop", s.stopPoints.toFixed(2) + " pts / " + K.usd(FL.dollars(hub, s.stopTicks)) + " per contract");
    s.targets.forEach(function (t, i) { kv("Target " + (i + 1), (t.tick * hub.tick).toFixed(2) + " (" + t.name + ", " + t.r + "R)"); });
    kv("Risk / reward", "1 : " + s.rr);
    if (s.outcome) kv("Result", s.outcome.why + ": " + K.signed(s.outcome.ticks) + " ticks, " + K.usd(s.outcome.usd) + ", " + s.outcome.r + "R in " + K.dur(s.outcome.durationMs), s.outcome.win ? "pos" : "neg"); else kv("Status", "active", "warnt");
    var ev = h("ul", "fl-evlist"); s.evidence.forEach(function (e) { add(ev, h("li", "", e.label + ": " + e.text)); });
    add(card, top, lines, ev);
    return card;
  }

  /* ---------- Refresh ---------- */
  function refreshShell(r, hub) {
    var b = BADGE[app.fs.state] || BADGE.idle, replay = !!app.rp, closed = app.s.source === "relay" && marketClosed(Date.now());
    var label = replay ? "REPLAY" : app.mock ? "MOCK" : b[0], cls = replay ? "replay" : app.mock ? "sim" : b[1];
    r.badge.textContent = label; r.badge.className = "fl-badge " + cls;
    r.clock.textContent = "ET " + FL.et.clock(clock(), true);
    r.status.textContent = replay ? app.rp.hub.sourceLabel + (app.rp.playing ? "" : " (paused)") : app.mock ? "Relay is sending synthetic MOCK data" : closed && app.fs.state !== "live" ? "CME market closed" : app.fs.text + (app.notice && app.s.source !== "sim" ? " - " + app.notice : "");
    r.relay.hidden = app.s.source !== "relay"; r.sym.set(app.s.symbol); r.src.set(app.s.source);
    r.bar.hidden = !replay;
    if (replay) {
      var rp = app.rp; r.rpPlay.textContent = rp.playing ? "Pause" : rp.ended ? "Restart" : "Play";
      if (document.activeElement !== r.rpSlider) r.rpSlider.value = Math.round(rp.progress() * 1000);
      r.rpTime.textContent = FL.et.clock(rp.clock, true) + " / " + FL.et.clock(rp.end, true) + " ET";
    }
    r.msg.textContent = app.msg || app.saveErr || ""; r.msg.hidden = !r.msg.textContent;

    var t = r.tiles, st = hub.session, tick = hub.tick, snap = FL.tape.snapshot(hub, clock());
    t.inst.textContent = hub.symbol + " " + FD.SYMBOLS[hub.symbol].name.replace("Micro E-mini ", "Micro ").replace("E-mini ", "");
    t.last.textContent = hub.last != null ? hub.last.toFixed(2) : "--"; t.last.className = "v mono " + (hub.lastSide === "sell" ? "neg" : hub.lastSide === "buy" ? "pos" : "");
    t.bidask.textContent = hub.bid != null && hub.ask != null ? hub.bid.toFixed(2) + " / " + hub.ask.toFixed(2) : "no depth";
    t.delta.textContent = FL.szs(hub, st.delta); t.delta.className = "v mono " + (st.delta > 0 ? "pos" : st.delta < 0 ? "neg" : "");
    t.cvd.textContent = FL.szs(hub, st.cvd) + (st.partial ? " *" : ""); t.cvd.title = st.partial ? "* Counted from the first trade this page received, not from the 18:00 ET session start" : ""; t.cvd.className = t.delta.className;
    t.vol.textContent = FL.sz(hub, st.vol);
    var bs = 0, as = 0; if (hub.book) { hub.book.bids.slice(0, 5).forEach(function (x) { bs += x.size; }); hub.book.asks.slice(0, 5).forEach(function (x) { as += x.size; }); }
    t.depth.textContent = hub.book ? FL.sz(hub, bs) + " / " + FL.sz(hub, as) : "none";
    t.act.textContent = snap.speed + " " + snap.tps5.toFixed(1) + "/s"; t.alerts.textContent = String(hub.alerts.filter(function (a) { return clock() - a.ts < 300000; }).length);
    K.clear(r.alertsLine);
    hub.alerts.slice(0, 3).forEach(function (a) { add(r.alertsLine, h("span", "fl-chip " + (a.side === "buy" ? "pos" : a.side === "sell" ? "neg" : ""), K.time(a.ts) + " " + a.text)); });
    var inf = hub.stats.trades ? Math.round(100 * hub.stats.inferred / hub.stats.trades) : 0;
    r.cap.textContent = (hub.mode === "sim" || replay && hub.sourceLabel.indexOf("simulated") >= 0 ? "SIMULATED data, not a market feed. " : "") + "Aggressor side: " + (hub.stats.trades ? (inf < 5 ? "from the venue" : inf + "% inferred from the quote") : "waiting") + ". Depth: " + (hub.caps.book ? "MBP aggregated levels (individual orders not available, so iceberg = candidate)" : "none") + ". Timestamps: " + (hub.mode === "live" ? "exchange time from " + (hub.sourceLabel === "Binance Futures" ? "Binance" : "the relay") : "simulator clock") + ". Dropped: " + hub.stats.dups + " duplicate, " + hub.stats.late + " late, " + hub.stats.invalid + " invalid; " + hub.stats.gaps + " data gap" + (hub.stats.gaps === 1 ? "" : "s") + (hub.sourceLabel === "Binance Futures" ? ". Binance Futures depth is the top 20 aggregated levels, crypto trades 24/7 and sessions roll at 18:00 ET like the CME ones." : ". Live CME data needs a Databento CME Globex MDP 3.0 license through the local relay (README).");
    var errs = Object.keys(hub.errors); if (errs.length) r.cap.textContent += " Module errors: " + errs.map(function (k) { return k + " (" + hub.errors[k].message + ")"; }).join("; ") + ".";
  }

  function activeMod() { var el = document.querySelector(".view.fl.active"); if (!el) return null; var v = el.getAttribute("data-view"); return MODS.filter(function (m) { return m.view === v; })[0] || null; }

  /* Full screen for a screen or a single module cell. Hidden where the browser has no Fullscreen API. */
  function fsButton(el, label) {
    var b = h("button", "fl-btn ghost fl-fs", "Full screen"); b.type = "button"; b.title = "Full screen for " + label + " (Esc to leave)";
    function setOn(on) { el.classList.toggle("fl-is-fs", on); b.textContent = on ? "Exit full screen" : "Full screen"; b.setAttribute("aria-pressed", String(on)); }
    function leave() { if (document.fullscreenElement === el && document.exitFullscreen) document.exitFullscreen(); setOn(false); }
    b.addEventListener("click", function () {
      if (el.classList.contains("fl-is-fs")) { leave(); return; }
      setOn(true); /* fills the window even where the browser refuses real full screen (embedded panes) */
      if (el.requestFullscreen) { var p = el.requestFullscreen(); if (p && p.catch) p.catch(function () { /* window-filling mode stays */ }); }
    });
    document.addEventListener("fullscreenchange", function () { if (!document.fullscreenElement && el.classList.contains("fl-is-fs") && el.getAttribute("data-fsnative") === "1") { el.removeAttribute("data-fsnative"); setOn(false); } else if (document.fullscreenElement === el) el.setAttribute("data-fsnative", "1"); });
    document.addEventListener("keydown", function (e) { if (e.key === "Escape" && el.classList.contains("fl-is-fs")) leave(); });
    return b;
  }

  function buildCombined(r) {
    var ctrls = [];
    var bar = h("div", "fl-modbar"), grid = h("div", "fl-all"), live = {};
    add(bar, h("span", "fl-flabel", "Modules"));
    MODS.filter(function (x) { return !x.combined; }).forEach(function (x) {
      var cell = h("section", "fl-cell"), head = h("div", "fl-cellhead"), inner = h("div", "fl-cellbody"), short = x.title.split(" ")[0];
      cell.setAttribute("aria-label", x.title);
      add(head, h("h2", "", x.title), fsButton(cell, x.title)); add(cell, head, inner); add(grid, cell);
      var ctrl = FL.ui.mods[x.id](app, inner), on = app.s.hide.indexOf(x.id) < 0;
      live[x.id] = on; cell.hidden = !on; ctrls.push({ id: x.id, c: ctrl });
      var chk = K.check(short, on, function (v) {
        live[x.id] = v; cell.hidden = !v;
        app.s.hide = Object.keys(live).filter(function (k) { return !live[k]; }); app.save();
      }, "Show or hide " + x.title);
      add(bar, chk.el);
    });
    add(r.body, bar, grid);
    return {
      update: function (hub, now) { ctrls.forEach(function (o) { if (live[o.id]) o.c.update(hub, now); }); },
      draw: function (hub, pal) { ctrls.forEach(function (o) { if (live[o.id]) o.c.draw(hub, pal); }); }
    };
  }

  function ensureBuilt(m) {
    if (app.built[m.id]) return;
    var r = buildShell(m); app.refs[m.id] = r;
    r.ctrl = m.combined ? buildCombined(r) : FL.ui.mods[m.id](app, r.body);
    app.built[m.id] = true;
  }

  function frame(now) {
    requestAnimationFrame(frame);
    var m = activeMod();
    if (!m) return;
    if (!app.started) { app.started = true; start(); }
    if (!app.hub) return;
    if (app.rp) { app.rp.step(Math.min(100, now - (app.lastStep || now))); app.hub = app.rp.hub; }
    app.lastStep = now;
    ensureBuilt(m);
    var r = app.refs[m.id], hub = app.hub;
    if (now - app.lastUpdate >= UPDATE_MS) {
      app.lastUpdate = now;
      refreshShell(r, hub); r.ctrl.update(hub, clock()); refreshFoot(r, hub); persistResults();
      if (now - app.lastSave > SAVE_MS) { app.lastSave = now; saveDays(); }
    }
    if (now - app.lastFrame >= MIN_FRAME_MS) {
      app.lastFrame = now;
      app.pal = FD.render.palette(r.sec);
      r.ctrl.draw(hub, app.pal);
    }
  }

  setInterval(function () { if (app.liveHub && !document.hidden) FL.tick(app.liveHub, liveNow()); }, TICK_MS);
  requestAnimationFrame(frame);
})(globalThis);
