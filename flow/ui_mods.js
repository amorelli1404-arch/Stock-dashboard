/* Flow Lab screens: one builder per module. Each returns { draw(hub, pal), update(hub) }: draw repaints canvases (about 15 times a second
 * while visible), update refreshes tables and text (4 times a second) and skips DOM work when nothing changed. */
(function (g) {
  "use strict";
  var FL = g.FL, FD = g.FD;
  if (!FL || !FL.kit) return;
  var K = FL.kit, h = K.h, add = K.add;
  FL.ui = FL.ui || { mods: {} };

  function dirCell(d, hint) { return { t: d === "LONG" ? "LONG" : "SHORT", cls: d === "LONG" ? "pos" : "neg", title: hint }; }
  function grid(cls) { return h("div", "fl-grid " + cls); }
  function cfgRow() { return h("div", "fl-cfg"); }

  /* ---------- 1. Absorption & exhaustion ---------- */
  FL.ui.mods.abs = function (app, host) {
    var left = h("div", "fl-col"), right = h("div", "fl-col"), g1 = grid("fl-g-main");
    var ladderP = K.panel("Price ladder", "last 45 s of executions"), ladder = K.canvas("fl-cv fl-cv-ladder", "Absorption price ladder");
    var histP = K.panel("Absorption history", "last 30 min"), hist = K.canvas("fl-cv fl-cv-hist", "Absorption and exhaustion markers over price");
    add(ladderP.body, ladder); add(histP.body, hist); add(left, ladderP.el, histP.el);
    var cfgP = K.panel("Detection settings"), row = cfgRow(), a = function () { return app.hub.cfg.abs; };
    var minVol = K.field("Min volume at a price", a().minVol, { min: 1, title: "Executed contracts at one price inside the window before it counts" }, function (v) { app.setCfg("abs", { minVol: v }); });
    var sens = K.seg([1, 2, 3, 4, 5].map(function (n) { return { k: n, t: String(n) }; }), a().sens, function (k) { app.setCfg("abs", { sens: k }); sens.set(k); }, "Sensitivity");
    var win = K.field("Window (s)", a().windowMs / 1000, { min: 10, max: 300 }, function (v) { app.setCfg("abs", { windowMs: v * 1000 }); });
    var rep = K.field("Min executions", a().minRepeats, { min: 1 }, function (v) { app.setCfg("abs", { minRepeats: v }); });
    var alertAt = K.field("Alert at confidence", a().alertConf, { min: 1, max: 100, title: "Raises a shared alert when confidence reaches this" }, function (v) { app.setCfg("abs", { alertConf: v }); });
    add(row, minVol.el, win.el, rep.el, alertAt.el, add(h("div", "fl-field"), h("span", "fl-flabel", "Sensitivity"), sens.el));
    add(cfgP.body, row, K.note("Green = aggressive selling absorbed by resting bids (LONG bias). Red = aggressive buying absorbed by resting offers (SHORT bias). Confidence is a transparent score, not a probability."));
    var revEl = h("div", "fl-chips"), evP = K.panel("Detections", "newest first");
    var tbl = K.table([{ t: "Time" }, { t: "Price", cls: "r" }, { t: "Signal" }, { t: "Buy", cls: "r" }, { t: "Sell", cls: "r" }, { t: "Delta", cls: "r" }, { t: "Total", cls: "r" }, { t: "Exec", cls: "r" }, { t: "Intens.", cls: "r" }, { t: "Conf.", cls: "r" }], "No absorption or exhaustion detected yet.");
    add(evP.body, revEl, tbl.el); add(right, cfgP.el, evP.el); add(g1, left, right); add(host, g1);
    return {
      draw: function (hub, pal) { FL.render.drawLadder(ladder, hub, pal); FL.render.drawAbsHistory(hist, hub, pal); },
      update: function (hub) {
        var c = hub.cfg.abs;
        FL.ui.sync(minVol, c.minVol); FL.ui.sync(win, c.windowMs / 1000); FL.ui.sync(rep, c.minRepeats); FL.ui.sync(alertAt, c.alertConf); sens.set(c.sens);
        K.clear(revEl);
        FL.abs.reversals(hub).slice(0, 3).forEach(function (r) { add(revEl, h("span", "fl-chip " + (r.dir === "LONG" ? "pos" : "neg"), "Reversal watch " + r.dir + " near " + FL.fmtPx(hub, r.tick) + " (" + r.conf + ")")); });
        hub.mod.abs.exhaust.forEach(function (x) { add(revEl, h("span", "fl-chip warn", (x.dir === "SHORT" ? "Buying" : "Selling") + " exhaustion building")); });
        tbl.set(hub.mod.abs.events.slice(0, 40).map(function (e) {
          return { cls: e.dir === "LONG" ? "rowpos" : "rowneg", cells: [K.time(e.ts), FL.fmtPx(hub, e.tick), dirCell(e.dir, (e.kind === "exhaustion" ? "Exhaustion: " : "Absorption: ") + e.evidence.join("; ")), FL.sz(hub, e.buyVol), FL.sz(hub, e.sellVol), FL.szs(hub, e.delta), FL.sz(hub, e.vol), e.kind === "exhaustion" ? "-" : String(e.n), String(e.intensity), String(e.conf)] };
        }));
      }
    };
  };

  /* ---------- 2. Liquidity intelligence ---------- */
  FL.ui.mods.liq = function (app, host) {
    var left = h("div", "fl-col"), right = h("div", "fl-col"), g1 = grid("fl-g-main");
    var hmP = K.panel("Liquidity heatmap", "bright = more resting size; amber line = large level"), hm = K.canvas("fl-cv fl-cv-heat", "Order book liquidity heatmap");
    add(hmP.body, hm, K.note("Markers: ring = iceberg candidate (level refilled after trades), x = liquidity pulled, square = sudden increase. Right edge shows the current book."));
    var banner = h("div", "fl-banner"); add(left, banner, hmP.el);
    var cfgP = K.panel("Settings"), row = cfgRow(), c0 = app.hub.cfg.liq;
    var large = K.field("Large level (contracts)", c0.large, { min: 1 }, function (v) { app.setCfg("liq", { large: v }); });
    var jump = K.field("Sudden increase", c0.jump, { min: 1 }, function (v) { app.setCfg("liq", { jump: v }); });
    var minRep = K.field("Refills for candidate", c0.minReplenish, { min: 1 }, function (v) { app.setCfg("liq", { minReplenish: v }); });
    var persist = K.field("Persistence (s)", c0.persistMs / 1000, { min: 1 }, function (v) { app.setCfg("liq", { persistMs: v * 1000 }); });
    add(row, large.el, jump.el, minRep.el, persist.el); add(cfgP.body, row);
    var lvP = K.panel("Resting liquidity", "largest levels"), lv = K.table([{ t: "Price", cls: "r" }, { t: "Side" }, { t: "Size", cls: "r" }, { t: "Change", cls: "r" }, { t: "Refills", cls: "r" }, { t: "Executed", cls: "r" }, { t: "Est. hidden", cls: "r" }, { t: "Persist", cls: "r" }, { t: "Status" }], "No large resting levels.");
    add(lvP.body, lv.el);
    var alP = K.panel("Liquidity events", "newest first"), al = K.table([{ t: "Time" }, { t: "Event" }, { t: "Price", cls: "r" }, { t: "Detail" }], "No events yet.");
    add(alP.body, al.el); add(right, cfgP.el, lvP.el, alP.el); add(g1, left, right); add(host, g1);
    var NAME = { iceberg: "Iceberg cand.", pull: "Pulled", increase: "Increase", spoof: "Spoof pattern?" };
    return {
      draw: function (hub, pal) { FL.render.drawHeatmap(hm, hub, pal); },
      update: function (hub) {
        var c = hub.cfg.liq; FL.ui.sync(large, c.large); FL.ui.sync(jump, c.jump); FL.ui.sync(minRep, c.minReplenish); FL.ui.sync(persist, c.persistMs / 1000);
        banner.textContent = hub.caps.book ? "Depth source: " + hub.sourceLabel + " - " + hub.caps.depth.toUpperCase() + " (aggregated size per price). Individual orders are not visible, so refilling levels are labelled iceberg candidates and pulled size is labelled a possible spoofing pattern, never a confirmed one."
          : "No depth data: this source sends trades only. Heatmap, liquidity tracking and iceberg candidates need order-book depth (the Databento relay sends MBP-10). Nothing is shown rather than made up.";
        banner.className = "fl-banner" + (hub.caps.book ? "" : " warn");
        lv.set(FL.liq.table(hub).slice(0, 14).map(function (r) {
          return { cls: r.side === "bid" ? "rowpos" : "rowneg", cells: [FL.fmtPx(hub, r.tick), r.side.toUpperCase(), FL.sz(hub, r.size), FL.szs(hub, r.delta), String(r.replenish), FL.sz(hub, r.executed), r.candidate && r.hidden ? "~" + FL.sz(hub, r.hidden) + "+" : "-", r.persistMs ? K.dur(r.persistMs) : "-", r.candidate ? { t: FL.liq.iceLabel(hub), cls: "warnt" } : r.status] };
        }));
        al.set(hub.mod.liq.alerts.slice(0, 30).map(function (a) { return [K.time(a.ts), { t: NAME[a.type] || a.type, cls: a.type === "iceberg" || a.type === "spoof" ? "warnt" : "" }, FL.fmtPx(hub, a.tick), { t: a.text.length > 70 ? a.text.slice(0, 68) + "…" : a.text, title: a.text }]; }));
      }
    };
  };

  /* ---------- 3. Advanced CVD ---------- */
  FL.ui.mods.cvd = function (app, host) {
    var top = h("div", "fl-bar"), chartP = K.panel("Price and cumulative delta", "divergence lines: solid = regular, dashed = hidden"), cv = K.canvas("fl-cv fl-cv-cvd", "Price and CVD chart with divergences");
    var tfSeg = K.seg(FL.CVD_TFS.map(function (t) { return { k: t, t: t === "session" ? "Session" : t }; }), app.s.cvdTf, function (k) { app.s.cvdTf = k; app.save(); tfSeg.set(k); }, "Timeframe");
    var c0 = app.hub.cfg.cvd, hidden = K.check("Hidden divergence", c0.hidden, function (v) { app.setCfg("cvd", { hidden: v }); });
    var pivot = K.field("Pivot bars", c0.pivot, { min: 1, max: 6, title: "Bars that must close after a swing before it is used" }, function (v) { app.setCfg("cvd", { pivot: v }); });
    var minBars = K.field("Min closed bars", c0.minBars, { min: 6, title: "Fewer closed bars than this and no signal is generated" }, function (v) { app.setCfg("cvd", { minBars: v }); });
    var strength = K.field("Alert strength", c0.alertStrength, { min: 1, max: 100 }, function (v) { app.setCfg("cvd", { alertStrength: v }); });
    add(top, add(h("div", "fl-field"), h("span", "fl-flabel", "Timeframe"), tfSeg.el), pivot.el, minBars.el, strength.el, hidden.el);
    var chips = h("div", "fl-chips"); add(chartP.body, cv, chips, K.note("Signals use confirmed swings only, so they appear a few bars after the swing and never repaint. Absorption of the same direction at the swing adds 10 to strength; a key level within 3 ticks adds 5."));
    var evP = K.panel("Divergences", "all timeframes"), tbl = K.table([{ t: "Confirmed" }, { t: "TF" }, { t: "Type" }, { t: "Signal" }, { t: "Price", cls: "r" }, { t: "Strength", cls: "r" }, { t: "Duration", cls: "r" }, { t: "Bars", cls: "r" }, { t: "Confluence" }], "No divergence detected yet.");
    add(evP.body, tbl.el);
    var g1 = grid("fl-g-stack"); add(g1, top, chartP.el, evP.el); add(host, g1);
    return {
      draw: function (hub, pal) { FL.render.drawCvdChart(cv, hub, app.s.cvdTf, pal); },
      update: function (hub) {
        var c = hub.cfg.cvd; tfSeg.set(app.s.cvdTf); FL.ui.sync(pivot, c.pivot); FL.ui.sync(minBars, c.minBars); FL.ui.sync(strength, c.alertStrength); hidden.input.checked = c.hidden;
        K.clear(chips);
        FL.CVD_TFS.forEach(function (tf) { var s = hub.mod.cvd.status[tf]; add(chips, h("span", "fl-chip " + (s && s.ok ? "pos" : "warn"), (tf === "session" ? "Session" : tf) + ": " + (s ? (s.ok ? s.have + " bars, " + s.pivots + " swings" : s.reason) : "waiting"))); });
        tbl.set(hub.mod.cvd.events.slice(0, 40).map(function (e) {
          return { cls: e.dir === "LONG" ? "rowpos" : "rowneg", cells: [K.time(e.ts), e.tf === "session" ? "Sess" : e.tf, e.type, dirCell(e.dir), FL.fmtPx(hub, e.tick2), String(e.strength), K.dur(e.durationMs), String(e.bars), (e.absorbed ? "absorption " : "") + (e.nearLevel ? "@" + e.nearLevel : "") || "-"] };
        }));
      }
    };
  };

  /* ---------- 4. Tape intelligence ---------- */
  FL.ui.mods.tape = function (app, host) {
    var left = h("div", "fl-col"), right = h("div", "fl-col"), g1 = grid("fl-g-main"), c0 = app.hub.cfg.tape;
    var tsP = K.panel("Time & Sales", "newest first"), ctl = cfgRow();
    var rowsSel = K.select("Rows", [25, 50, 100, 200].map(function (n) { return { k: n, t: String(n) }; }), app.s.tapeRows, function (v) { app.s.tapeRows = Number(v); app.save(); });
    var minSize = K.field("Min size", app.s.tapeMin, { min: 0 }, function (v) { app.s.tapeMin = v; app.save(); });
    add(ctl, rowsSel.el, minSize.el);
    var ts = K.table([{ t: "Time" }, { t: "Price", cls: "r" }, { t: "Size", cls: "r" }, { t: "Side" }, { t: "Flag" }], "Waiting for trades.");
    add(tsP.body, ctl, ts.el); add(left, tsP.el);
    var spP = K.panel("Tape speed and pressure"), tiles = h("div", "fl-tiles"), T = {};
    [["tps1", "Trades / s"], ["tps5", "Trades / s (5s avg)"], ["vps5", "Contracts / s (5s avg)"], ["speed", "Tape speed"]].forEach(function (x) { var t = h("div", "fl-tile"); T[x[0]] = h("div", "v mono", "--"); add(t, h("div", "k", x[1]), T[x[0]]); add(tiles, t); });
    var meter = h("div", "fl-meter"), mb = h("div", "mb"), ms = h("div", "ms"), mt = h("div", "fl-metert", "Pressure --"); add(meter, mb, ms);
    var m60 = h("div", "fl-meter thin"), mb6 = h("div", "mb"), ms6 = h("div", "ms"); add(m60, mb6, ms6);
    add(spP.body, tiles, h("div", "fl-mlabel", "BUY / SELL PRESSURE (last 5 s)"), meter, mt, h("div", "fl-mlabel", "last 60 s"), m60);
    var cfgP = K.panel("Detection settings"), row = cfgRow();
    var large = K.field("Large print", c0.large, { min: 1 }, function (v) { app.setCfg("tape", { large: v }); });
    var burst = K.field("Burst (5 s volume)", c0.burstMin, { min: 1 }, function (v) { app.setCfg("tape", { burstMin: v }); });
    var sweepL = K.field("Sweep levels", c0.sweepLevels, { min: 2 }, function (v) { app.setCfg("tape", { sweepLevels: v }); });
    var sweepV = K.field("Sweep min size", c0.sweepMin, { min: 1 }, function (v) { app.setCfg("tape", { sweepMin: v }); });
    add(row, large.el, burst.el, sweepL.el, sweepV.el); add(cfgP.body, row, K.note("A sweep is one aggressor printing at several prices within a few milliseconds. It relies on exchange timestamps."));
    var evP = K.panel("Tape events"), et = K.table([{ t: "Time" }, { t: "Event" }, { t: "Side" }, { t: "Price", cls: "r" }, { t: "Detail" }], "No tape events yet.");
    add(evP.body, et.el); add(right, spP.el, cfgP.el, evP.el); add(g1, left, right); add(host, g1);
    var NAME = { large: "Large", consecutive: "Consecutive", burst: "Burst", sweep: "Sweep", accel: "Accelerating", exhaust: "Exhaustion?" };
    return {
      draw: function () {},
      update: function (hub, now) {
        var c = hub.cfg.tape, snap = FL.tape.snapshot(hub, now || hub.lastTs);
        FL.ui.sync(large, c.large); FL.ui.sync(burst, c.burstMin); FL.ui.sync(sweepL, c.sweepLevels); FL.ui.sync(sweepV, c.sweepMin);
        T.tps1.textContent = String(snap.tps1); T.tps5.textContent = snap.tps5.toFixed(1); T.vps5.textContent = snap.vps5.toFixed(1); T.speed.textContent = snap.speed;
        var buyPct = Math.round((snap.pressure + 1) * 50); mb.style.width = buyPct + "%"; ms.style.width = (100 - buyPct) + "%";
        mt.textContent = "Pressure " + (snap.pressure > 0 ? "+" : "") + Math.round(snap.pressure * 100) + "  (buy " + snap.buy5 + " / sell " + snap.sell5 + ")"; mt.className = "fl-metert " + (snap.pressure > 0.15 ? "pos" : snap.pressure < -0.15 ? "neg" : "");
        var p6 = Math.round((snap.pressure60 + 1) * 50); mb6.style.width = p6 + "%"; ms6.style.width = (100 - p6) + "%";
        var sweeps = hub.mod.tape.events.filter(function (e) { return e.type === "sweep"; }).slice(0, 10);
        ts.set(FL.tape.rows(hub, { minSize: app.s.tapeMin, count: app.s.tapeRows }).map(function (t) {
          var sw = sweeps.some(function (e) { return e.side === t.side && Math.abs(e.ts - t.ts) <= 20; }), big = t.size >= c.large;
          return { cls: (t.side === "buy" ? "rowpos" : "rowneg") + (big ? " big" : "") + (sw ? " sweep" : ""), cells: [K.time(t.ts) + "." + String(t.ts % 1000).padStart(3, "0"), FL.fmtPx(hub, t.tick), FL.sz(hub, t.size), { t: t.side === "buy" ? "BUY" : "SELL", cls: t.side === "buy" ? "pos" : "neg" }, sw ? "SWEEP" : big ? "LARGE" : t.inferred ? "inf." : ""] };
        }));
        et.set(hub.mod.tape.events.filter(function (e) { return e.type !== "large" || e.size >= c.large * 2; }).slice(0, 30).map(function (e) {
          return { cls: e.side === "buy" ? "rowpos" : "rowneg", cells: [K.time(e.ts), NAME[e.type] || e.type, { t: e.side === "buy" ? "BUY" : "SELL", cls: e.side === "buy" ? "pos" : "neg" }, FL.fmtPx(hub, e.tick), { t: e.text.length > 60 ? e.text.slice(0, 58) + "…" : e.text, title: e.text }] };
        }));
      }
    };
  };

  /* ---------- 5. Market profile ---------- */
  FL.ui.mods.prof = function (app, host) {
    var left = h("div", "fl-col"), right = h("div", "fl-col"), g1 = grid("fl-g-main"), c0 = app.hub.cfg.prof, bar = h("div", "fl-bar");
    var viewSeg = K.seg([{ k: "session", t: "Current" }, { k: "prev", t: "Previous day" }, { k: "week", t: "Week" }, { k: "month", t: "Month" }], c0.view, function (k) { app.setCfg("prof", { view: k }); viewSeg.set(k); }, "Span");
    var sessSeg = K.seg([{ k: "RTH", t: "RTH" }, { k: "ETH", t: "ETH" }, { k: "GLOBEX", t: "Globex" }, { k: "CUSTOM", t: "Custom" }], c0.session, function (k) { app.setCfg("prof", { session: k }); sessSeg.set(k); }, "Session");
    function timeInput(label, key) {
      var f = h("label", "fl-field"), i = document.createElement("input"); i.type = "text"; i.value = c0[key]; i.maxLength = 5; i.size = 5; i.placeholder = "HH:MM";
      i.addEventListener("change", function () { if (/^([01]?\d|2[0-3]):[0-5]\d$/.test(i.value)) { var p = {}; p[key] = i.value; app.setCfg("prof", p); } else i.value = app.hub.cfg.prof[key]; });
      add(f, h("span", "fl-flabel", label), i); return { el: f, input: i };
    }
    var cs = timeInput("Custom start (ET)", "customStart"), ce = timeInput("Custom end (ET)", "customEnd");
    add(bar, add(h("div", "fl-field"), h("span", "fl-flabel", "Span"), viewSeg.el), add(h("div", "fl-field"), h("span", "fl-flabel", "Session"), sessSeg.el), cs.el, ce.el);
    var toggles = h("div", "fl-bar"), show = {};
    [["poc", "POC"], ["va", "VAH / VAL"], ["tpo", "TPO"], ["nodes", "HVN / LVN"], ["prev", "Previous levels"], ["naked", "Naked POCs"], ["singles", "Single prints"], ["poor", "Poor high / low"]].forEach(function (x) {
      var c = K.check(x[1], c0.show[x[0]], function (v) { var s = Object.assign({}, app.hub.cfg.prof.show); s[x[0]] = v; app.setCfg("prof", { show: s }); }); show[x[0]] = c; add(toggles, c.el);
    });
    var chartP = K.panel("Market profile", ""), cv = K.canvas("fl-cv fl-cv-prof", "Market profile with TPO, volume, value area and levels"), srcNote = h("p", "fl-note");
    add(chartP.body, cv, srcNote); add(left, bar, toggles, chartP.el);
    var histP = K.panel("History", "previous sessions"), histRow = cfgRow(), histInfo = h("p", "fl-note");
    var depth = K.select("Simulated days", [5, 10, 21].map(function (n) { return { k: n, t: n + " days" }; }), app.s.histDays, function (v) { app.s.histDays = Number(v); app.save(); });
    var loadBtn = h("button", "fl-btn", "Load simulated history"); loadBtn.type = "button"; loadBtn.addEventListener("click", function () { app.loadSimHistory(); });
    add(histRow, depth.el, loadBtn); add(histP.body, histRow, histInfo);
    var lvP = K.panel("Levels and reaction", "nearest first"), lv = K.table([{ t: "Level" }, { t: "Price", cls: "r" }, { t: "Dist.", cls: "r" }, { t: "Reaction" }], "No levels yet.");
    add(lvP.body, lv.el);
    var cmpP = K.panel("Session comparison"), cmpRel = h("p", "fl-note"), cmp = K.table([{ t: "Date" }, { t: "POC", cls: "r" }, { t: "VAH", cls: "r" }, { t: "VAL", cls: "r" }, { t: "Range", cls: "r" }, { t: "Volume", cls: "r" }, { t: "Delta", cls: "r" }, { t: "Data" }], "Needs at least one session.");
    add(cmpP.body, cmpRel, cmp.el); add(right, histP.el, lvP.el, cmpP.el); add(g1, left, right); add(host, g1);
    var cached = null, cachedKey = "", cachedAt = 0;
    function result(hub) {
      var c = hub.cfg.prof, key = c.view + c.session + c.customStart + c.customEnd + hub.rev + hub.cfgRev + hub.mod.prof.days.size, now = Date.now();
      if (cached && (key === cachedKey || now - cachedAt < 600)) return cached;
      cached = FL.prof.compute(hub, c.view, c.session); cachedKey = key; cachedAt = now;
      return cached;
    }
    return {
      draw: function (hub, pal) { FL.render.drawProfile(cv, hub, result(hub), hub.cfg.prof.show, pal); },
      update: function (hub) {
        var c = hub.cfg.prof, res = result(hub); viewSeg.set(c.view); sessSeg.set(c.session); cs.input.value = c.customStart; ce.input.value = c.customEnd;
        Object.keys(show).forEach(function (k) { show[k].input.checked = !!c.show[k]; });
        var days = Array.from(hub.mod.prof.days.values());
        srcNote.textContent = res.profile ? res.label + ": " + K.num(res.profile.total) + " contracts, " + res.keys.length + " day" + (res.keys.length === 1 ? "" : "s") + (res.sims ? ". Includes SIMULATED history." : "") + (res.profile.multi ? " TPO shown as blocks for multi-day spans." : "") : res.reason;
        histInfo.textContent = days.length + " session day" + (days.length === 1 ? "" : "s") + " in memory (" + days.filter(function (d) { return d.source === "sim"; }).length + " simulated). " + (hub.mode === "sim" ? "Simulated history is generated, not real market data." : "Live history is saved in this browser as sessions complete.");
        loadBtn.hidden = hub.mode !== "sim";
        depth.select.hidden = hub.mode !== "sim"; depth.el.hidden = hub.mode !== "sim";
        var last = hub.lastTick, rx = FL.prof.reactions(hub), byName = {}; rx.forEach(function (r) { byName[r.name] = r; });
        lv.set(FL.keyLevels(hub).filter(function (L) { return last != null; }).sort(function (a, b) { return Math.abs(a.tick - last) - Math.abs(b.tick - last); }).slice(0, 12).map(function (L) { var r = byName[L.name]; return [L.name, FL.fmtPx(hub, L.tick), K.signed(L.tick - last), r ? { t: r.state, cls: /accepted/.test(r.state) ? "warnt" : /rejected/.test(r.state) ? "pos" : "" } : "-"]; }));
        var cm = FL.prof.compare(hub);
        cmpRel.textContent = cm.rel ? "Value is " + cm.rel.value + "; POC moved " + K.signed(cm.rel.pocShift) + " ticks; value overlap " + cm.rel.overlapPct + "%." : "Comparison needs a previous session.";
        cmp.set(cm.rows.map(function (s) { return [s.key.slice(5), FL.fmtPx(hub, s.poc), FL.fmtPx(hub, s.vah), FL.fmtPx(hub, s.val), String(s.hi - s.lo), K.num(s.total), K.signed(s.delta), s.source === "sim" ? { t: "SIM", cls: "warnt" } : "live"]; }));
      }
    };
  };

  /* ---------- 6. Multi-timeframe flow ---------- */
  FL.ui.mods.mtf = function (app, host) {
    var sumP = K.panel("Confirmation summary"), badge = h("div", "fl-mtfbadge", "--"), sumLine = h("p", "fl-note"), conf = h("div", "fl-chips");
    var tbl = K.table([{ t: "Timeframe" }, { t: "Bias" }, { t: "Score", cls: "r" }, { t: "Delta", cls: "r" }, { t: "Buy %", cls: "r" }, { t: "CVD move", cls: "r" }, { t: "Stacks (B/S)", cls: "r" }, { t: "Absorption" }], "Waiting for data.");
    add(sumP.body, badge, sumLine, conf, tbl.el);
    var grid4 = h("div", "fl-g-quad"), panels = {}, views = {}, geos = {};
    FL.TFS.forEach(function (tf) {
      var p = K.panel(tf.key + " footprint", ""), cv = K.canvas("fl-cv fl-cv-fp", tf.key + " footprint"), chip = h("span", "fl-chip", "--");
      p.head.appendChild(chip); add(p.body, cv); add(grid4, p.el);
      panels[tf.key] = { cv: cv, chip: chip }; views[tf.key] = { rowH: 15, colW: tf.key === "5m" ? 76 : 84, off: 0, centerTick: null, hover: null, auto: true };
      cv.addEventListener("mousemove", function (e) { var r = cv.getBoundingClientRect(); app.shared.tick = FL.render.tickAt(geos[tf.key], e.clientY - r.top); });
      cv.addEventListener("mouseleave", function () { app.shared.tick = null; });
    });
    add(host, sumP.el, grid4);
    return {
      draw: function (hub, pal) {
        FL.TFS.forEach(function (tf) {
          var v = views[tf.key]; v.hover = null;
          geos[tf.key] = FD.render.drawFootprint(panels[tf.key].cv, hub.engines[tf.key], v, pal);
          FL.render.overlayFootprint(panels[tf.key].cv, hub, tf.key, geos[tf.key], app.shared, pal);
        });
      },
      update: function (hub) {
        var s = FL.mtf.summary(hub);
        badge.textContent = s.status; badge.className = "fl-mtfbadge " + (/LONG/.test(s.status) ? "pos" : /SHORT/.test(s.status) ? "neg" : s.conflict ? "warn" : "");
        sumLine.textContent = "Composite " + K.signed(s.composite) + " (weights 15s 1, 30s 1, 1m 1.5, 5m 2). " + (s.conflict ? "Short-term flow disagrees with 5-minute structure: treat entries with caution." : s.agree ? "Short-term flow agrees with 5-minute structure." : "No clear agreement yet.") + (s.note ? " " + s.note + "." : "") + (s.momentumChange ? " 15s momentum just turned " + (s.momentumChange.to > 0 ? "up" : "down") + "." : "");
        K.clear(conf);
        s.absorptionConfirmed.forEach(function (c) { add(conf, h("span", "fl-chip " + (c.dir === "LONG" ? "pos" : "neg"), "Absorption " + c.dir + " confirmed on " + c.tfs.join(", ") + " near " + FL.fmtPx(hub, c.tick))); });
        s.divergenceConfirmed.forEach(function (c) { add(conf, h("span", "fl-chip " + (c.dir === "LONG" ? "pos" : "neg"), "CVD divergence " + c.dir + " on " + c.tfs.join(", "))); });
        if (!conf.firstChild) add(conf, h("span", "fl-chip", "No multi-timeframe confirmation of absorption or divergence right now"));
        tbl.set(FL.TFS.map(function (tf) {
          var f = s.frames[tf.key], p = panels[tf.key]; p.chip.textContent = f.ok ? (f.bias > 0 ? "BUYING " : f.bias < 0 ? "SELLING " : "NEUTRAL ") + K.signed(f.score) : "no data"; p.chip.className = "fl-chip " + (f.bias > 0 ? "pos" : f.bias < 0 ? "neg" : "");
          if (!f.ok) return [tf.key, "-", "-", "-", "-", "-", "-", "-"];
          return [tf.key, { t: f.bias > 0 ? "BUY" : f.bias < 0 ? "SELL" : "NEUTRAL", cls: f.bias > 0 ? "pos" : f.bias < 0 ? "neg" : "" }, K.signed(f.score), K.signed(f.delta), Math.round(f.share * 100) + "%", K.signed(f.cvdMove), f.stacks.buy + " / " + f.stacks.sell, f.absorb ? { t: (f.absorb.side === "buy" ? "buyers" : "sellers") + " @ " + f.absorb.price.toFixed(2), cls: f.absorb.side === "buy" ? "pos" : "neg" } : "-"];
        }));
      }
    };
  };

  /* Keeps an input in step with the model without fighting the user while they type. */
  FL.ui.sync = function (field, v) { if (document.activeElement !== field.input && Number(field.input.value) !== Number(v)) field.set(v); };
})(globalThis);
