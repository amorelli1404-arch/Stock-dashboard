/* Module 5: advanced market profile.
 * Trades are stored per trade date in 5-minute slices of volume by price. Any session (RTH, ETH, full Globex day or a custom
 * window in Eastern Time) and any span (current session, previous day, week, month) is built from those slices, so every view is
 * made from the same data. Outputs: volume profile with POC and 70% value area, TPO periods (30 minutes each), single prints,
 * poor highs and lows, high and low volume nodes, previous-session levels, naked POCs, acceptance or rejection at each level and a
 * session-to-session comparison. Previous sessions only exist when this page received the data (see FL.prof.saveDays) or when
 * the simulator history is loaded, and the UI labels which. */
(function (g) {
  "use strict";
  var FL = g.FL, FD = g.FD, A = g.OF && g.OF.analytics;
  var SLICE_MIN = 5, PERIOD_MIN = 30, MAX_DAYS = 40, LEVEL_EVERY_MS = 1000, NAKED_MAX = 8, REACT_BARS = 15, REACT_AWAY = 4;

  function defaults() { return { session: "RTH", view: "session", customStart: "08:00", customEnd: "12:00", show: { poc: true, va: true, tpo: true, nodes: true, prev: true, naked: true, singles: true, poor: true }, singleMin: 2 }; }

  function create() { return { days: new Map(), levelCache: null, levelTs: 0, levelDays: -1, loaded: {} }; }

  /* ---------- Sessions ---------- */
  function hm(s, dflt) { var m = /^(\d{1,2}):(\d{2})$/.exec(String(s || "")); return m && +m[1] < 24 && +m[2] < 60 ? +m[1] * 60 + +m[2] : dflt; }
  function toSm(clock) { return (clock - 1080 + 1440) % 1440; }

  /* Returns { start, end } in minutes since 18:00 ET, end exclusive. A custom window may wrap past 18:00. */
  function sessionRange(name, cfg) {
    if (name === "RTH") return { start: 930, end: 1320 };
    if (name === "ETH") return { start: 0, end: 930 };
    if (name === "CUSTOM") { var a = toSm(hm(cfg.customStart, 480)), b = toSm(hm(cfg.customEnd, 720)); return { start: a, end: b === a ? (a + 60) % 1440 : b }; }
    return { start: 0, end: 1380 };
  }
  function inRange(sm, r) { return r.start < r.end ? sm >= r.start && sm < r.end : sm >= r.start || sm < r.end; }
  function periodOf(sm, r) { return Math.floor(((sm - r.start + 1440) % 1440) / PERIOD_MIN); }

  /* ---------- Day store ---------- */
  function newDay(key) { return { key: key, slices: new Map(), hi: -Infinity, lo: Infinity, open: null, close: null, vol: 0, source: "live" }; }

  function addToDay(day, ts, tick, size, side) {
    var si = Math.floor(FL.et.sessionMinute(ts) / SLICE_MIN), m = day.slices.get(si);
    if (!m) { m = new Map(); day.slices.set(si, m); }
    var c = m.get(tick);
    if (!c) { c = [0, 0]; m.set(tick, c); }
    if (side === "buy") c[0] += size; else c[1] += size;
    if (tick > day.hi) day.hi = tick;
    if (tick < day.lo) day.lo = tick;
    if (day.open == null) day.open = tick;
    day.close = tick; day.vol += size;
  }

  function addDay(hub, day) {
    var st = hub.mod.prof;
    st.days.set(day.key, day);
    if (st.days.size > MAX_DAYS) { var keys = Array.from(st.days.keys()).sort(); st.days.delete(keys[0]); }
    st.levelTs = 0; st.levelCache = null;
  }

  function onTrade(hub, st, t) {
    var key = hub.session.key, day = st.days.get(key);
    if (!day) { day = newDay(key); st.days.set(key, day); }
    addToDay(day, t.ts, t.tick, t.size, t.side);
  }

  /* ---------- Profile maths ---------- */
  /* days: day objects. Returns the merged profile for the session range, or null when nothing traded in it. */
  function buildProfile(days, range, cfg) {
    var levels = new Map(), tpo = new Map(), delta = 0, hi = -Infinity, lo = Infinity, multi = days.length > 1;
    days.forEach(function (day, di) {
      day.slices.forEach(function (m, si) {
        var sm = si * SLICE_MIN;
        if (!inRange(sm, range)) return;
        var per = multi ? di * 100 + periodOf(sm, range) : periodOf(sm, range);
        m.forEach(function (c, tick) {
          var cell = levels.get(tick);
          if (!cell) { cell = { a: 0, b: 0 }; levels.set(tick, cell); }
          cell.a += c[0]; cell.b += c[1]; delta += c[0] - c[1];
          var set = tpo.get(tick);
          if (!set) { set = new Set(); tpo.set(tick, set); }
          set.add(per);
          if (tick > hi) hi = tick;
          if (tick < lo) lo = tick;
        });
      });
    });
    if (!levels.size) return null;
    var vp = A.volumeProfile(levels, 0.7), counts = new Map(), single = [], run = null;
    tpo.forEach(function (set, tick) { counts.set(tick, set.size); });
    for (var tk = lo; tk <= hi; tk++) {
      if (counts.get(tk) === 1) { if (!run) run = { lo: tk, hi: tk }; else run.hi = tk; }
      else if (run) { single.push(run); run = null; }
    }
    if (run) single.push(run);
    var singles = single.filter(function (r) { return r.hi - r.lo + 1 >= cfg.singleMin; }).map(function (r) { return { lo: r.lo, hi: r.hi, n: r.hi - r.lo + 1, tail: r.lo === lo || r.hi === hi }; });
    return { lo: lo, hi: hi, vol: vp.vol, total: vp.total, poc: vp.poc, vah: vp.vah, val: vp.val, hvn: vp.hvn, lvn: vp.lvn, levels: levels, tpo: tpo, counts: counts, singles: singles, delta: delta,
      poorHigh: (counts.get(hi) || 0) >= 2 && !multi, poorLow: (counts.get(lo) || 0) >= 2 && !multi, multi: multi, periods: periodsIn(tpo) };
  }

  function periodsIn(tpo) { var mx = -1; tpo.forEach(function (set) { set.forEach(function (p) { if (p > mx) mx = p; }); }); return mx + 1; }

  /* ---------- Views ---------- */
  function addDays(key, n) { var a = key.split("-").map(Number), d = new Date(Date.UTC(a[0], a[1] - 1, a[2]) + n * 86400000); return d.getUTCFullYear() + "-" + (d.getUTCMonth() < 9 ? "0" : "") + (d.getUTCMonth() + 1) + "-" + (d.getUTCDate() < 10 ? "0" : "") + d.getUTCDate(); }
  function weekStart(key) { var a = key.split("-").map(Number), dow = new Date(Date.UTC(a[0], a[1] - 1, a[2])).getUTCDay(); return addDays(key, -((dow + 6) % 7)); }

  function keysFor(hub, view) {
    var st = hub.mod.prof, cur = hub.session.key, all = Array.from(st.days.keys()).sort();
    if (!cur) return [];
    if (view === "prev") { var before = all.filter(function (k) { return k < cur; }); return before.length ? [before[before.length - 1]] : []; }
    if (view === "week") { var ws = weekStart(cur); return all.filter(function (k) { return k >= ws && k <= cur; }); }
    if (view === "month") return all.filter(function (k) { return k.slice(0, 7) === cur.slice(0, 7) && k <= cur; });
    return all.indexOf(cur) >= 0 ? [cur] : [];
  }

  var VIEW_LABEL = { session: "Current session", prev: "Previous day", week: "This week", month: "This month" };

  /* Profile for the chosen view and session. { profile, label, days, source } with profile null and a reason when there is no data. */
  function compute(hub, view, sessionName) {
    var cfg = hub.cfg.prof, range = sessionRange(sessionName || cfg.session, cfg), keys = keysFor(hub, view || cfg.view), st = hub.mod.prof;
    var days = keys.map(function (k) { return st.days.get(k); }), label = (VIEW_LABEL[view || cfg.view] || "") + " " + (sessionName || cfg.session);
    if (!days.length) return { profile: null, label: label, keys: [], reason: view === "prev" ? "No previous session data has been received yet." : "No trades in this view yet." };
    var p = buildProfile(days, range, cfg);
    return { profile: p, label: label, keys: keys, reason: p ? null : "No trades fell inside this session window.", sims: days.some(function (d) { return d.source === "sim"; }) };
  }

  /* ---------- Levels shared with the other modules ---------- */
  function summary(day, range, cfg) {
    var p = buildProfile([day], range, cfg);
    return p ? { key: day.key, poc: p.poc, vah: p.vah, val: p.val, hi: p.hi, lo: p.lo, total: p.total, delta: p.delta, open: day.open, close: day.close, source: day.source } : null;
  }

  function sessionSummaries(hub) {
    var st = hub.mod.prof, cfg = hub.cfg.prof, range = sessionRange(cfg.session, cfg), out = [];
    Array.from(st.days.keys()).sort().forEach(function (k) { var s = summary(st.days.get(k), range, cfg); if (s) out.push(s); });
    return out;
  }

  function nakedPocs(hub, sums) {
    var st = hub.mod.prof, out = [], keys = Array.from(st.days.keys()).sort(), cur = hub.session.key;
    sums.forEach(function (s) {
      if (s.key === cur) return;
      var touched = false;
      keys.forEach(function (k) { if (k > s.key) { var d = st.days.get(k); if (d.lo <= s.poc && d.hi >= s.poc) touched = true; } });
      if (!touched) out.push({ key: s.key, tick: s.poc });
    });
    return out.slice(-NAKED_MAX);
  }

  /* Named price levels, nearest-friendly: developing and previous-session value, prior day high and low, naked POCs. Cached for a second. */
  function levels(hub) {
    var st = hub.mod.prof;
    if (st.levelCache && hub.lastTs - st.levelTs < LEVEL_EVERY_MS && st.levelDays === st.days.size) return st.levelCache;
    var cfg = hub.cfg.prof, out = [], sums = sessionSummaries(hub), cur = sums.filter(function (s) { return s.key === hub.session.key; })[0], prev = sums.filter(function (s) { return s.key < hub.session.key; }).slice(-1)[0];
    if (cur) out.push({ name: "dPOC", tick: cur.poc, kind: "poc" }, { name: "dVAH", tick: cur.vah, kind: "va" }, { name: "dVAL", tick: cur.val, kind: "va" });
    if (prev) out.push({ name: "pPOC", tick: prev.poc, kind: "poc" }, { name: "pVAH", tick: prev.vah, kind: "va" }, { name: "pVAL", tick: prev.val, kind: "va" }, { name: "PDH", tick: prev.hi, kind: "ext" }, { name: "PDL", tick: prev.lo, kind: "ext" });
    nakedPocs(hub, sums).forEach(function (n) { out.push({ name: "nPOC " + n.key.slice(5), tick: n.tick, kind: "naked" }); });
    if (cfg.session !== "GLOBEX") { var day = st.days.get(hub.session.key); if (day && day.hi > -Infinity) out.push({ name: "dayH", tick: day.hi, kind: "ext" }, { name: "dayL", tick: day.lo, kind: "ext" }); }
    st.levelCache = out; st.levelTs = hub.lastTs; st.levelDays = st.days.size;
    return out;
  }

  /* Acceptance or rejection at a level, from closed 1-minute bars. Accepted: price crossed and closed beyond it for 3 bars in a row.
   * Rejected: price touched it and moved at least 4 ticks back without ever closing across. */
  function reaction(bars, lastTick, L) {
    var closed = bars.filter(function (b) { return b.closed; }).slice(-REACT_BARS), touched = false, i;
    for (i = 0; i < closed.length; i++) if (closed[i].l <= L && closed[i].h >= L) touched = true;
    if (!touched) return { state: "untested", bars: 0 };
    var nowSide = lastTick > L ? 1 : lastTick < L ? -1 : 0, run = 0;
    if (nowSide === 0) return { state: "testing", bars: 0 };
    function sideOf(c) { return c > L ? 1 : c < L ? -1 : 0; }
    for (i = closed.length - 1; i >= 0 && sideOf(closed[i].c) === nowSide; i--) run++;
    var prevSide = i >= 0 ? sideOf(closed[i].c) : 0;
    if (prevSide === -nowSide && run >= 3) return { state: nowSide > 0 ? "accepted above" : "accepted below", bars: run };
    if (prevSide === 0 && run === closed.length && Math.abs(lastTick - L) >= REACT_AWAY) return { state: nowSide > 0 ? "rejected (held above)" : "rejected (held below)", bars: run };
    return { state: "testing", bars: run };
  }

  function reactions(hub) {
    var bars = hub.engines["1m"].bars, last = hub.lastTick;
    if (last == null) return [];
    return levels(hub).slice().sort(function (a, b) { return Math.abs(a.tick - last) - Math.abs(b.tick - last); }).slice(0, 8).map(function (L) { return Object.assign({}, L, reaction(bars, last, L.tick)); });
  }

  /* Previous versus current session: value area relationship and POC migration, plus a row per stored session. */
  function compare(hub) {
    var sums = sessionSummaries(hub), cur = sums.filter(function (s) { return s.key === hub.session.key; })[0], prev = sums.filter(function (s) { return s.key < hub.session.key; }).slice(-1)[0], rel = null;
    if (cur && prev) {
      var overlap = Math.max(0, Math.min(cur.vah, prev.vah) - Math.max(cur.val, prev.val)), width = Math.max(1, cur.vah - cur.val);
      rel = { pocShift: cur.poc - prev.poc, value: cur.val > prev.vah ? "higher (no overlap)" : cur.vah < prev.val ? "lower (no overlap)" : cur.poc > prev.poc ? "overlapping, higher" : cur.poc < prev.poc ? "overlapping, lower" : "unchanged", overlapPct: Math.round(100 * overlap / width) };
    }
    return { rows: sums.slice(-8), rel: rel };
  }

  /* ---------- Persistence of days this page received ---------- */
  function dayToJSON(day) {
    var slices = [];
    day.slices.forEach(function (m, si) { var arr = []; m.forEach(function (c, tick) { arr.push([tick, c[0], c[1]]); }); slices.push([si, arr]); });
    return { key: day.key, hi: day.hi, lo: day.lo, open: day.open, close: day.close, vol: day.vol, source: day.source, slices: slices };
  }
  function dayFromJSON(o) {
    if (!o || typeof o.key !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(o.key) || !Array.isArray(o.slices)) return null;
    var day = newDay(o.key); day.source = o.source === "sim" ? "sim" : "live";
    for (var i = 0; i < o.slices.length; i++) {
      var s = o.slices[i];
      if (!Array.isArray(s) || !Array.isArray(s[1])) return null;
      var m = new Map();
      for (var j = 0; j < s[1].length; j++) {
        var r = s[1][j];
        if (!Array.isArray(r) || !(r[0] === r[0]) || !(r[1] >= 0) || !(r[2] >= 0)) return null;
        m.set(r[0], [r[1], r[2]]); if (r[0] > day.hi) day.hi = r[0]; if (r[0] < day.lo) day.lo = r[0]; day.vol += r[1] + r[2];
      }
      day.slices.set(s[0], m);
    }
    day.open = o.open; day.close = o.close;
    return day.slices.size ? day : null;
  }

  /* ---------- Simulated history (clearly labelled "sim") ---------- */
  function businessKeys(endKey, n) {
    var out = [], k = endKey;
    while (out.length < n) { k = addDays(k, -1); var a = k.split("-").map(Number), dow = new Date(Date.UTC(a[0], a[1] - 1, a[2])).getUTCDay(); if (dow !== 0 && dow !== 6) out.push(k); }
    return out.reverse();
  }

  /* Reduced-density simulator days that end at the simulator's starting price so the session joins up. */
  function simHistory(symbol, n, currentKey) {
    var sym = FD.SYMBOLS[symbol], keys = businessKeys(currentKey, n), days = [], seed = 77001;
    var cur = null, sim = new FD.Sim(sym, { symbol: symbol, seed: seed, startTs: FL.et.sessionStart(keys[0]), stepMs: 2000, rateMult: 0.05, out: { trade: function (t) { if (cur) addToDay(cur, t.ts, Math.round(t.price / sym.tick), t.size, t.side); }, book: function () {} } });
    keys.forEach(function (k) {
      cur = newDay(k); cur.source = "sim";
      sim.t = FL.et.sessionStart(k); sim.regime.until = sim.t + 120000;
      sim.advance(1380 * 60000);
      days.push(cur);
    });
    var shift = Math.round(sym.base / sym.tick) - (days.length ? days[days.length - 1].close : 0);
    days.forEach(function (d) {
      var slices = new Map();
      d.slices.forEach(function (m, si) { var nm = new Map(); m.forEach(function (c, tick) { nm.set(tick + shift, c); }); slices.set(si, nm); });
      d.slices = slices; d.hi += shift; d.lo += shift; d.open += shift; d.close += shift;
    });
    return days;
  }

  FL.register({ name: "prof", defaults: defaults, create: create, onTrade: onTrade });
  FL.prof = { compute: compute, levels: levels, reactions: reactions, reaction: reaction, compare: compare, addDay: addDay, dayToJSON: dayToJSON, dayFromJSON: dayFromJSON, simHistory: simHistory, buildProfile: buildProfile,
    sessionRange: sessionRange, weekStart: weekStart, summaries: sessionSummaries, naked: function (hub) { return nakedPocs(hub, sessionSummaries(hub)); } };
})(globalThis);
