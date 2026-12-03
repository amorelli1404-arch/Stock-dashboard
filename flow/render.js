/* Flow Lab canvas renderers: absorption ladder and history, liquidity heatmap, price + CVD chart with divergence lines, market
 * profile, and the overlays for the multi-timeframe footprints. Drawing only: nothing here changes market or module state. */
(function (g) {
  "use strict";
  var FL = g.FL, FD = g.FD;
  var MONO = "'JetBrains Mono', 'Roboto Mono', ui-monospace, 'Cascadia Mono', Consolas, monospace", AXIS = 64;

  function setup(canvas) {
    var dpr = window.devicePixelRatio || 1, r = canvas.getBoundingClientRect(), w = Math.max(1, Math.floor(r.width)), h = Math.max(1, Math.floor(r.height));
    if (canvas.width !== Math.floor(w * dpr) || canvas.height !== Math.floor(h * dpr)) { canvas.width = Math.floor(w * dpr); canvas.height = Math.floor(h * dpr); }
    var ctx = canvas.getContext("2d");
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0); ctx.clearRect(0, 0, w, h);
    return { ctx: ctx, w: w, h: h };
  }
  function rgba(c, a) { var m = /^#([0-9a-f]{6})$/i.exec(c); if (!m) return c; var n = parseInt(m[1], 16); return "rgba(" + (n >> 16) + "," + ((n >> 8) & 255) + "," + (n & 255) + "," + a + ")"; }
  function msg(ctx, w, h, pal, title, sub) {
    ctx.textAlign = "center"; ctx.fillStyle = pal.text; ctx.font = "600 13px sans-serif"; ctx.fillText(title, w / 2, h / 2 - 4);
    if (sub) { ctx.fillStyle = pal.muted; ctx.font = "11px sans-serif"; ctx.fillText(sub, w / 2, h / 2 + 14); }
  }
  function px(hub, t) { return (t * hub.tick).toFixed(2); }
  function clock(ms) { return FL.et.clock(ms, false); }

  /* ---------- Absorption: price ladder with bid/ask volume columns ---------- */
  function drawLadder(canvas, hub, pal) {
    var s = setup(canvas), ctx = s.ctx, w = s.w, h = s.h, rows = hub.mod.abs.rows;
    if (!rows.length) { msg(ctx, w, h, pal, "Waiting for trades", "The ladder fills from the last " + Math.round(hub.cfg.abs.windowMs / 1000) + " seconds of executions."); return; }
    var head = 22, rowH = 16, maxRows = Math.max(8, Math.floor((h - head) / rowH)), last = hub.lastTick, byTick = new Map();
    rows.forEach(function (r) { byTick.set(r.tick, r); });
    var hi = rows[0].tick + 1, lo = rows[rows.length - 1].tick - 1;
    if (hi - lo + 1 > maxRows) { hi = Math.min(hi, last + Math.floor(maxRows / 2)); lo = hi - maxRows + 1; }
    var cols = [AXIS, 58, 58, 58, 58], names = ["PRICE", "SELL", "BUY", "DELTA", "TOTAL"], xs = [0], i;
    for (i = 0; i < cols.length; i++) xs.push(xs[i] + cols[i]);
    var barX = xs[5] + 8, barW = Math.max(40, w - barX - 58), maxVol = 1;
    rows.forEach(function (r) { if (r.vol > maxVol) maxVol = r.vol; });
    ctx.font = "9px " + MONO; ctx.fillStyle = pal.faint; ctx.textAlign = "right";
    names.forEach(function (n, k) { ctx.fillText(n, xs[k] + cols[k] - 6, 14); });
    ctx.textAlign = "left"; ctx.fillText("INTENSITY", barX, 14); ctx.textAlign = "right"; ctx.fillText("EXEC", w - 6, 14);
    for (var t = hi, y = head; t >= lo; t--, y += rowH) {
      var r = byTick.get(t), isLast = t === last;
      if (isLast) { ctx.fillStyle = rgba(pal.acc, 0.12); ctx.fillRect(0, y, w, rowH); }
      if (r && r.dir) { ctx.fillStyle = rgba(r.dir === "LONG" ? pal.buy : pal.sell, 0.1 + 0.5 * r.intensity / 100); ctx.fillRect(0, y, w, rowH); }
      ctx.fillStyle = pal.line; ctx.fillRect(0, y + rowH - 1, w, 1);
      ctx.font = (isLast ? "700 " : "") + "11px " + MONO; ctx.textAlign = "right";
      ctx.fillStyle = isLast ? pal.acc : pal.muted; ctx.fillText(px(hub, t), xs[0] + cols[0] - 6, y + 12);
      if (!r) continue;
      ctx.fillStyle = pal.sell; ctx.fillText(FL.sz(hub, r.s), xs[1] + cols[1] - 6, y + 12);
      ctx.fillStyle = pal.buy; ctx.fillText(FL.sz(hub, r.b), xs[2] + cols[2] - 6, y + 12);
      ctx.fillStyle = r.delta >= 0 ? pal.buy : pal.sell; ctx.fillText(FL.szs(hub, r.delta), xs[3] + cols[3] - 6, y + 12);
      ctx.fillStyle = pal.text; ctx.fillText(FL.sz(hub, r.vol), xs[4] + cols[4] - 6, y + 12);
      var bw = barW * r.vol / maxVol;
      ctx.fillStyle = rgba(pal.sell, 0.55); ctx.fillRect(barX, y + 3, bw * (r.s / Math.max(1, r.vol)), rowH - 7);
      ctx.fillStyle = rgba(pal.buy, 0.55); ctx.fillRect(barX + bw * (r.s / Math.max(1, r.vol)), y + 3, bw * (r.b / Math.max(1, r.vol)), rowH - 7);
      ctx.fillStyle = r.dir ? (r.dir === "LONG" ? pal.buy : pal.sell) : pal.faint; ctx.font = "700 10px " + MONO; ctx.fillText(r.dir ? r.intensity + (r.dir === "LONG" ? " L" : " S") : String(r.n), w - 6, y + 12);
    }
  }

  /* Price path and absorption / exhaustion markers over the last 30 minutes. */
  function drawAbsHistory(canvas, hub, pal) {
    var s = setup(canvas), ctx = s.ctx, w = s.w, h = s.h, now = hub.lastTs, span = 30 * 60000, t0 = now - span, tr = hub.trades, pts = [], lo = Infinity, hi = -Infinity, i;
    for (i = tr.length - 1; i >= 0 && tr[i].ts >= t0; i--) { var t = tr[i]; if (!pts.length || pts[pts.length - 1].ts - t.ts > 2000) pts.push({ ts: t.ts, tick: t.tick }); if (t.tick < lo) lo = t.tick; if (t.tick > hi) hi = t.tick; }
    if (pts.length < 2) { msg(ctx, w, h, pal, "No history yet", "Markers appear as absorption is detected."); return; }
    var evs = hub.mod.abs.events.filter(function (e) { return e.ts >= t0; });
    evs.forEach(function (e) { if (e.tick < lo) lo = e.tick; if (e.tick > hi) hi = e.tick; });
    var pad = Math.max(2, (hi - lo) * 0.08); lo -= pad; hi += pad;
    function X(ts) { return AXIS + (ts - t0) / span * (w - AXIS - 8); }
    function Y(tk) { return 8 + (hi - tk) / (hi - lo) * (h - 26); }
    ctx.font = "9px " + MONO; ctx.textAlign = "right"; ctx.fillStyle = pal.faint;
    for (i = 0; i <= 4; i++) { var tk = lo + (hi - lo) * i / 4, y = Y(tk); ctx.fillStyle = pal.line; ctx.fillRect(AXIS, y, w - AXIS, 1); ctx.fillStyle = pal.faint; ctx.fillText(px(hub, Math.round(tk)), AXIS - 5, y + 3); }
    ctx.textAlign = "center";
    for (i = 0; i <= 6; i++) { var ts = t0 + span * i / 6; ctx.fillText(clock(ts), X(ts), h - 4); }
    ctx.strokeStyle = pal.text; ctx.lineWidth = 1; ctx.beginPath();
    pts.slice().reverse().forEach(function (p, k) { if (k === 0) ctx.moveTo(X(p.ts), Y(p.tick)); else ctx.lineTo(X(p.ts), Y(p.tick)); });
    ctx.stroke();
    evs.forEach(function (e) {
      var x = X(e.ts), y = Y(e.tick), r = 3 + 6 * e.conf / 100, c = e.dir === "LONG" ? pal.buy : pal.sell;
      ctx.fillStyle = rgba(c, 0.75); ctx.strokeStyle = c; ctx.beginPath();
      if (e.kind === "exhaustion") { ctx.rect(x - r / 2, y - r / 2, r, r); } else if (e.dir === "LONG") { ctx.moveTo(x, y - r); ctx.lineTo(x - r, y + r * 0.7); ctx.lineTo(x + r, y + r * 0.7); } else { ctx.moveTo(x, y + r); ctx.lineTo(x - r, y - r * 0.7); ctx.lineTo(x + r, y - r * 0.7); }
      ctx.closePath(); ctx.fill(); ctx.stroke();
    });
  }

  /* ---------- Liquidity heatmap ---------- */
  function drawHeatmap(canvas, hub, pal, opts) {
    var s = setup(canvas), ctx = s.ctx, w = s.w, h = s.h, st = hub.mod.liq, cols = st.cols;
    if (!hub.caps.book) { msg(ctx, w, h, pal, "No order book data", "This source sends trades only. The heatmap needs depth (the relay sends 10 levels)."); return null; }
    if (hub.lastTick == null || hub.last == null) { msg(ctx, w, h, pal, "Waiting for the first trade", "The heatmap centres on the last traded price."); return null; }
    if (cols.length < 2) { msg(ctx, w, h, pal, "Collecting book history", "Columns are added every half second."); return null; }
    var span = (opts && opts.span) || 28, centerTick = hub.lastTick, top = centerTick + span, bottom = centerTick - span, rowH = (h - 24) / (top - bottom + 1), plotW = w - AXIS - 70, cw = Math.max(2, plotW / Math.min(cols.length, 480));
    var vis = cols.slice(-Math.floor(plotW / cw)), x0 = AXIS + plotW - vis.length * cw, max = Math.max(1, st.max * 0.9), large = hub.cfg.liq.large;
    function Y(tk) { return 4 + (top - tk) * rowH; }
    var every = Math.max(1, Math.ceil(13 / rowH)), tk;
    ctx.font = "10px " + MONO; ctx.textAlign = "right";
    for (tk = top; tk >= bottom; tk--) if ((top - tk) % every === 0) { ctx.fillStyle = pal.line; ctx.fillRect(AXIS, Y(tk), plotW, 1); ctx.fillStyle = pal.muted; ctx.fillText(px(hub, tk), AXIS - 5, Y(tk) + rowH / 2 + 3); }
    vis.forEach(function (c, i) {
      var x = x0 + i * cw;
      [c.bids, c.asks].forEach(function (m, side) {
        m.forEach(function (size, tick) {
          if (tick > top || tick < bottom) return;
          var a = Math.min(1, Math.sqrt(size / max));
          ctx.fillStyle = rgba(side === 0 ? pal.buy : pal.sell, 0.08 + 0.85 * a);
          ctx.fillRect(x, Y(tick), cw + 0.5, Math.max(1, rowH - 0.5));
          if (size >= large) { ctx.fillStyle = rgba(pal.acc, 0.35); ctx.fillRect(x, Y(tick) + rowH / 2 - 0.5, cw + 0.5, 1); }
        });
      });
    });
    /* Price path */
    ctx.strokeStyle = pal.text; ctx.lineWidth = 1.2; ctx.beginPath(); var started = false;
    vis.forEach(function (c, i) { if (c.last == null) return; var x = x0 + i * cw + cw / 2, y = Y(c.last) + rowH / 2; if (!started) { ctx.moveTo(x, y); started = true; } else ctx.lineTo(x, y); });
    ctx.stroke();
    /* Replenishment (iceberg candidate) and pull markers */
    var t0 = vis[0].ts, t1 = vis[vis.length - 1].ts, mark = [];
    st.alerts.forEach(function (a) {
      if (a.ts < t0 || a.ts > t1 + 1000 || a.tick > top || a.tick < bottom) return;
      var x = x0 + (a.ts - t0) / Math.max(1, t1 - t0) * (vis.length * cw), y = Y(a.tick) + rowH / 2;
      ctx.strokeStyle = pal.acc; ctx.fillStyle = pal.acc; ctx.lineWidth = 1.5;
      if (a.type === "iceberg") { ctx.beginPath(); ctx.arc(x, y, 5, 0, 6.2832); ctx.stroke(); } else if (a.type === "pull" || a.type === "spoof") { ctx.beginPath(); ctx.moveTo(x - 4, y - 4); ctx.lineTo(x + 4, y + 4); ctx.moveTo(x + 4, y - 4); ctx.lineTo(x - 4, y + 4); ctx.stroke(); } else if (a.type === "increase") { ctx.fillRect(x - 2, y - 2, 4, 4); }
      mark.push(a);
    });
    /* Current book on the right */
    var b = hub.book, bx = AXIS + plotW + 6, bw = 60, bmax = 1;
    [b.bids, b.asks].forEach(function (arr) { arr.forEach(function (r) { if (r.size > bmax) bmax = r.size; }); });
    b.bids.concat(b.asks).forEach(function (r, i) {
      if (r.tick > top || r.tick < bottom) return;
      var isBid = i < b.bids.length, y = Y(r.tick), l = bw * r.size / bmax;
      ctx.fillStyle = rgba(isBid ? pal.buy : pal.sell, r.size >= large ? 0.9 : 0.5); ctx.fillRect(bx, y + 1, l, Math.max(1, rowH - 2));
      if (rowH >= 10) { ctx.fillStyle = pal.text; ctx.font = "9px " + MONO; ctx.textAlign = "left"; ctx.fillText(FL.sz(hub, r.size), bx + 2, y + rowH - 2); }
    });
    var yl = Y(centerTick) + rowH / 2;
    ctx.strokeStyle = rgba(pal.text, 0.4); ctx.setLineDash([2, 3]); ctx.beginPath(); ctx.moveTo(AXIS, yl); ctx.lineTo(AXIS + plotW, yl); ctx.stroke(); ctx.setLineDash([]);
    ctx.fillStyle = pal.panel2; ctx.fillRect(0, yl - 8, AXIS - 2, 16); ctx.strokeStyle = pal.acc; ctx.strokeRect(0.5, yl - 7.5, AXIS - 3, 15);
    ctx.fillStyle = pal.text; ctx.font = "700 10px " + MONO; ctx.textAlign = "right"; ctx.fillText(hub.last.toFixed(2), AXIS - 5, yl + 3.5);
    ctx.fillStyle = pal.faint; ctx.font = "9px " + MONO; ctx.textAlign = "center";
    for (var k = 0; k <= 4; k++) { var ts = t0 + (t1 - t0) * k / 4; ctx.fillText(clock(ts), AXIS + (ts - t0) / Math.max(1, t1 - t0) * plotW, h - 6); }
    return { top: top, bottom: bottom };
  }

  /* ---------- Price + CVD with divergence lines ---------- */
  function drawCvdChart(canvas, hub, tf, pal) {
    var s = setup(canvas), ctx = s.ctx, w = s.w, h = s.h, series = FL.cvd.seriesFor(hub, tf), status = hub.mod.cvd.status[tf];
    if (series.length < 3) { msg(ctx, w, h, pal, "Waiting for bars", "The " + tf + " chart needs a few bars."); return; }
    var n = Math.min(series.length, Math.max(20, Math.floor((w - AXIS - 10) / 9))), vis = series.slice(-n), colW = (w - AXIS - 10) / n, split = Math.round(h * 0.6), x0 = AXIS;
    var hi = -Infinity, lo = Infinity, ch = -Infinity, cl = Infinity;
    vis.forEach(function (b) { if (b.h > hi) hi = b.h; if (b.l < lo) lo = b.l; if (b.cvd > ch) ch = b.cvd; if (b.cvd < cl) cl = b.cvd; });
    var pp = Math.max(2, (hi - lo) * 0.08); hi += pp; lo -= pp; var cp = Math.max(1, (ch - cl) * 0.1); ch += cp; cl -= cp;
    function X(i) { return x0 + i * colW + colW / 2; }
    function YP(t) { return 6 + (hi - t) / (hi - lo) * (split - 16); }
    function YC(v) { return split + 14 + (ch - v) / (ch - cl) * (h - split - 34); }
    ctx.font = "9px " + MONO; ctx.textAlign = "right";
    for (var i = 0; i <= 4; i++) { var t = lo + (hi - lo) * i / 4, y = YP(t); ctx.fillStyle = pal.line; ctx.fillRect(AXIS, y, w - AXIS, 1); ctx.fillStyle = pal.faint; ctx.fillText(px(hub, Math.round(t)), AXIS - 5, y + 3); }
    for (i = 0; i <= 3; i++) { var v = cl + (ch - cl) * i / 3, yc = YC(v); ctx.fillStyle = pal.line; ctx.fillRect(AXIS, yc, w - AXIS, 1); ctx.fillStyle = pal.faint; ctx.fillText(Math.round(v), AXIS - 5, yc + 3); }
    ctx.fillStyle = pal.line; ctx.fillRect(0, split + 4, w, 1);
    ctx.fillStyle = pal.faint; ctx.textAlign = "left"; ctx.fillText("PRICE  " + tf.toUpperCase(), 6, 12); ctx.fillText("CVD" + (tf === "session" ? " (from session start)" : ""), 6, split + 14);
    var index = new Map();
    vis.forEach(function (b, k) {
      index.set(b.t, k);
      var x = X(k), up = b.o != null ? b.c >= b.o : true, c = up ? pal.buy : pal.sell;
      ctx.strokeStyle = c; ctx.fillStyle = c; ctx.lineWidth = 1; ctx.beginPath(); ctx.moveTo(x, YP(b.h)); ctx.lineTo(x, YP(b.l)); ctx.stroke();
      if (b.o != null) { var yo = YP(b.o), yc2 = YP(b.c); ctx.fillRect(x - colW * 0.3, Math.min(yo, yc2), Math.max(2, colW * 0.6), Math.max(1, Math.abs(yc2 - yo))); }
    });
    ctx.strokeStyle = pal.acc; ctx.lineWidth = 1.4; ctx.beginPath();
    vis.forEach(function (b, k) { if (k === 0) ctx.moveTo(X(k), YC(b.cvd)); else ctx.lineTo(X(k), YC(b.cvd)); });
    ctx.stroke();
    hub.mod.cvd.events.filter(function (e) { return e.tf === tf && index.has(e.t1) && index.has(e.t2); }).forEach(function (e) {
      var c = e.dir === "LONG" ? pal.buy : pal.sell, k1 = index.get(e.t1), k2 = index.get(e.t2);
      ctx.strokeStyle = c; ctx.lineWidth = 1.6; ctx.setLineDash(e.type === "hidden" ? [4, 3] : []);
      ctx.beginPath(); ctx.moveTo(X(k1), YP(e.tick1)); ctx.lineTo(X(k2), YP(e.tick2)); ctx.stroke();
      ctx.beginPath(); ctx.moveTo(X(k1), YC(e.cvd1)); ctx.lineTo(X(k2), YC(e.cvd2)); ctx.stroke(); ctx.setLineDash([]);
      var x = X(k2), y = YP(e.tick2), up = e.dir === "LONG";
      ctx.fillStyle = c; ctx.beginPath();
      if (up) { ctx.moveTo(x, y + 4); ctx.lineTo(x - 6, y + 15); ctx.lineTo(x + 6, y + 15); } else { ctx.moveTo(x, y - 4); ctx.lineTo(x - 6, y - 15); ctx.lineTo(x + 6, y - 15); }
      ctx.closePath(); ctx.fill();
      ctx.font = "700 9px " + MONO; ctx.textAlign = "center"; ctx.fillText(String(e.strength), x, up ? y + 25 : y - 18);
    });
    if (status && !status.ok) { ctx.fillStyle = rgba(pal.panel2, 0.92); ctx.fillRect(AXIS + 6, h - 24, w - AXIS - 12, 18); ctx.fillStyle = pal.acc; ctx.textAlign = "left"; ctx.font = "10px " + MONO; ctx.fillText(status.reason || "Insufficient data", AXIS + 12, h - 11); }
  }

  /* ---------- Market profile ---------- */
  var LETTERS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";

  function drawProfile(canvas, hub, res, show, pal) {
    var s = setup(canvas), ctx = s.ctx, w = s.w, h = s.h, p = res.profile;
    if (!p) { msg(ctx, w, h, pal, res.reason || "No profile", "Profiles are built from trades this page received."); return; }
    var levels = FL.keyLevels(hub), lo = p.lo, hi = p.hi, last = hub.lastTick;
    if (last != null) { lo = Math.min(lo, last); hi = Math.max(hi, last); }
    levels.forEach(function (L) { if (show.prev && L.tick >= p.lo - 40 && L.tick <= p.hi + 40) { lo = Math.min(lo, L.tick); hi = Math.max(hi, L.tick); } });
    lo -= 2; hi += 2;
    var plotH = h - 18, rowH = plotH / (hi - lo + 1), plotX = AXIS, half = (w - AXIS - 120) * (show.tpo ? 0.5 : 0), volX = plotX + half + (show.tpo ? 8 : 0), volW = w - volX - 120, maxVol = p.vol.reduce(function (m, v) { return v > m ? v : m; }, 1);
    function Y(t) { return 6 + (hi - t) * rowH; }
    var every = Math.max(1, Math.ceil(13 / rowH));
    ctx.font = "10px " + MONO; ctx.textAlign = "right";
    for (var t = hi; t >= lo; t--) {
      var y = Y(t), inVA = show.va && t >= p.val && t <= p.vah;
      if (inVA) { ctx.fillStyle = rgba(pal.acc, 0.07); ctx.fillRect(plotX, y, w - plotX - 118, Math.max(1, rowH)); }
      if ((hi - t) % every === 0) { ctx.fillStyle = pal.muted; ctx.fillText(px(hub, t), AXIS - 5, y + rowH / 2 + 3); }
    }
    ctx.textAlign = "left";
    for (t = p.lo; t <= p.hi; t++) {
      var cell = p.levels.get(t), yy = Y(t);
      if (cell) {
        var bw = volW * (cell.a + cell.b) / maxVol, sb = bw * (cell.b / Math.max(1, cell.a + cell.b));
        ctx.fillStyle = rgba(pal.sell, 0.6); ctx.fillRect(volX, yy + 0.5, sb, Math.max(1, rowH - 1));
        ctx.fillStyle = rgba(pal.buy, 0.6); ctx.fillRect(volX + sb, yy + 0.5, bw - sb, Math.max(1, rowH - 1));
      }
      if (show.tpo && half > 20) {
        var set = p.tpo.get(t);
        if (set) {
          var arr = Array.from(set).sort(function (a, b) { return a - b; });
          if (!p.multi && rowH >= 8) {
            ctx.font = Math.min(11, rowH) + "px " + MONO; var step = Math.min(8, half / Math.max(1, arr.length));
            arr.forEach(function (pi, k) { ctx.fillStyle = k === arr.length - 1 && t === last ? pal.acc : pal.muted; ctx.fillText(LETTERS.charAt(pi % 52), plotX + 4 + k * step, yy + rowH - 1.5); });
          } else { ctx.fillStyle = rgba(pal.text, 0.35); ctx.fillRect(plotX + 4, yy + 0.5, Math.min(half - 6, arr.length * Math.max(2, Math.min(5, half / 30))), Math.max(1, rowH - 1)); }
        }
      }
    }
    if (show.singles) p.singles.forEach(function (sp) { ctx.fillStyle = sp.tail ? rgba(pal.acc, 0.35) : pal.acc; ctx.fillRect(plotX - 4, Y(sp.hi), 3, (sp.hi - sp.lo + 1) * rowH); if (!sp.tail && rowH >= 3) { ctx.fillStyle = pal.acc; ctx.font = "9px " + MONO; ctx.fillText("SP", plotX + 4, Y(sp.hi) + 9); } });
    if (show.nodes) {
      p.hvn.forEach(function (tk) { ctx.fillStyle = rgba(pal.buy, 0.9); ctx.fillRect(w - 116, Y(tk) + rowH / 2 - 2, 4, 4); ctx.font = "9px " + MONO; ctx.fillStyle = pal.buy; ctx.fillText("HVN", w - 108, Y(tk) + rowH / 2 + 3); });
      p.lvn.forEach(function (tk) { ctx.strokeStyle = pal.sell; ctx.strokeRect(w - 115.5, Y(tk) + rowH / 2 - 2.5, 4, 4); ctx.font = "9px " + MONO; ctx.fillStyle = pal.sell; ctx.fillText("LVN", w - 108, Y(tk) + rowH / 2 + 3); });
    }
    function line(tk, color, label, dash, boldW) {
      var yv = Y(tk) + rowH / 2; ctx.strokeStyle = color; ctx.lineWidth = boldW || 1; ctx.setLineDash(dash || []); ctx.beginPath(); ctx.moveTo(plotX, yv); ctx.lineTo(w - 118, yv); ctx.stroke(); ctx.setLineDash([]);
      ctx.fillStyle = color; ctx.font = "700 9px " + MONO; ctx.textAlign = "left"; ctx.fillText(label + " " + px(hub, tk), w - 116, yv + 3);
    }
    if (show.poc) line(p.poc, pal.acc, "POC", [], 1.5);
    if (show.va) { line(p.vah, pal.acc, "VAH", [4, 3]); line(p.val, pal.acc, "VAL", [4, 3]); }
    if (show.poor) { if (p.poorHigh) { ctx.fillStyle = pal.sell; ctx.font = "700 9px " + MONO; ctx.textAlign = "left"; ctx.fillText("POOR HIGH", plotX + 4, Y(p.hi) - 2); } if (p.poorLow) { ctx.fillStyle = pal.buy; ctx.font = "700 9px " + MONO; ctx.fillText("POOR LOW", plotX + 4, Y(p.lo) + rowH + 9); } }
    levels.forEach(function (L) {
      if (L.tick < lo || L.tick > hi) return;
      if (L.kind === "naked" && show.naked) line(L.tick, "#4aa8ff", L.name, [2, 3]);
      else if (show.prev && (L.name === "pPOC" || L.name === "pVAH" || L.name === "pVAL" || L.name === "PDH" || L.name === "PDL")) line(L.tick, "#4aa8ff", L.name, [6, 3]);
    });
    if (last != null) {
      var yl = Y(last) + rowH / 2; ctx.strokeStyle = rgba(pal.text, 0.5); ctx.setLineDash([2, 3]); ctx.beginPath(); ctx.moveTo(plotX, yl); ctx.lineTo(w - 118, yl); ctx.stroke(); ctx.setLineDash([]);
      ctx.fillStyle = pal.panel2; ctx.fillRect(0, yl - 8, AXIS - 2, 16); ctx.strokeStyle = pal.text; ctx.strokeRect(0.5, yl - 7.5, AXIS - 3, 15); ctx.fillStyle = pal.text; ctx.font = "700 10px " + MONO; ctx.textAlign = "right"; ctx.fillText(hub.last.toFixed(2), AXIS - 5, yl + 3.5);
    }
  }

  /* ---------- Multi-timeframe overlays ---------- */
  /* Called after FD.render.drawFootprint. geo is its return value. Adds absorption markers, shared reference levels and the synced cursor. */
  function overlayFootprint(canvas, hub, tf, geo, shared, pal) {
    if (!geo) return;
    var ctx = canvas.getContext("2d"), m = hub.engines[tf], ms = m.cfg.barMs, dpr = window.devicePixelRatio || 1;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    var top = geo.topTick, bottom = geo.topTick - geo.rows;
    FL.keyLevels(hub).forEach(function (L) {
      if (L.tick > top || L.tick < bottom || !/^(dPOC|dVAH|dVAL|pPOC|PDH|PDL)$/.test(L.name)) return;
      var y = geo.yOf(L.tick) + geo.rowH / 2;
      ctx.strokeStyle = "rgba(74,168,255,0.55)"; ctx.setLineDash([5, 4]); ctx.lineWidth = 1; ctx.beginPath(); ctx.moveTo(geo.axisW, y); ctx.lineTo(geo.w, y); ctx.stroke(); ctx.setLineDash([]);
      ctx.fillStyle = "#4aa8ff"; ctx.font = "700 9px " + MONO; ctx.textAlign = "left"; ctx.fillText(L.name, geo.axisW + 3, y - 2);
    });
    m.alerts.forEach(function (a) {
      if (a.type !== "absorption" || !a.side) return;
      var k = geo.vis.findIndex(function (b) { return b.t === a.ts - ms; });
      if (k < 0) return;
      var x = geo.xStart + k * geo.colW + 2, tk = Math.round(a.price / hub.tick);
      if (tk > top || tk < bottom) return;
      var y = geo.yOf(tk) + geo.rowH / 2, c = a.side === "buy" ? pal.buy : pal.sell;
      ctx.fillStyle = c; ctx.beginPath(); ctx.moveTo(x, y - 5); ctx.lineTo(x + 9, y); ctx.lineTo(x, y + 5); ctx.closePath(); ctx.fill();
    });
    if (shared && shared.tick != null && shared.tick <= top && shared.tick >= bottom) {
      var yh = geo.yOf(shared.tick) + geo.rowH / 2;
      ctx.strokeStyle = "rgba(255,255,255,0.35)"; ctx.setLineDash([3, 3]); ctx.beginPath(); ctx.moveTo(geo.axisW, yh); ctx.lineTo(geo.w, yh); ctx.stroke(); ctx.setLineDash([]);
      ctx.fillStyle = pal.panel2; ctx.fillRect(0, yh - 8, geo.axisW - 2, 16); ctx.fillStyle = pal.text; ctx.font = "10px " + MONO; ctx.textAlign = "right"; ctx.fillText(px(hub, shared.tick), geo.axisW - 6, yh + 3.5);
    }
  }

  function tickAt(geo, y) { return geo ? geo.topTick - Math.floor((y - geo.topPad) / geo.rowH) : null; }

  FL.render = { drawLadder: drawLadder, drawAbsHistory: drawAbsHistory, drawHeatmap: drawHeatmap, drawCvdChart: drawCvdChart, drawProfile: drawProfile, overlayFootprint: overlayFootprint, tickAt: tickAt, setup: setup };
})(globalThis);
